/// LAN discovery and local signaling.
///
/// Two responsibilities:
///   1. Run a local WebSocket server so LAN peers can exchange WebRTC
///      signals without any external rendezvous server.
///   2. Register an mDNS service so peers on the same network automatically
///      discover and connect to each other.
///
/// Architecture
/// ─────────────
/// Each HexField instance:
///   • Binds a TCP listener on a random port (the "LAN signal port").
///   • Registers `_hexfield._tcp.local.` in mDNS with the userId as the
///     instance name, advertising that port.
///   • When a LAN peer is discovered via mDNS, calls `connect_to_lan_peer`
///     which establishes an outgoing WS connection to that peer's signal port
///     and stores a sender in the shared `LanPeers` map.
///   • Incoming connections do the same: after the `lan_hello` handshake the
///     incoming WS sender is stored in the same map.
///
/// `signal_send` consults this map first; if the target userId has an entry
/// the signal is delivered directly without touching the rendezvous server.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::stream::FuturesUnordered;
use futures_util::{SinkExt, StreamExt};
use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use serde_json::{json, Value};
use crate::event_sink::SharedSink;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc::UnboundedSender;
use tokio::sync::Mutex;
use tokio_tungstenite::{accept_async, tungstenite::Message as WsMessage, MaybeTlsStream, WebSocketStream};

/// Monotonically increasing counter used to give each `register_peer` call a
/// unique generation ID so that stale cleanup tasks cannot remove a newer entry.
static PEER_GENERATION: AtomicU64 = AtomicU64::new(0);

/// `userId → (generation, WS sender)` for every connected LAN peer.
/// The generation field lets cleanup tasks avoid removing a fresher entry that
/// replaced their own (see the comment in `register_peer`).
pub type LanPeers = Mutex<HashMap<String, (u64, UnboundedSender<Value>)>>;

// ── Local WS signal server ─────────────────────────────────────────────────

/// Bind `port` (0 = OS-assigned) for IPv6 and IPv4 on one socket, so an invite
/// can offer both kinds of address with the same port. Falls back to IPv4 only
/// where IPv6 is switched off.
fn bind_signal_listener(port: u16) -> std::io::Result<TcpListener> {
    let bind = |addr: SocketAddr| -> std::io::Result<TcpListener> {
        let socket = socket2::Socket::new(
            socket2::Domain::for_address(addr),
            socket2::Type::STREAM,
            Some(socket2::Protocol::TCP),
        )?;
        if addr.is_ipv6() {
            // Windows defaults to IPv6 only.
            socket.set_only_v6(false)?;
        }
        // What tokio's own bind does. On Windows the option means something
        // else: it lets another program take over the port.
        #[cfg(unix)]
        socket.set_reuse_address(true)?;
        socket.set_nonblocking(true)?;
        socket.bind(&addr.into())?;
        socket.listen(1024)?;
        TcpListener::from_std(socket.into())
    };
    bind((Ipv6Addr::UNSPECIFIED, port).into()).or_else(|e| {
        log::info!("[LAN] No dual-stack listener ({}), using IPv4 only", e);
        bind((Ipv4Addr::UNSPECIFIED, port).into())
    })
}

/// Bind a TCP listener on `port` (0 = OS-assigned), spawn the accept loop,
/// return the bound port.
pub async fn start_lan_server(
    app_handle: SharedSink,
    lan_peers: Arc<LanPeers>,
    port: u16,
) -> Result<u16, String> {
    let listener = bind_signal_listener(port)
        .map_err(|e| format!("LAN listener bind failed: {}", e))?;

    let port = listener
        .local_addr()
        .map_err(|e| e.to_string())?
        .port();

    let app = app_handle.clone();
    let peers = Arc::clone(&lan_peers);

    tokio::spawn(async move {
        log::info!("[LAN] Signal server listening on port {}", port);
        loop {
            match listener.accept().await {
                Ok((stream, peer_addr)) => {
                    log::debug!("[LAN] Incoming TCP from {}", peer_addr);
                    let app2 = app.clone();
                    let peers2 = Arc::clone(&peers);
                    tokio::spawn(handle_incoming_lan_connection(stream, peers2, app2));
                }
                Err(e) => {
                    // A client that reset its connection, or too many open
                    // sockets. Both pass, so keep listening.
                    log::error!("[LAN] Accept error: {}", e);
                    tokio::time::sleep(ACCEPT_RETRY_DELAY).await;
                }
            }
        }
    });

    Ok(port)
}

/// Pause after a failed accept, so a lasting error does not spin.
const ACCEPT_RETRY_DELAY: Duration = Duration::from_millis(200);

/// A client must finish the handshake and say who it is within this time, or it
/// would hold a socket open for nothing.
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);

async fn handle_incoming_lan_connection(
    stream: TcpStream,
    lan_peers: Arc<LanPeers>,
    app: SharedSink,
) {
    let Ok(Some((peer_user_id, ws))) = tokio::time::timeout(HELLO_TIMEOUT, accept_hello(stream)).await else {
        return;
    };
    let (mut sink, mut source) = ws.split();

    log::info!("[LAN] Peer {} connected (incoming)", peer_user_id);
    register_peer(
        peer_user_id.clone(),
        Arc::clone(&lan_peers),
        app.clone(),
        &mut sink,
        &mut source,
    )
    .await;
}

/// WebSocket handshake plus the client's `lan_hello`. Returns its user ID.
async fn accept_hello(stream: TcpStream) -> Option<(String, WebSocketStream<TcpStream>)> {
    let mut ws = match accept_async(stream).await {
        Ok(ws) => ws,
        Err(e) => {
            log::warn!("[LAN] WS handshake error: {}", e);
            return None;
        }
    };

    // First frame must be { "type": "lan_hello", "userId": "<uuid>" }
    let peer_user_id = match ws.next().await {
        Some(Ok(WsMessage::Text(text))) => {
            match serde_json::from_str::<Value>(&text) {
                Ok(v)
                    if v.get("type").and_then(|t| t.as_str()) == Some("lan_hello") =>
                {
                    match v.get("userId").and_then(|u| u.as_str()) {
                        Some(uid) => uid.to_string(),
                        None => {
                            log::warn!("[LAN] lan_hello missing userId");
                            return None;
                        }
                    }
                }
                _ => {
                    log::warn!("[LAN] Expected lan_hello as first message");
                    return None;
                }
            }
        }
        _ => return None,
    };
    Some((peer_user_id, ws))
}

// ── Outgoing LAN client ────────────────────────────────────────────────────

/// An address a peer's signal server may be reachable at (invite endpoint).
#[derive(Debug, Clone, serde::Deserialize)]
pub struct SignalEndpoint {
    pub addr: String,
    pub port: u16,
}

impl SignalEndpoint {
    /// `ws://` URL; IPv6 addresses need brackets.
    fn url(&self) -> String {
        match self.addr.parse::<Ipv6Addr>() {
            Ok(v6) => format!("ws://[{}]:{}", v6, self.port),
            Err(_) => format!("ws://{}:{}", self.addr, self.port),
        }
    }
}

/// Give up on a peer's addresses after this long. An address behind a NAT or
/// firewall does not answer at all, and the OS would wait 20 s or more. Long
/// enough for three TCP connection retries (after 1, 3 and 7 s).
const DIAL_TIMEOUT: Duration = Duration::from_secs(8);

/// Invites come from other people: don't let one make us dial a long list.
const MAX_DIAL_ENDPOINTS: usize = 8;

/// Dial all endpoints at once and keep the first that completes a WebSocket
/// handshake. The others are dropped before they send `lan_hello`, so the host
/// never registers them.
async fn dial_first(
    endpoints: &[SignalEndpoint],
) -> Result<(WebSocketStream<MaybeTlsStream<TcpStream>>, String), String> {
    let mut attempts: FuturesUnordered<_> = endpoints
        .iter()
        .take(MAX_DIAL_ENDPOINTS)
        .map(|ep| async move {
            let url = ep.url();
            match tokio::time::timeout(DIAL_TIMEOUT, tokio_tungstenite::connect_async(&url)).await {
                Ok(Ok((ws, _))) => Ok((ws, url)),
                Ok(Err(e)) => Err(format!("{}: {}", url, e)),
                Err(_) => Err(format!("{}: timed out", url)),
            }
        })
        .collect();

    let mut errors = Vec::new();
    while let Some(attempt) = attempts.next().await {
        match attempt {
            Ok(connected) => return Ok(connected),
            Err(e) => errors.push(e),
        }
    }
    if errors.is_empty() {
        errors.push("no address to connect to".to_string());
    }
    Err(format!("[LAN] connect failed: {}", errors.join("; ")))
}

/// Connect to another peer's LAN signal server, at whichever of its
/// `endpoints` answers first.
pub async fn connect_to_lan_peer(
    user_id: String,
    endpoints: Vec<SignalEndpoint>,
    local_user_id: String,
    lan_peers: Arc<LanPeers>,
    app: SharedSink,
) -> Result<(), String> {
    // Skip if already connected to this peer.
    {
        let peers = lan_peers.lock().await;
        if peers.contains_key(&user_id) {
            log::debug!("[LAN] Already have connection to {}", user_id);
            return Ok(());
        }
    }

    log::info!("[LAN] Connecting to peer {} at {} address(es)", user_id, endpoints.len());
    let (ws, url) = dial_first(&endpoints).await?;

    let (mut sink, mut source) = ws.split();

    // Introduce ourselves.
    let hello = json!({ "type": "lan_hello", "userId": local_user_id });
    sink.send(WsMessage::Text(
        serde_json::to_string(&hello).unwrap().into(),
    ))
    .await
    .map_err(|e| e.to_string())?;

    log::info!("[LAN] Connected to peer {} at {} (outgoing)", user_id, url);
    let uid = user_id.clone();
    let peers2 = Arc::clone(&lan_peers);
    let app2 = app.clone();

    tokio::spawn(async move {
        register_peer(uid, peers2, app2, &mut sink, &mut source).await;
    });

    Ok(())
}

/// Common loop for both incoming and outgoing LAN connections:
/// stores a sender in `lan_peers`, relays incoming frames as Tauri
/// `signal_message` events, watches for a drain message from the sender.
async fn register_peer(
    user_id: String,
    lan_peers: Arc<LanPeers>,
    app: SharedSink,
    sink: &mut (impl SinkExt<WsMessage, Error = tokio_tungstenite::tungstenite::Error>
              + Unpin
              + Send),
    source: &mut (impl StreamExt<Item = Result<WsMessage, tokio_tungstenite::tungstenite::Error>>
               + Unpin
               + Send),
) {
    let gen = PEER_GENERATION.fetch_add(1, Ordering::SeqCst);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Value>();

    {
        let mut peers = lan_peers.lock().await;
        // Drop any previous sender — its task detects the closed channel and exits.
        peers.insert(user_id.clone(), (gen, tx));
    }

    let uid = user_id.clone();
    let peers_ref = Arc::clone(&lan_peers);
    let app_ref = app.clone();

    loop {
        tokio::select! {
            // Incoming WS frame → emit signal_message Tauri event
            msg = source.next() => {
                match msg {
                    Some(Ok(WsMessage::Text(text))) => {
                        if let Ok(payload) = serde_json::from_str::<Value>(&text) {
                            if let Err(e) = app.emit("signal_message", payload) {
                                log::error!("[LAN] emit signal_message: {}", e);
                            }
                        }
                    }
                    Some(Ok(WsMessage::Close(_))) | None => {
                        log::info!("[LAN] Peer {} disconnected", uid);
                        break;
                    }
                    Some(Err(e)) => {
                        log::warn!("[LAN] WS error from {}: {}", uid, e);
                        break;
                    }
                    _ => {} // Ping / Pong handled by tungstenite
                }
            }
            // Outgoing message queued by signal_send
            outgoing = rx.recv() => {
                match outgoing {
                    Some(payload) => {
                        let text = serde_json::to_string(&payload).unwrap_or_default();
                        if let Err(e) = sink.send(WsMessage::Text(text.into())).await {
                            log::warn!("[LAN] Send to {} failed: {}", uid, e);
                            break;
                        }
                    }
                    // Sender was dropped (e.g. replaced by a newer connection)
                    None => break,
                }
            }
        }
    }

    // Only remove the map entry if it still belongs to this task's generation.
    // When mDNS causes both sides to dial each other simultaneously, the second
    // connection replaces our entry (gen changes). If we removed unconditionally
    // we would delete the valid replacement and leave the map empty.
    {
        let mut peers = peers_ref.lock().await;
        if peers.get(&uid).map(|(g, _)| *g) == Some(gen) {
            peers.remove(&uid);
            let _ = app_ref.emit("lan_peer_lost", json!({ "userId": uid }));
        }
    }
}

// ── mDNS ──────────────────────────────────────────────────────────────────

/// Register this instance and browse for peers.
/// Emits Tauri events `lan_peer_discovered` / `lan_peer_lost`.
pub fn start_mdns(
    user_id: String,
    port: u16,
    app: SharedSink,
) -> Result<(), String> {
    let daemon = ServiceDaemon::new().map_err(|e| format!("[mDNS] daemon: {}", e))?;

    let local_ip = get_primary_local_ip();
    let host_name = format!("{}.local.", &user_id[..8]); // short, valid hostname label

    let mut properties = HashMap::new();
    properties.insert("userId".to_string(), user_id.clone());

    // Instance name = full userId (UUIDs are valid mDNS instance names).
    let service = ServiceInfo::new(
        "_hexfield._tcp.local.",
        &user_id,
        &host_name,
        local_ip,
        port,
        properties,
    )
    .map_err(|e| format!("[mDNS] ServiceInfo: {}", e))?;

    daemon
        .register(service)
        .map_err(|e| format!("[mDNS] register: {}", e))?;

    log::info!("[mDNS] Registered as {} on port {}", user_id, port);

    let receiver = daemon
        .browse("_hexfield._tcp.local.")
        .map_err(|e| format!("[mDNS] browse: {}", e))?;

    let my_user_id = user_id.clone();

    // mdns-sd's Receiver is Send-able; process it in a blocking thread.
    std::thread::spawn(move || {
        // Keep _daemon alive so our service stays registered.
        let _daemon = daemon;

        for event in receiver {
            match event {
                ServiceEvent::ServiceResolved(info) => {
                    // Extract userId from TXT properties.
                    let peer_user_id = info
                        .get_properties()
                        .get_property_val_str("userId")
                        .unwrap_or("")
                        .to_string();

                    if peer_user_id.is_empty() || peer_user_id == my_user_id {
                        continue;
                    }

                    // Prefer the first IPv4 address.
                    let Some(peer_addr) = info
                        .get_addresses()
                        .iter()
                        .find(|a| a.is_ipv4())
                        .map(|a| a.to_string())
                    else {
                        continue;
                    };

                    let peer_port = info.get_port();
                    log::info!(
                        "[mDNS] Discovered {} at {}:{}",
                        peer_user_id,
                        peer_addr,
                        peer_port
                    );

                    let _ = app.emit(
                        "lan_peer_discovered",
                        json!({
                            "userId": peer_user_id,
                            "addr":   peer_addr,
                            "port":   peer_port,
                        }),
                    );
                }
                ServiceEvent::ServiceRemoved(_, full_name) => {
                    log::debug!("[mDNS] Service removed: {}", full_name);
                    // Extract instance name (userId) from full name.
                    if let Some(uid) = full_name.split("._hexfield.").next() {
                        if uid != my_user_id {
                            let _ = app.emit("lan_peer_lost", json!({ "userId": uid }));
                        }
                    }
                }
                _ => {}
            }
        }

        log::info!("[mDNS] Browser thread exiting");
    });

    Ok(())
}

// ── Utilities ─────────────────────────────────────────────────────────────

/// Get the primary local IPv4 address using the UDP routing trick.
/// Works offline (no packet is actually sent).
pub fn get_primary_local_ip() -> IpAddr {
    let socket = match std::net::UdpSocket::bind("0.0.0.0:0") {
        Ok(s) => s,
        Err(_) => return IpAddr::V4(Ipv4Addr::LOCALHOST),
    };
    // Address doesn't need to be reachable; we just need to ask the OS
    // which interface it would use.
    let _ = socket.connect("8.8.8.8:80");
    socket
        .local_addr()
        .map(|a| a.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
}

/// The public IPv6 address this machine uses for the internet, if it has one.
/// Same trick as `get_primary_local_ip`: no packet is sent.
pub fn get_public_ipv6() -> Option<Ipv6Addr> {
    let socket = std::net::UdpSocket::bind("[::]:0").ok()?;
    socket.connect("[2001:4860:4860::8888]:80").ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V6(v6) if is_public_ipv6(&v6) => Some(v6),
        _ => None,
    }
}

/// Native global unicast (2000::/3). Leaves out the Teredo (2001::/32) and 6to4
/// (2002::/16) tunnels, which rarely accept incoming connections.
fn is_public_ipv6(addr: &Ipv6Addr) -> bool {
    let s = addr.segments();
    let teredo = s[0] == 0x2001 && s[1] == 0;
    let six_to_four = s[0] == 0x2002;
    (s[0] & 0xe000) == 0x2000 && !teredo && !six_to_four
}

/// Addresses of this machine for invites and join capsules: the LAN address,
/// then the public IPv6 address, which needs no port mapping (the router's
/// firewall may still block it).
pub fn local_endpoints(port: u16) -> Vec<Value> {
    let mut endpoints = vec![json!({
        "type": "lan",
        "addr": get_primary_local_ip().to_string(),
        "port": port,
    })];
    if let Some(v6) = get_public_ipv6() {
        endpoints.push(json!({ "type": "direct", "addr": v6.to_string(), "port": port }));
    }
    endpoints
}

#[cfg(test)]
mod tests {
    use super::*;

    fn endpoint(addr: &str, port: u16) -> SignalEndpoint {
        SignalEndpoint { addr: addr.to_string(), port }
    }

    /// Accept one WebSocket on `listener` and hand back its first message.
    async fn first_message(listener: TcpListener) -> Option<String> {
        let (stream, _) = listener.accept().await.ok()?;
        let mut ws = accept_async(stream).await.ok()?;
        match ws.next().await? {
            Ok(WsMessage::Text(t)) => Some(t.to_string()),
            _ => None,
        }
    }

    #[test]
    fn urls_put_ipv6_in_brackets() {
        assert_eq!(endpoint("192.168.1.5", 4000).url(), "ws://192.168.1.5:4000");
        assert_eq!(endpoint("2600:1700::5", 4000).url(), "ws://[2600:1700::5]:4000");
    }

    #[test]
    fn only_native_global_ipv6_counts_as_public() {
        let public = |a: &str| is_public_ipv6(&a.parse().unwrap());
        assert!(public("2600:1700:abcd::5"));
        assert!(public("2a02:8108::1"));
        for not_public in ["::1", "fe80::1", "fd12:3456::1", "::ffff:192.0.2.1", "2002:c000:201::1", "2001:0:53aa::1"] {
            assert!(!public(not_public), "{not_public}");
        }
    }

    #[tokio::test]
    async fn listener_accepts_ipv4_and_ipv6_on_one_port() {
        let listener = bind_signal_listener(0).unwrap();
        let addr = listener.local_addr().unwrap();
        TcpStream::connect(("127.0.0.1", addr.port())).await.unwrap();
        if addr.is_ipv6() {
            TcpStream::connect(("::1", addr.port())).await.unwrap();
        }
    }

    #[tokio::test]
    async fn an_address_that_never_answers_does_not_delay_the_one_that_works() {
        // Accepts TCP but never answers the WebSocket handshake.
        let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let good = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoints = [
            endpoint("127.0.0.1", silent.local_addr().unwrap().port()),
            endpoint("127.0.0.1", good.local_addr().unwrap().port()),
        ];
        let host = tokio::spawn(first_message(good));

        let started = std::time::Instant::now();
        let (mut ws, url) = dial_first(&endpoints).await.unwrap();
        assert!(started.elapsed() < DIAL_TIMEOUT / 2);
        assert_eq!(url, endpoints[1].url());
        ws.send(WsMessage::Text("hi".into())).await.unwrap();
        assert_eq!(host.await.unwrap().as_deref(), Some("hi"));
    }

    #[tokio::test]
    async fn hello_names_the_client_and_a_dropped_dial_is_ignored() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ep = [endpoint("127.0.0.1", listener.local_addr().unwrap().port())];

        // A losing dial: handshake done, then dropped without lan_hello.
        let host = async { accept_hello(listener.accept().await.unwrap().0).await };
        let (dropped, _) = tokio::join!(host, async { drop(dial_first(&ep).await.unwrap()) });
        assert!(dropped.is_none());

        let host = async { accept_hello(listener.accept().await.unwrap().0).await };
        let joiner = async {
            let (mut ws, _) = dial_first(&ep).await.unwrap();
            let hello = json!({ "type": "lan_hello", "userId": "bob" }).to_string();
            ws.send(WsMessage::Text(hello.into())).await.unwrap();
            ws
        };
        let (accepted, _ws) = tokio::join!(host, joiner);
        assert_eq!(accepted.unwrap().0, "bob");
    }

    #[tokio::test]
    async fn dialing_reports_every_failed_address() {
        // Bind and drop, so nothing listens on the port.
        let port = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
        let err = dial_first(&[endpoint("127.0.0.1", port), endpoint("::1", port)]).await.unwrap_err();
        assert!(err.contains("127.0.0.1") && err.contains("[::1]"), "{err}");
        assert!(dial_first(&[]).await.is_err());
    }
}
