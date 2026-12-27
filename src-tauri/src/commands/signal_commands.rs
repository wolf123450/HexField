use std::sync::Arc;
use tauri::{AppHandle, State};

use crate::rendezvous;
use crate::AppState;
#[cfg(not(mobile))]
use crate::lan;
#[cfg(not(mobile))]
use std::sync::atomic::Ordering;

/// Connect to the primary rendezvous server's WebSocket (see `rendezvous.rs`).
/// Replaces any primary connection already open. `token` (rendezvous session
/// token) is sent as `Authorization: Bearer`.
#[tauri::command]
pub async fn signal_connect(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    url: String,
    token: Option<String>,
) -> Result<(), String> {
    rendezvous::connect(
        &url,
        token.as_deref(),
        Arc::clone(&state.signal_tx),
        crate::event_sink::from_app(&app_handle),
        rendezvous::Role::Primary,
    )
    .map_err(|e| {
        log::error!("WS signaling: bad URL or token: {}", e);
        e
    })
}

/// Connect to an extra rendezvous server for a join, without touching the
/// primary connection: used when an invite names a different server than
/// the one this app is connected to. Signals to every peer in `peers` (the
/// inviter) go through it. State changes are emitted as `signal_extra_state`.
#[tauri::command]
pub async fn signal_connect_extra(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    url: String,
    token: Option<String>,
    peers: Vec<String>,
) -> Result<(), String> {
    let hub = Arc::clone(&state.rendezvous_extra);
    for peer in &peers {
        hub.set_route(peer, &url);
    }
    rendezvous::connect(
        &url,
        token.as_deref(),
        hub.slot(&url),
        crate::event_sink::from_app(&app_handle),
        rendezvous::Role::Extra { url: url.clone(), hub: Arc::clone(&hub) },
    )
    .map_err(|e| {
        log::error!("WS signaling (extra): bad URL or token: {}", e);
        e
    })
}

/// Close every extra rendezvous connection opened by `signal_connect_extra`.
#[tauri::command]
pub fn signal_disconnect_extra(state: State<AppState>) {
    state.rendezvous_extra.disconnect_all();
}

/// Disconnect from the signaling server.
#[tauri::command]
pub fn signal_disconnect(state: State<AppState>) -> Result<(), String> {
    let mut tx_guard = state.signal_tx.lock().map_err(|e| e.to_string())?;
    *tx_guard = None;
    Ok(())
}

/// Send a JSON payload through the best available signaling path.
///
/// Routing priority:
///   1. Direct LAN connection to the target peer (if `payload.to` is present)
///   2. An extra rendezvous connection the peer is routed through (join via
///      an invite's server, see `signal_connect_extra`)
///   3. Primary rendezvous WebSocket (if connected)
///   4. Error — no path available
#[tauri::command]
pub async fn signal_send(
    state: State<'_, AppState>,
    payload: serde_json::Value,
) -> Result<(), String> {
    // Try LAN path first (desktop only — mobile uses relay exclusively).
    #[cfg(not(mobile))]
    {
        let to_user_id = payload.get("to").and_then(|v| v.as_str()).map(|s| s.to_string());
        if let Some(ref to_id) = to_user_id {
            let lan_sender = {
                let peers = state.lan_peers.lock().await;
                peers.get(to_id).map(|(_, s)| s.clone())
            };
            if let Some(sender) = lan_sender {
                return sender.send(payload).map_err(|e| e.to_string());
            }
        }
    }

    // Fall through to the rendezvous server that reaches the peer.
    let to = payload.get("to").and_then(|v| v.as_str());
    let tx = rendezvous::pick_sender(to, &state.rendezvous_extra, &state.signal_tx);
    match tx {
        Some(sender) => sender.send(payload).await.map_err(|e| e.to_string()),
        None => Err("Not connected to any signaling server".to_string()),
    }
}

// ── LAN commands (desktop only — mobile uses relay/rendezvous) ───────────

/// Return the user IDs of all currently connected LAN peers.
/// Used after a webview refresh to reconnect WebRTC without waiting for
/// mDNS re-discovery (the Rust WS connections stay alive across refreshes).
#[cfg(not(mobile))]
#[tauri::command]
pub async fn lan_get_connected_peers(
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let peers = state.lan_peers.lock().await;
    Ok(peers.keys().cloned().collect())
}

/// Start the local LAN signal server and register mDNS.
/// Idempotent — safe to call multiple times (skips restart if already running).
/// Returns the local signal port.
#[cfg(not(mobile))]
#[tauri::command]
pub async fn lan_start(
    user_id: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<u16, String> {
    // If already started, return existing port.
    let existing = state.lan_signal_port.load(Ordering::Relaxed);
    if existing != 0 {
        return Ok(existing);
    }

    let sink = crate::event_sink::from_app(&app_handle);
    let port = lan::start_lan_server(
        sink.clone(),
        Arc::clone(&state.lan_peers),
        0,
    ).await?;

    state.lan_signal_port.store(port, Ordering::Relaxed);

    {
        let mut uid = state.local_user_id.lock().map_err(|e| e.to_string())?;
        *uid = user_id.clone();
    }

    lan::start_mdns(user_id, port, sink)?;

    Ok(port)
}

/// Connect directly to another peer's LAN signal server, at whichever of its
/// `endpoints` answers first (all are dialed at once). After this call, `signal_send` will route to this peer via the direct
/// WS connection instead of going through the rendezvous server.
#[cfg(not(mobile))]
#[tauri::command]
pub async fn lan_connect_peer(
    user_id: String,
    endpoints: Vec<lan::SignalEndpoint>,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let local_user_id = state
        .local_user_id
        .lock()
        .map_err(|e| e.to_string())?
        .clone();

    if local_user_id.is_empty() {
        return Err("LAN not started — call lan_start first".to_string());
    }

    lan::connect_to_lan_peer(
        user_id,
        endpoints,
        local_user_id,
        Arc::clone(&state.lan_peers),
        crate::event_sink::from_app(&app_handle),
    ).await
}

/// Return the addresses of our signal server for embedding in invite links:
/// the LAN address and, if there is one, the public IPv6 address.
/// Returns an empty array if LAN is not started yet.
#[cfg(not(mobile))]
#[tauri::command]
pub fn lan_get_local_addrs(state: State<AppState>) -> Result<Vec<serde_json::Value>, String> {
    let port = state.lan_signal_port.load(Ordering::Relaxed);
    if port == 0 {
        return Ok(vec![]);
    }
    Ok(lan::local_endpoints(port))
}

// ── UPnP commands (desktop only) ─────────────────────────────────────────

/// Attempt UPnP/NAT-PMP port forwarding for the LAN signal port.
/// Stores the result in AppState for later removal and endpoint generation.
/// Returns the external port on success, or an error if UPnP is unavailable.
#[cfg(not(mobile))]
#[tauri::command]
pub async fn upnp_forward_port(
    state: State<'_, AppState>,
) -> Result<u16, String> {
    let internal_port = state.lan_signal_port.load(Ordering::Relaxed);
    if internal_port == 0 {
        return Err("LAN signal server not started yet".to_string());
    }

    let local_ip = crate::lan::get_primary_local_ip();
    let local_ipv4 = match local_ip {
        std::net::IpAddr::V4(v4) => v4,
        std::net::IpAddr::V6(_) => return Err("IPv6 local IP not supported for UPnP".to_string()),
    };

    let mapping = crate::upnp::forward_port(local_ipv4, internal_port).await?;

    state.upnp_external_port.store(mapping.external_port, Ordering::Relaxed);

    Ok(mapping.external_port)
}

/// Remove the UPnP port mapping created by `upnp_forward_port`.
/// Safe to call even if no mapping exists (returns Ok).
#[cfg(not(mobile))]
#[tauri::command]
pub async fn upnp_remove_mapping(
    state: State<'_, AppState>,
) -> Result<(), String> {
    let port = state.upnp_external_port.swap(0, Ordering::Relaxed);
    if port == 0 {
        return Ok(());
    }
    crate::upnp::remove_mapping(port).await
}

/// Return the public WAN endpoint for embedding in invite links.
/// Requires that UPnP forwarding succeeded and public IP is known.
/// Returns `null` if either is unavailable.
#[cfg(not(mobile))]
#[tauri::command]
pub fn get_public_endpoint(
    state: State<AppState>,
) -> Result<Option<serde_json::Value>, String> {
    let ext_port = state.upnp_external_port.load(Ordering::Relaxed);
    if ext_port == 0 {
        return Ok(None);
    }

    let public_ip = state.public_ip.lock().map_err(|e| e.to_string())?;
    match &*public_ip {
        Some(ip) => Ok(Some(serde_json::json!({
            "type": "direct",
            "addr": ip,
            "port": ext_port,
        }))),
        None => Ok(None),
    }
}

/// Store the public IP address discovered by the frontend (via STUN).
/// Called by the frontend after `detectNATType()` runs.
#[cfg(not(mobile))]
#[tauri::command]
pub fn set_public_ip(
    state: State<AppState>,
    ip: String,
) -> Result<(), String> {
    let mut guard = state.public_ip.lock().map_err(|e| e.to_string())?;
    *guard = Some(ip);
    Ok(())
}

// ── Tests ────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU16, Ordering};
    use std::sync::{Arc, Mutex};

    /// Mirrors the get_public_endpoint logic — returns a JSON endpoint or None
    /// based on the external port and public IP.
    fn build_endpoint(ext_port: u16, public_ip: &Option<String>) -> Option<serde_json::Value> {
        if ext_port == 0 {
            return None;
        }
        public_ip.as_ref().map(|ip| serde_json::json!({
            "type": "direct",
            "addr": ip,
            "port": ext_port,
        }))
    }

    #[test]
    fn endpoint_returns_none_when_no_upnp_mapping() {
        let result = build_endpoint(0, &Some("203.0.113.1".to_string()));
        assert!(result.is_none());
    }

    #[test]
    fn endpoint_returns_none_when_no_public_ip() {
        let result = build_endpoint(8080, &None);
        assert!(result.is_none());
    }

    #[test]
    fn endpoint_returns_json_when_both_present() {
        let result = build_endpoint(8080, &Some("203.0.113.1".to_string()));
        assert!(result.is_some());
        let v = result.unwrap();
        assert_eq!(v["type"], "direct");
        assert_eq!(v["addr"], "203.0.113.1");
        assert_eq!(v["port"], 8080);
    }

    #[test]
    fn upnp_port_swap_clears_atomically() {
        let port = Arc::new(AtomicU16::new(9999));
        let swapped = port.swap(0, Ordering::Relaxed);
        assert_eq!(swapped, 9999);
        assert_eq!(port.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn set_public_ip_stores_value() {
        let public_ip: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        {
            let mut guard = public_ip.lock().unwrap();
            *guard = Some("198.51.100.5".to_string());
        }
        let guard = public_ip.lock().unwrap();
        assert_eq!(*guard, Some("198.51.100.5".to_string()));
    }
}
