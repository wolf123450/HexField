//! Rendezvous-server WebSocket actor.
//!
//! The rendezvous server is a signaling mailbox: it forwards `signal_*`
//! messages between authenticated users (network-compatibility-plan step 1).
//! This module owns the client side of that WebSocket. It emits through an
//! [`EventSink`](crate::event_sink::EventSink), the same pattern as `lan.rs`,
//! so the Tauri app and the headless `hexfield-netprobe` run the same code.
//!
//! Two kinds of connection exist:
//! - **Primary**: the server from Settings (or the one an invite supplied when
//!   none is configured). State changes go out as `signal_state` with a bare
//!   state string, which drives the frontend's reconnect logic.
//! - **Extra**: a join-time connection to an invite's server when the primary
//!   connection goes to a different server. State changes go out as
//!   `signal_extra_state` (`{ url, state }`) so they never trigger the primary
//!   reconnect logic. Signals to a peer that is routed through an extra
//!   connection (set when connecting, and learned from every signal that
//!   arrives through it) go there instead of to the primary server.
//!
//! Incoming messages from both kinds go out as `signal_message`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ed25519_dalek::{Signer, SigningKey};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{header::AUTHORIZATION, HeaderValue, Request};
use tokio_tungstenite::tungstenite::Message as WsMessage;

use crate::event_sink::SharedSink;

pub type SignalTx = mpsc::Sender<Value>;
/// Holds the sender of the live connection, or `None`. Dropping the stored
/// sender closes the connection.
pub type SignalTxSlot = Mutex<Option<SignalTx>>;

/// How often the WebSocket sends a keepalive ping. Well under the idle
/// timeouts of common NATs and proxies. A connection silent for two
/// intervals is treated as dead.
pub const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(45);

/// Build the WebSocket upgrade request. A session token goes in the
/// `Authorization: Bearer` header, never in the URL, so it stays out of
/// proxy access logs.
pub fn ws_request(url: &str, token: Option<&str>) -> Result<Request<()>, String> {
    let mut req = url.into_client_request().map_err(|e| e.to_string())?;
    if let Some(t) = token.filter(|t| !t.is_empty()) {
        let value = HeaderValue::from_str(&format!("Bearer {t}")).map_err(|e| e.to_string())?;
        req.headers_mut().insert(AUTHORIZATION, value);
    }
    Ok(req)
}

/// The `/ws` URL for a rendezvous base URL (`https://h` → `wss://h/ws`).
pub fn ws_url(base: &str) -> String {
    let base = base.trim().trim_end_matches('/');
    let rest = if let Some(r) = base.strip_prefix("https://") {
        format!("wss://{r}")
    } else if let Some(r) = base.strip_prefix("http://") {
        format!("ws://{r}")
    } else {
        base.to_string()
    };
    if rest.ends_with("/ws") { rest } else { format!("{rest}/ws") }
}

fn is_pong(payload: &Value) -> bool {
    payload.get("type").and_then(Value::as_str) == Some("pong")
}

/// Called when a connection task ends. Returns false if a newer connection
/// has replaced this one (leave it alone). Otherwise clears the stored sender
/// if it is still ours and returns true, so the caller reports the state change.
fn release_if_current(slot: &SignalTxSlot, own: Option<&mpsc::WeakSender<Value>>) -> bool {
    let Ok(mut guard) = slot.lock() else { return true };
    let ours = own.and_then(|w| w.upgrade());
    match guard.as_ref() {
        // Explicit disconnect already cleared the slot.
        None => true,
        Some(current) => match ours {
            Some(me) if current.same_channel(&me) => {
                *guard = None;
                true
            }
            _ => false,
        },
    }
}

// ── Extra (join-time) connections ───────────────────────────────────────────

/// Extra rendezvous connections keyed by their `/ws` URL, and the peers that
/// are reachable through each of them.
#[derive(Default)]
pub struct ExtraConnections {
    conns: Mutex<HashMap<String, Arc<SignalTxSlot>>>,
    /// `peer userId → /ws URL`
    routes: Mutex<HashMap<String, String>>,
}

impl ExtraConnections {
    /// The slot for `url`, created on first use.
    pub fn slot(&self, url: &str) -> Arc<SignalTxSlot> {
        let mut conns = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        conns.entry(url.to_string()).or_default().clone()
    }

    /// Route signals for `peer` through the connection to `url`.
    pub fn set_route(&self, peer: &str, url: &str) {
        let mut routes = self.routes.lock().unwrap_or_else(|e| e.into_inner());
        routes.insert(peer.to_string(), url.to_string());
    }

    /// The live sender that reaches `peer`, if `peer` is routed through an
    /// extra connection that is still open.
    pub fn sender_for(&self, peer: &str) -> Option<SignalTx> {
        let url = {
            let routes = self.routes.lock().unwrap_or_else(|e| e.into_inner());
            routes.get(peer).cloned()?
        };
        let slot = {
            let conns = self.conns.lock().unwrap_or_else(|e| e.into_inner());
            conns.get(&url).cloned()?
        };
        let guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().filter(|tx| !tx.is_closed()).cloned()
    }

    /// Remove every route through `url` (its connection has ended).
    fn forget(&self, url: &str) {
        let mut routes = self.routes.lock().unwrap_or_else(|e| e.into_inner());
        routes.retain(|_, u| u != url);
    }

    /// Close every extra connection and clear all routes.
    pub fn disconnect_all(&self) {
        let slots: Vec<_> = {
            let mut conns = self.conns.lock().unwrap_or_else(|e| e.into_inner());
            conns.drain().map(|(_, s)| s).collect()
        };
        for slot in slots {
            *slot.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
        self.routes.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

/// Pick the rendezvous sender for a signal addressed to `to`: the extra
/// connection the peer is routed through, else the primary connection.
pub fn pick_sender(to: Option<&str>, extra: &ExtraConnections, primary: &SignalTxSlot) -> Option<SignalTx> {
    if let Some(tx) = to.and_then(|peer| extra.sender_for(peer)) {
        return Some(tx);
    }
    primary.lock().ok()?.clone()
}

// ── Actor ───────────────────────────────────────────────────────────────────

/// Which kind of connection an actor runs (see the module docs).
#[derive(Clone)]
pub enum Role {
    Primary,
    Extra { url: String, hub: Arc<ExtraConnections> },
}

impl Role {
    fn emit_state(&self, sink: &SharedSink, state: &str) {
        let result = match self {
            Role::Primary => sink.emit("signal_state", state),
            Role::Extra { url, .. } => sink.emit("signal_extra_state", json!({ "url": url, "state": state })),
        };
        if let Err(e) = result {
            log::warn!("rendezvous: failed to emit state {state}: {e}");
        }
    }

    /// An extra connection learns the route back to every peer whose signal
    /// arrives through it, so the answer and ICE go back the same way.
    fn learn_route(&self, payload: &Value) {
        if let Role::Extra { url, hub } = self {
            if let Some(from) = payload.get("from").and_then(Value::as_str) {
                hub.set_route(from, url);
            }
        }
    }

    fn ended(&self) {
        if let Role::Extra { url, hub } = self {
            hub.forget(url);
        }
    }
}

/// Connect to a rendezvous `/ws` URL and run the actor in a background task.
///
/// Replaces any connection already held in `slot` (that one closes quietly).
/// Outgoing messages go through the sender stored in `slot`; dropping it
/// closes the connection. Returns an error only for a bad URL or token; a
/// failed connect is reported as state `error`.
pub fn connect(url: &str, token: Option<&str>, slot: Arc<SignalTxSlot>, sink: SharedSink, role: Role) -> Result<(), String> {
    let request = ws_request(url, token)?;
    let (outgoing_tx, outgoing_rx) = mpsc::channel::<Value>(256);
    // The task holds only a weak handle to its own sender, so dropping the
    // stored sender (disconnect or a newer connect) still closes `outgoing_rx`.
    let own_tx = outgoing_tx.downgrade();
    {
        let mut guard = slot.lock().map_err(|e| e.to_string())?;
        *guard = Some(outgoing_tx);
    }
    // Log only scheme/host/path, never a query string.
    let log_url = url.split('?').next().unwrap_or_default().to_string();
    tokio::spawn(run_actor(request, log_url, outgoing_rx, own_tx, slot, sink, role));
    Ok(())
}

async fn run_actor(
    request: Request<()>,
    log_url: String,
    mut outgoing_rx: mpsc::Receiver<Value>,
    own_tx: mpsc::WeakSender<Value>,
    slot: Arc<SignalTxSlot>,
    sink: SharedSink,
    role: Role,
) {
    role.emit_state(&sink, "connecting");

    let ws_stream = match tokio_tungstenite::connect_async(request).await {
        Ok((stream, _)) => stream,
        Err(e) => {
            log::error!("WS connect to {} failed: {}", log_url, e);
            if release_if_current(&slot, Some(&own_tx)) {
                role.ended();
                role.emit_state(&sink, "error");
            }
            return;
        }
    };

    role.emit_state(&sink, "connected");
    log::info!("WS signaling connected to {}", log_url);

    let (mut ws_sink, mut ws_source) = ws_stream.split();

    let mut keepalive = tokio::time::interval(KEEPALIVE_INTERVAL);
    keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    keepalive.tick().await; // the first tick fires immediately
    let mut last_rx = tokio::time::Instant::now();

    loop {
        tokio::select! {
            // Keepalive: app-level ping (the server answers pong).
            _ = keepalive.tick() => {
                if last_rx.elapsed() >= KEEPALIVE_INTERVAL * 2 {
                    log::warn!("WS signaling: no traffic for {:?}, reconnecting", last_rx.elapsed());
                    break;
                }
                let ping = json!({ "type": "ping" }).to_string();
                if let Err(e) = ws_sink.send(WsMessage::Text(ping.into())).await {
                    log::error!("WS keepalive send error: {}", e);
                    break;
                }
            }
            msg = ws_source.next() => {
                if matches!(msg, Some(Ok(_))) {
                    last_rx = tokio::time::Instant::now();
                }
                match msg {
                    Some(Ok(WsMessage::Text(text))) => match serde_json::from_str::<Value>(&text) {
                        Ok(payload) if is_pong(&payload) => {}
                        Ok(payload) => {
                            role.learn_route(&payload);
                            if let Err(e) = sink.emit("signal_message", payload) {
                                log::error!("Failed to emit signal_message: {}", e);
                            }
                        }
                        Err(e) => log::warn!("Non-JSON WS message: {}", e),
                    },
                    Some(Ok(WsMessage::Close(frame))) => {
                        // Code 4001: session token expired. The frontend
                        // reconnects with a fresh token.
                        log::info!("WS connection closed by server: {:?}", frame);
                        break;
                    }
                    None => {
                        log::info!("WS connection closed");
                        break;
                    }
                    Some(Err(e)) => {
                        log::error!("WS read error: {}", e);
                        break;
                    }
                    _ => {} // Ping/Pong handled by tungstenite
                }
            }
            outgoing = outgoing_rx.recv() => match outgoing {
                Some(payload) => {
                    let text = serde_json::to_string(&payload).unwrap_or_default();
                    if let Err(e) = ws_sink.send(WsMessage::Text(text.into())).await {
                        log::error!("WS send error: {}", e);
                        break;
                    }
                }
                None => {
                    log::info!("Signal send channel closed, shutting down WS");
                    break;
                }
            },
        }
    }

    // A connection replaced by a newer `connect` stays quiet: its
    // "disconnected" would make the frontend reconnect again.
    let _ = ws_sink.close().await;
    if release_if_current(&slot, Some(&own_tx)) {
        role.ended();
        role.emit_state(&sink, "disconnected");
    }
}

// ── Authentication (headless clients) ───────────────────────────────────────
//
// The app authenticates from the frontend, where the identity keys live
// (`networkStore.authenticateRendezvous`). The probe has no frontend, so it
// uses this Rust version of the same challenge/verify exchange.

/// The `/auth/verify` body: the challenge signed with `key`, echoed back.
pub fn verify_body(user_id: &str, key: &SigningKey, display_name: &str, challenge: &str) -> Value {
    let public_sign_key = URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes());
    let signature = URL_SAFE_NO_PAD.encode(key.sign(challenge.as_bytes()).to_bytes());
    json!({
        "user_id": user_id,
        "public_sign_key": public_sign_key,
        "public_dh_key": "",
        "display_name": display_name,
        "signature": signature,
        "challenge": challenge,
    })
}

/// Challenge/verify with the server at `base_url`. Returns the session token
/// and its expiry (unix seconds).
pub async fn authenticate(base_url: &str, user_id: &str, key: &SigningKey, display_name: &str) -> Result<(String, u64), String> {
    let base = base_url.trim().trim_end_matches('/');
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;
    let public_sign_key = URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes());
    let resp = client
        .post(format!("{base}/auth/challenge"))
        .json(&json!({
            "user_id": user_id, "public_sign_key": public_sign_key,
            "public_dh_key": "", "display_name": display_name,
        }))
        .send()
        .await
        .map_err(|e| format!("challenge request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("challenge request failed: HTTP {}", resp.status()));
    }
    let body: Value = resp.json().await.map_err(|e| format!("challenge response: {e}"))?;
    let challenge = body.get("challenge").and_then(Value::as_str).ok_or("challenge response has no challenge")?;

    let resp = client
        .post(format!("{base}/auth/verify"))
        .json(&verify_body(user_id, key, display_name, challenge))
        .send()
        .await
        .map_err(|e| format!("verify request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("verify request failed: HTTP {}", resp.status()));
    }
    let body: Value = resp.json().await.map_err(|e| format!("verify response: {e}"))?;
    let token = body.get("token").and_then(Value::as_str).filter(|t| !t.is_empty()).ok_or("verify response has no token")?;
    let expires_at = body.get("expires_at").and_then(Value::as_u64).unwrap_or(0);
    Ok((token.to_string(), expires_at))
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc::UnboundedReceiver;

    type Tx = SignalTx;

    #[test]
    fn ws_request_puts_token_in_authorization_header_not_url() {
        let req = ws_request("wss://rdv.example/ws", Some("tok.abc")).unwrap();
        assert_eq!(req.headers().get("authorization").unwrap(), "Bearer tok.abc");
        assert_eq!(req.uri().to_string(), "wss://rdv.example/ws");
        assert!(req.headers().get("sec-websocket-key").is_some());
    }

    #[test]
    fn ws_request_without_token_has_no_authorization_header() {
        let req = ws_request("ws://10.0.0.1:7700/ws", None).unwrap();
        assert!(req.headers().get("authorization").is_none());
        let req = ws_request("ws://10.0.0.1:7700/ws", Some("")).unwrap();
        assert!(req.headers().get("authorization").is_none());
    }

    #[test]
    fn ws_request_rejects_bad_input() {
        assert!(ws_request("not a url", None).is_err());
        assert!(ws_request("ws://h/ws", Some("bad\ntoken")).is_err());
    }

    #[test]
    fn ws_url_maps_schemes_and_appends_path() {
        assert_eq!(ws_url("https://rdv.example"), "wss://rdv.example/ws");
        assert_eq!(ws_url("http://198.51.100.1:7700/"), "ws://198.51.100.1:7700/ws");
        assert_eq!(ws_url(" wss://h/ws "), "wss://h/ws");
    }

    #[test]
    fn pong_is_recognised() {
        assert!(is_pong(&json!({ "type": "pong" })));
        assert!(!is_pong(&json!({ "type": "signal_offer" })));
        assert!(!is_pong(&json!({})));
    }

    #[test]
    fn release_clears_own_sender_and_reports() {
        let (tx, _rx) = mpsc::channel::<Value>(1);
        let weak = tx.downgrade();
        let slot: Mutex<Option<Tx>> = Mutex::new(Some(tx));
        assert!(release_if_current(&slot, Some(&weak)));
        assert!(slot.lock().unwrap().is_none());
    }

    #[test]
    fn release_leaves_newer_connection_alone() {
        let (old_tx, _old_rx) = mpsc::channel::<Value>(1);
        let old_weak = old_tx.downgrade();
        drop(old_tx); // replaced by a newer connect
        let (new_tx, _new_rx) = mpsc::channel::<Value>(1);
        let slot: Mutex<Option<Tx>> = Mutex::new(Some(new_tx));
        assert!(!release_if_current(&slot, Some(&old_weak)));
        assert!(slot.lock().unwrap().is_some(), "newer sender must stay");
    }

    #[test]
    fn release_after_explicit_disconnect_reports() {
        let (tx, _rx) = mpsc::channel::<Value>(1);
        let weak = tx.downgrade();
        drop(tx);
        let slot: Mutex<Option<Tx>> = Mutex::new(None);
        assert!(release_if_current(&slot, Some(&weak)));
    }

    #[test]
    fn pick_sender_prefers_a_live_extra_route() {
        let extra = ExtraConnections::default();
        let (primary_tx, _p) = mpsc::channel::<Value>(1);
        let primary: SignalTxSlot = Mutex::new(Some(primary_tx.clone()));
        let (extra_tx, _e) = mpsc::channel::<Value>(1);
        *extra.slot("wss://b/ws").lock().unwrap() = Some(extra_tx.clone());
        extra.set_route("bob", "wss://b/ws");

        assert!(pick_sender(Some("bob"), &extra, &primary).unwrap().same_channel(&extra_tx));
        assert!(pick_sender(Some("carol"), &extra, &primary).unwrap().same_channel(&primary_tx));
        assert!(pick_sender(None, &extra, &primary).unwrap().same_channel(&primary_tx));
    }

    #[test]
    fn pick_sender_falls_back_when_the_extra_connection_is_gone() {
        let extra = ExtraConnections::default();
        let (primary_tx, _p) = mpsc::channel::<Value>(1);
        let primary: SignalTxSlot = Mutex::new(Some(primary_tx.clone()));
        let (extra_tx, extra_rx) = mpsc::channel::<Value>(1);
        *extra.slot("wss://b/ws").lock().unwrap() = Some(extra_tx);
        extra.set_route("bob", "wss://b/ws");
        drop(extra_rx); // the actor ended

        assert!(pick_sender(Some("bob"), &extra, &primary).unwrap().same_channel(&primary_tx));
        extra.disconnect_all();
        assert!(extra.sender_for("bob").is_none());
        let empty: SignalTxSlot = Mutex::new(None);
        assert!(pick_sender(Some("bob"), &extra, &empty).is_none());
    }

    #[test]
    fn verify_body_signs_the_challenge() {
        let key = SigningKey::from_bytes(&[7u8; 32]);
        let body = verify_body("u1", &key, "probe", "chal.123");
        assert_eq!(body["challenge"], "chal.123");
        assert_eq!(body["user_id"], "u1");
        let pk = URL_SAFE_NO_PAD.decode(body["public_sign_key"].as_str().unwrap()).unwrap();
        assert_eq!(pk, key.verifying_key().as_bytes());
        let sig = URL_SAFE_NO_PAD.decode(body["signature"].as_str().unwrap()).unwrap();
        let sig = Signature::from_bytes(&sig.try_into().unwrap());
        assert!(key.verifying_key().verify(b"chal.123", &sig).is_ok());
    }

    // ── Actor against a local WebSocket server ──────────────────────────────

    /// A one-connection WS server. Returns its `/ws` URL, the `Authorization`
    /// header it saw, frames it received, and a sender for frames to push.
    async fn ws_server() -> (
        String,
        tokio::sync::oneshot::Receiver<Option<String>>,
        UnboundedReceiver<String>,
        mpsc::UnboundedSender<String>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let (auth_tx, auth_rx) = tokio::sync::oneshot::channel();
        let (got_tx, got_rx) = mpsc::unbounded_channel();
        let (push_tx, mut push_rx) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut auth_tx = Some(auth_tx);
            let callback = |req: &tokio_tungstenite::tungstenite::handshake::server::Request,
                            resp: tokio_tungstenite::tungstenite::handshake::server::Response| {
                let auth = req.headers().get("authorization").map(|v| v.to_str().unwrap_or_default().to_string());
                if let Some(tx) = auth_tx.take() {
                    let _ = tx.send(auth);
                }
                Ok(resp)
            };
            let ws = tokio_tungstenite::accept_hdr_async(stream, callback).await.unwrap();
            let (mut sink, mut source) = ws.split();
            loop {
                tokio::select! {
                    msg = source.next() => match msg {
                        Some(Ok(WsMessage::Text(t))) => { let _ = got_tx.send(t.to_string()); }
                        Some(Ok(_)) => {}
                        _ => break,
                    },
                    push = push_rx.recv() => match push {
                        Some(t) => { let _ = sink.send(WsMessage::Text(t.into())).await; }
                        None => { let _ = sink.close().await; break; }
                    },
                }
            }
        });
        (url, auth_rx, got_rx, push_tx)
    }

    async fn next_event(rx: &mut UnboundedReceiver<(String, Value)>) -> (String, Value) {
        tokio::time::timeout(Duration::from_secs(5), rx.recv()).await.expect("event timeout").expect("sink closed")
    }

    #[tokio::test]
    async fn primary_actor_relays_both_ways_and_reports_state() {
        let (url, auth_rx, mut got_rx, push_tx) = ws_server().await;
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<(String, Value)>();
        let sink: SharedSink = Arc::new(ev_tx);
        let slot: Arc<SignalTxSlot> = Arc::default();

        connect(&url, Some("tok-1"), slot.clone(), sink, Role::Primary).unwrap();
        assert_eq!(next_event(&mut ev_rx).await, ("signal_state".into(), json!("connecting")));
        assert_eq!(next_event(&mut ev_rx).await, ("signal_state".into(), json!("connected")));
        assert_eq!(auth_rx.await.unwrap().as_deref(), Some("Bearer tok-1"));

        // Outgoing: through the stored sender.
        let tx = slot.lock().unwrap().clone().unwrap();
        tx.send(json!({ "type": "signal_offer", "to": "bob" })).await.unwrap();
        let sent: Value = serde_json::from_str(&got_rx.recv().await.unwrap()).unwrap();
        assert_eq!(sent["type"], "signal_offer");

        // Incoming: pongs are swallowed, other JSON is emitted.
        push_tx.send(json!({ "type": "pong" }).to_string()).unwrap();
        push_tx.send(json!({ "type": "signal_answer", "from": "bob" }).to_string()).unwrap();
        let (name, payload) = next_event(&mut ev_rx).await;
        assert_eq!(name, "signal_message");
        assert_eq!(payload["type"], "signal_answer");

        // Server closes: the slot is released and "disconnected" reported.
        drop(push_tx);
        assert_eq!(next_event(&mut ev_rx).await, ("signal_state".into(), json!("disconnected")));
        assert!(slot.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn failed_connect_reports_error() {
        // Bind then drop, so nothing listens on the port.
        let addr = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap();
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<(String, Value)>();
        let slot: Arc<SignalTxSlot> = Arc::default();
        connect(&format!("ws://{addr}/ws"), None, slot.clone(), Arc::new(ev_tx), Role::Primary).unwrap();
        assert_eq!(next_event(&mut ev_rx).await.1, json!("connecting"));
        assert_eq!(next_event(&mut ev_rx).await.1, json!("error"));
        assert!(slot.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn extra_actor_learns_routes_and_forgets_them_on_close() {
        let (url, _auth, _got, push_tx) = ws_server().await;
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<(String, Value)>();
        let hub = Arc::new(ExtraConnections::default());
        let role = Role::Extra { url: url.clone(), hub: hub.clone() };

        connect(&url, Some("t"), hub.slot(&url), Arc::new(ev_tx), role).unwrap();
        assert_eq!(next_event(&mut ev_rx).await, ("signal_extra_state".into(), json!({ "url": url, "state": "connecting" })));
        assert_eq!(next_event(&mut ev_rx).await.1["state"], "connected");

        push_tx.send(json!({ "type": "signal_offer", "from": "carol" }).to_string()).unwrap();
        assert_eq!(next_event(&mut ev_rx).await.0, "signal_message");
        assert!(hub.sender_for("carol").is_some(), "route learned from the incoming signal");

        drop(push_tx);
        assert_eq!(next_event(&mut ev_rx).await.1["state"], "disconnected");
        assert!(hub.sender_for("carol").is_none());
    }

    #[tokio::test]
    async fn replaced_connection_closes_quietly() {
        let (url1, _a1, _g1, _p1) = ws_server().await;
        let (url2, _a2, _g2, _p2) = ws_server().await;
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<(String, Value)>();
        let sink: SharedSink = Arc::new(ev_tx);
        let slot: Arc<SignalTxSlot> = Arc::default();

        connect(&url1, None, slot.clone(), sink.clone(), Role::Primary).unwrap();
        assert_eq!(next_event(&mut ev_rx).await.1, json!("connecting"));
        assert_eq!(next_event(&mut ev_rx).await.1, json!("connected"));
        connect(&url2, None, slot.clone(), sink, Role::Primary).unwrap();
        assert_eq!(next_event(&mut ev_rx).await.1, json!("connecting"));
        assert_eq!(next_event(&mut ev_rx).await.1, json!("connected"));
        // The first actor ends without a "disconnected" event.
        let quiet = tokio::time::timeout(Duration::from_millis(300), ev_rx.recv()).await;
        assert!(quiet.is_err(), "unexpected event: {quiet:?}");
        assert!(slot.lock().unwrap().is_some());
    }
}
