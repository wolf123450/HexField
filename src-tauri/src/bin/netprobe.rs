//! hexfield-netprobe — headless driver for HexField's networking stack.
//!
//! Runs the app's real `lan` signaling and `webrtc_manager` code with no
//! WebView, so connectivity can be tested on servers and in the NAT lab
//! (`scripts/netlab/`). Signals are routed the way `networkStore.ts` routes
//! them: `webrtc_offer/answer/ice` events go out over the LAN WebSocket as
//! `signal_offer/answer/ice`, and incoming `signal_message` events are fed
//! back into the WebRTC manager.
//!
//! Host (waits for a peer):
//!   hexfield-netprobe --id host --listen-port 7800 [--timeout-secs 120]
//! Joiner (mirrors JoinView: dial the host's signal endpoint, then offer):
//!   hexfield-netprobe --id joiner --connect 10.0.1.2:7800 --peer host --pings 20
//!
//! Rendezvous signaling (plan step 1): both sides authenticate with an Ed25519
//! key and exchange signals through `hexfield-server`. A joiner given both
//! `--connect` and `--rendezvous` tries the direct dial first and falls back,
//! like JoinView:
//!   hexfield-netprobe --id host --rendezvous http://198.51.100.1:7700
//!   hexfield-netprobe --id joiner --peer host --rendezvous http://198.51.100.1:7700
//! Manual code exchange (plan step 1b): non-trickle offer/answer passed through
//! files, standing in for the codes users paste in the Direct Connect modal:
//!   hexfield-netprobe --id host --offer-out offer.json --answer-in answer.json
//!   hexfield-netprobe --id joiner --offer-in offer.json --answer-out answer.json
//!
//! The joiner prints one JSON result line on stdout and exits 0 when the data
//! channel opened and every ping was echoed, 1 otherwise.
//!
//! Voice mode (plan step 6b): `--media-secs <s>` adds an Opus track after the
//! echo stage, as joining a voice channel does; the host answers with its own.
//! `media.up` / `media.down` report loss and jitter as received, and the round
//! trip from RTCP. `--max-loss-pct`, `--max-jitter-ms` and `--max-media-rtt-ms`
//! turn them into pass/fail. The received voice also runs through the app's
//! playout buffer, and `--max-silence-ms` limits the holes a listener would hear.
//! With `--max-freeze-ms` the joiner also shares a synthetic screen (H.264), and
//! the host must keep getting pictures; `media.video` has the result.
//!
//! Long-run mode (plan step 4): `--duration <s>` pings every
//! `--ping-interval-ms` (default 1000) for that long and recovers like the app:
//! the manager restarts ICE on its own, and the probe reconnects (re-dialing
//! the signal server when its route is gone, then a fresh offer) with backoff
//! after a disconnect, a lost signal route, or `--reconnect-after-secs` without
//! an echo (the app's heartbeat timeout). It exits 0 when echoes flow again at
//! the end of the run, and reports reconnects, ICE restarts and downtime.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use hexfield_lib::event_sink::SharedSink;
use hexfield_lib::lan::{self, LanPeers};
use hexfield_lib::media_manager::{voice_encoder, MediaManager};
use hexfield_lib::rendezvous::{self, SignalTxSlot};
use hexfield_lib::webrtc_manager::WebRTCManager;
use serde_json::{json, Value};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::media::Sample;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;

const USAGE: &str = "\
Usage: hexfield-netprobe --id <userId> [options]

  --listen-port <port>   Run the LAN signal server on this port (host role)
  --connect <addr:port>  Dial a host's signal server (joiner role; needs --peer).
                         Repeatable: all are dialed at once and the first to
                         answer wins. IPv6 as [addr]:port
  --peer <userId>        The host's userId
  --rendezvous <url>     Authenticate with this hexfield-server (http://host:port)
                         and signal through its /ws. Host: no --listen-port needed.
                         Joiner: with --peer; with --connect too, the direct dial
                         is tried first and the rendezvous is the fallback
  --dial-timeout-secs <n> Joiner: give up the direct dial after n s when
                         --rendezvous is the fallback (default 5)
  --offer-out <file>     Host, manual exchange: write the offer here, then wait
  --answer-in <file>     for the answer in this file (both needed)
  --offer-in <file>      Joiner, manual exchange: wait for the offer in this file,
  --answer-out <file>    write the answer here (both needed)
  --ice <url>            ICE server URL, repeatable (stun:… / turn:…). Default: Google STUN
  --turn-user <user>     Username for turn: URLs
  --turn-pass <pass>     Credential for turn: URLs
  --relay-only           Only use TURN relay candidates (needs a turn: --ice URL)
  --expect-type <t>      Joiner: fail unless the connection type is lan|direct|relay
  --pings <n>            Data-channel echo round trips after connecting (default 10)
  --ping-timeout-secs <n> Joiner: wait up to n s for each echo (default 5). A long
                         value lets a stalled data channel recover (watchdog
                         reconnect) inside the echo stage
  --ping-interval-ms <n> Joiner: pause n ms between echoes (default 0), to spread
                         the echo stage over a longer time
  --duration <s>         Joiner: long-run mode — ping for s seconds after connecting,
                         reconnect on failures, report downtime (see above).
                         Not with a manual exchange (it cannot re-signal)
  --reconnect-after-secs <n> Long-run mode: reconnect after n s without an echo
                         (default 25, the app's heartbeat timeout)
  --media-secs <s>       Joiner: after the echo stage, exchange synthetic voice with
                         the host for s seconds. Not with --duration
  --max-loss-pct <p>     Voice: fail above this packet loss, either direction (default 100)
  --max-jitter-ms <n>    Voice: fail above this jitter, either direction (default no limit)
  --max-media-rtt-ms <n> Voice: fail above this RTCP round-trip time (default no limit)
  --max-silence-ms <n>   Voice: fail if playout went silent for longer in total,
                         either direction (default no limit)
  --max-freeze-ms <n>    Also send synthetic video to the host for the same time;
                         fail if its picture stood still for longer
  --timeout-secs <n>     Joiner: give up connecting after n s (default 30).
                         Host: exit after n s (default 0 = run until killed)
  --no-relay-retry       Do not re-offer relay-only when the first attempt stalls
                         (shows the raw outcome of mixed candidate sets)
  --verbose              Debug logging to stderr
  --debug-deps           Also debug-log dependency crates (webrtc-rs ICE/TURN)
  --trace-deps           Also trace-log dependency crates (every ICE check)";

struct Args {
    id: String,
    listen_port: Option<u16>,
    connect: Vec<lan::SignalEndpoint>,
    peer: Option<String>,
    rendezvous: Option<String>,
    dial_timeout_secs: u64,
    offer_out: Option<PathBuf>,
    answer_in: Option<PathBuf>,
    offer_in: Option<PathBuf>,
    answer_out: Option<PathBuf>,
    ice: Vec<String>,
    turn_user: String,
    turn_pass: String,
    pings: u32,
    ping_timeout_secs: u64,
    ping_interval_ms: u64,
    timeout_secs: Option<u64>,
    duration_secs: Option<u64>,
    reconnect_after_secs: u64,
    media_secs: Option<u64>,
    media_limits: MediaLimits,
    relay_only: bool,
    expect_type: Option<String>,
    no_relay_retry: bool,
    verbose: bool,
    debug_deps: bool,
    trace_deps: bool,
}

fn parse_args() -> Result<Args, String> {
    let mut args = Args {
        id: String::new(),
        listen_port: None,
        connect: Vec::new(),
        peer: None,
        rendezvous: None,
        dial_timeout_secs: 5,
        offer_out: None,
        answer_in: None,
        offer_in: None,
        answer_out: None,
        ice: Vec::new(),
        turn_user: String::new(),
        turn_pass: String::new(),
        pings: 10,
        ping_timeout_secs: 5,
        ping_interval_ms: 0,
        timeout_secs: None,
        duration_secs: None,
        reconnect_after_secs: 25,
        media_secs: None,
        media_limits: MediaLimits::default(),
        relay_only: false,
        expect_type: None,
        no_relay_retry: false,
        verbose: false,
        debug_deps: false,
        trace_deps: false,
    };
    let mut it = std::env::args().skip(1);
    while let Some(flag) = it.next() {
        let mut value = |name: &str| it.next().ok_or_else(|| format!("{name} needs a value"));
        match flag.as_str() {
            "--id" => args.id = value("--id")?,
            "--listen-port" => {
                args.listen_port = Some(value("--listen-port")?.parse().map_err(|e| format!("--listen-port: {e}"))?)
            }
            "--connect" => {
                let v = value("--connect")?;
                let (addr, port) = v.rsplit_once(':').ok_or("--connect expects addr:port")?;
                let port = port.parse().map_err(|e| format!("--connect port: {e}"))?;
                let addr = addr.trim_start_matches('[').trim_end_matches(']').to_string();
                args.connect.push(lan::SignalEndpoint { addr, port });
            }
            "--peer" => args.peer = Some(value("--peer")?),
            "--rendezvous" => args.rendezvous = Some(value("--rendezvous")?),
            "--dial-timeout-secs" => {
                args.dial_timeout_secs =
                    value("--dial-timeout-secs")?.parse().map_err(|e| format!("--dial-timeout-secs: {e}"))?
            }
            "--offer-out" => args.offer_out = Some(value("--offer-out")?.into()),
            "--answer-in" => args.answer_in = Some(value("--answer-in")?.into()),
            "--offer-in" => args.offer_in = Some(value("--offer-in")?.into()),
            "--answer-out" => args.answer_out = Some(value("--answer-out")?.into()),
            "--ice" => args.ice.push(value("--ice")?),
            "--turn-user" => args.turn_user = value("--turn-user")?,
            "--turn-pass" => args.turn_pass = value("--turn-pass")?,
            "--pings" => args.pings = value("--pings")?.parse().map_err(|e| format!("--pings: {e}"))?,
            "--ping-timeout-secs" => {
                args.ping_timeout_secs =
                    value("--ping-timeout-secs")?.parse().map_err(|e| format!("--ping-timeout-secs: {e}"))?
            }
            "--ping-interval-ms" => {
                args.ping_interval_ms =
                    value("--ping-interval-ms")?.parse().map_err(|e| format!("--ping-interval-ms: {e}"))?
            }
            "--timeout-secs" => {
                args.timeout_secs = Some(value("--timeout-secs")?.parse().map_err(|e| format!("--timeout-secs: {e}"))?)
            }
            "--duration" => {
                args.duration_secs = Some(value("--duration")?.parse().map_err(|e| format!("--duration: {e}"))?)
            }
            "--reconnect-after-secs" => {
                args.reconnect_after_secs =
                    value("--reconnect-after-secs")?.parse().map_err(|e| format!("--reconnect-after-secs: {e}"))?
            }
            "--media-secs" => {
                args.media_secs = Some(value("--media-secs")?.parse().map_err(|e| format!("--media-secs: {e}"))?)
            }
            "--max-loss-pct" => {
                args.media_limits.loss_pct =
                    value("--max-loss-pct")?.parse().map_err(|e| format!("--max-loss-pct: {e}"))?
            }
            "--max-jitter-ms" => {
                args.media_limits.jitter_ms =
                    value("--max-jitter-ms")?.parse().map_err(|e| format!("--max-jitter-ms: {e}"))?
            }
            "--max-media-rtt-ms" => {
                args.media_limits.rtt_ms =
                    value("--max-media-rtt-ms")?.parse().map_err(|e| format!("--max-media-rtt-ms: {e}"))?
            }
            "--max-silence-ms" => {
                args.media_limits.silence_ms =
                    value("--max-silence-ms")?.parse().map_err(|e| format!("--max-silence-ms: {e}"))?
            }
            "--max-freeze-ms" => {
                args.media_limits.freeze_ms =
                    Some(value("--max-freeze-ms")?.parse().map_err(|e| format!("--max-freeze-ms: {e}"))?)
            }
            "--relay-only" => args.relay_only = true,
            "--expect-type" => {
                let t = value("--expect-type")?;
                if !matches!(t.as_str(), "lan" | "direct" | "relay") {
                    return Err(format!("--expect-type must be lan, direct or relay, not {t}"));
                }
                args.expect_type = Some(t);
            }
            "--no-relay-retry" => args.no_relay_retry = true,
            "--verbose" => args.verbose = true,
            "--debug-deps" => {
                args.verbose = true;
                args.debug_deps = true;
            }
            "--trace-deps" => {
                args.verbose = true;
                args.debug_deps = true;
                args.trace_deps = true;
            }
            "-h" | "--help" => return Err(String::new()),
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    if args.id.is_empty() {
        return Err("--id is required".into());
    }
    validate(&args)?;
    Ok(args)
}

/// Which role the arguments select, and whether the combination is usable.
fn validate(args: &Args) -> Result<(), String> {
    if args.offer_out.is_some() != args.answer_in.is_some() {
        return Err("--offer-out and --answer-in must be given together".into());
    }
    if args.offer_in.is_some() != args.answer_out.is_some() {
        return Err("--offer-in and --answer-out must be given together".into());
    }
    if args.media_secs.is_some() && args.duration_secs.is_some() {
        return Err("--media-secs and --duration are separate modes; give one".into());
    }
    let manual_host = args.offer_out.is_some();
    let manual_joiner = args.offer_in.is_some();
    if manual_host && manual_joiner {
        return Err("a probe is either the manual host (--offer-out) or the manual joiner (--offer-in)".into());
    }
    if manual_joiner {
        if args.duration_secs.is_some() {
            return Err("--duration reconnects by re-signalling, which a manual exchange cannot do; drop --duration".into());
        }
        if !args.connect.is_empty() || args.peer.is_some() {
            return Err("--offer-in takes the peer from the offer; drop --connect/--peer".into());
        }
        return Ok(());
    }
    if !args.connect.is_empty() && args.peer.is_none() {
        return Err("--connect needs --peer".into());
    }
    if args.peer.is_some() && args.connect.is_empty() && args.rendezvous.is_none() {
        return Err("--peer needs --connect and/or --rendezvous".into());
    }
    let joiner = args.peer.is_some();
    if !joiner && args.listen_port.is_none() && args.rendezvous.is_none() && !manual_host {
        return Err("give --listen-port, --rendezvous or --offer-out (host), or --peer (joiner)".into());
    }
    if joiner && manual_host {
        return Err("--offer-out is a host option; drop --peer".into());
    }
    Ok(())
}

fn ice_servers(args: &Args) -> Vec<RTCIceServer> {
    args.ice
        .iter()
        .map(|url| {
            let is_turn = url.starts_with("turn:") || url.starts_with("turns:");
            RTCIceServer {
                urls: vec![url.clone()],
                username: if is_turn { args.turn_user.clone() } else { String::new() },
                credential: if is_turn { args.turn_pass.clone() } else { String::new() },
            }
        })
        .collect()
}

// ── Logging ─────────────────────────────────────────────────────────────────

/// HexField logs at the chosen level; dependency crates (webrtc-rs is very
/// chatty about unusable interfaces) only at error, or warn with --verbose.
struct StderrLogger;
static LOGGER: StderrLogger = StderrLogger;
static VERBOSE: AtomicBool = AtomicBool::new(false);
static DEBUG_DEPS: AtomicBool = AtomicBool::new(false);
static TRACE_DEPS: AtomicBool = AtomicBool::new(false);

impl log::Log for StderrLogger {
    fn enabled(&self, m: &log::Metadata) -> bool {
        let dep_level = if TRACE_DEPS.load(Ordering::Relaxed) {
            log::Level::Trace
        } else if DEBUG_DEPS.load(Ordering::Relaxed) {
            log::Level::Debug
        } else if VERBOSE.load(Ordering::Relaxed) {
            log::Level::Warn
        } else {
            log::Level::Error
        };
        m.target().starts_with("hexfield") || m.level() <= dep_level
    }
    fn log(&self, r: &log::Record) {
        if self.enabled(r.metadata()) {
            static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
            let secs = START.get_or_init(Instant::now).elapsed().as_secs_f64();
            eprintln!("{secs:8.3} [{:5}] {}: {}", r.level(), r.target(), r.args());
        }
    }
    fn flush(&self) {}
}

// ── Probe ───────────────────────────────────────────────────────────────────

/// Events the role loops care about, after signaling has been routed.
enum ProbeEvent {
    Connected(String),
    Disconnected(String),
    /// The LAN signal route to this peer closed (its process exited or restarted).
    RouteLost(String),
    Pong(u64),
    /// Rendezvous WebSocket state (`connecting`, `connected`, `disconnected`, `error`).
    RendezvousState(String),
    /// The rendezvous server says this user is not connected to it.
    PeerUnavailable(String),
    /// The host's side of the voice exchange (`probe_media_report`).
    MediaReport(Value),
}

struct Probe {
    id: String,
    mgr: Arc<WebRTCManager>,
    media: Arc<MediaManager>,
    sink: SharedSink,
    lan_peers: Arc<LanPeers>,
    /// Primary rendezvous connection (`--rendezvous`); empty otherwise.
    rendezvous_tx: Arc<SignalTxSlot>,
    events: UnboundedReceiver<(String, Value)>,
    /// Set when the manager fell back to a relay-only re-offer.
    relay_retried: bool,
    /// ICE restart offers the manager sent (`webrtc_ice_restart`).
    ice_restarts: u32,
    /// Latest `media_audio_stats`: how the peer's voice arrives here.
    audio_rx: Option<Value>,
    /// Synthetic voice being sent (joiner: `--media-secs`; host: in reply).
    voice: Option<tokio::task::JoinHandle<()>>,
    /// RTCP round-trip times, sampled once a second while voice is being sent.
    voice_rtts: Arc<std::sync::Mutex<Vec<f64>>>,
    /// How the peer's video arrives here.
    video_rx: Option<VideoRx>,
    /// Synthetic video being sent (joiner), and the frames sent so far.
    video: Option<tokio::task::JoinHandle<()>>,
    video_sent: Arc<AtomicU64>,
}

/// Pictures decoded from the peer's video.
struct VideoRx {
    frames: u64,
    first: Instant,
    last: Instant,
    max_freeze: Duration,
    /// `VideoReceiveStats` of the receive path.
    stats: Value,
}

impl VideoRx {
    fn frame(&mut self, now: Instant, stats: Value) {
        self.frames += 1;
        self.max_freeze = self.max_freeze.max(now - self.last);
        self.last = now;
        self.stats = stats;
    }
}

impl Probe {
    /// Start sending synthetic voice, the way `media_start_mic` does.
    async fn start_voice(&mut self, peer: &str) -> Result<(), String> {
        let track = self.mgr.add_audio_track_to_all(&self.sink).await?;
        let (mgr, peer, rtts) = (self.mgr.clone(), peer.to_string(), self.voice_rtts.clone());
        self.voice = Some(tokio::spawn(async move {
            tokio::select! {
                r = send_voice(&track) => {
                    if let Err(e) = r {
                        log::error!("[netprobe] synthetic voice stopped: {e}");
                    }
                }
                _ = sample_rtt(&mgr, &peer, &rtts) => {}
            }
        }));
        Ok(())
    }

    /// Start sharing a synthetic screen, the way `media_start_screen_share` does.
    async fn start_video(&mut self) -> Result<(), String> {
        let track = self.mgr.add_video_track_to_all(&self.sink, &self.media).await?;
        let (media, sent) = (self.media.clone(), self.video_sent.clone());
        self.video = Some(tokio::spawn(async move {
            if let Err(e) = send_video(&track, &media, &sent).await {
                log::error!("[netprobe] synthetic video stopped: {e}");
            }
        }));
        Ok(())
    }

    fn stop_media(&mut self) {
        for task in [self.voice.take(), self.video.take()].into_iter().flatten() {
            task.abort();
        }
    }

    /// This side's half of the voice result: what arrived here, and what RTCP
    /// says about what was sent from here.
    async fn media_report(&self, peer: &str) -> Value {
        let sent = self.mgr.audio_send_stats(peer).await;
        json!({
            "rx": self.audio_rx,
            "packets_sent": sent.as_ref().map(|s| s.packets_sent),
            "rtcp_lost": sent.as_ref().map(|s| s.packets_lost),
            "rtt_ms": median(&self.voice_rtts.lock().unwrap()),
            "video": self.video_rx.as_ref().map(|v| json!({
                "frames": v.frames,
                "active_ms": (v.last - v.first).as_millis() as u64,
                "max_freeze_ms": v.max_freeze.as_millis() as u64,
                "stats": v.stats,
            })),
        })
    }

    /// Send a signal the way `signal_send` does: the LAN route to the peer
    /// if one is registered, else the rendezvous connection.
    async fn send_lan(&self, to: &str, msg: Value) {
        log::debug!("[netprobe] → {to}: {} {}", msg["type"], msg["candidate"]["candidate"]);
        let lan_tx = self.lan_peers.lock().await.get(to).map(|(_, tx)| tx.clone());
        if let Some(tx) = lan_tx {
            if tx.send(msg).is_err() {
                log::warn!("[netprobe] LAN sender for {to} closed");
            }
            return;
        }
        let rdv_tx = self.rendezvous_tx.lock().ok().and_then(|g| g.clone());
        match rdv_tx {
            Some(tx) => {
                if tx.send(msg).await.is_err() {
                    log::warn!("[netprobe] rendezvous sender closed; signal to {to} dropped");
                }
            }
            None => log::warn!("[netprobe] no LAN or rendezvous route to {to}; signal dropped"),
        }
    }

    /// Route one event from the networking layer. Returns the events the role
    /// loops react to; everything else is handled here.
    async fn route(&mut self, name: &str, p: Value) -> Option<ProbeEvent> {
        let s = |k: &str| p.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
        match name {
            "webrtc_offer" | "webrtc_answer" => {
                let kind = if name == "webrtc_offer" { "signal_offer" } else { "signal_answer" };
                let to = s("to");
                let relay_only = p.get("relayOnly").and_then(Value::as_bool).unwrap_or(false);
                let msg = json!({ "type": kind, "to": to, "from": self.id, "sdp": s("sdp"), "relayOnly": relay_only });
                self.send_lan(&to, msg).await;
            }
            "webrtc_ice" => {
                let to = s("to");
                let msg = json!({
                    "type": "signal_ice", "to": to, "from": self.id,
                    "candidate": {
                        "candidate": s("candidate"),
                        "sdpMid": p.get("sdpMid"),
                        "sdpMLineIndex": p.get("sdpMlineIndex"),
                    },
                });
                self.send_lan(&to, msg).await;
            }
            "signal_state" => return p.as_str().map(|st| ProbeEvent::RendezvousState(st.to_string())),
            "signal_message" if p.get("type").and_then(Value::as_str) == Some("peer_unavailable") => {
                return Some(ProbeEvent::PeerUnavailable(s("to")));
            }
            "signal_message" => {
                let from = s("from");
                log::debug!("[netprobe] ← {from}: {}", p["type"]);
                let result = match p.get("type").and_then(Value::as_str) {
                    Some("signal_offer") => {
                        let relay_only = p.get("relayOnly").and_then(Value::as_bool).unwrap_or(false);
                        self.mgr.handle_offer(&from, s("sdp"), relay_only, &self.media, &self.sink).await
                    }
                    Some("signal_answer") => self.mgr.handle_answer(&from, s("sdp"), &self.media, &self.sink).await,
                    Some("signal_ice") => {
                        let c = p.get("candidate").cloned().unwrap_or_default();
                        let init = RTCIceCandidateInit {
                            candidate: c.get("candidate").and_then(Value::as_str).unwrap_or_default().to_string(),
                            sdp_mid: c.get("sdpMid").and_then(Value::as_str).map(str::to_string),
                            sdp_mline_index: c.get("sdpMLineIndex").and_then(Value::as_u64).map(|i| i as u16),
                            username_fragment: None,
                        };
                        self.mgr.add_ice_candidate(&from, init).await
                    }
                    other => {
                        log::debug!("[netprobe] ignoring signal {other:?} from {from}");
                        Ok(())
                    }
                };
                if let Err(e) = result {
                    log::warn!("[netprobe] signal from {from} failed: {e}");
                }
            }
            "webrtc_relay_retry" => {
                log::info!("[netprobe] {} not connected yet, relay-only retry", s("userId"));
                self.relay_retried = true;
            }
            "webrtc_ice_restart" => {
                log::info!("[netprobe] ICE restart to {} (attempt {})", s("userId"), p["attempt"]);
                self.ice_restarts += 1;
            }
            "webrtc_track" if s("kind") == "audio" => {
                // Host: answer voice with voice. The offer that carried the
                // track is fully answered by now, so this side may re-offer.
                if self.voice.is_none() {
                    if let Err(e) = self.start_voice(&s("userId")).await {
                        log::warn!("[netprobe] voice reply to {} failed: {e}", s("userId"));
                    }
                }
            }
            "media_audio_stats" => self.audio_rx = Some(p),
            "media_video_frame" => {
                let now = Instant::now();
                let rx = self.video_rx.get_or_insert(VideoRx {
                    frames: 0,
                    first: now,
                    last: now,
                    max_freeze: Duration::ZERO,
                    stats: Value::Null,
                });
                rx.frame(now, p["stats"].clone());
            }
            "lan_peer_lost" => return Some(ProbeEvent::RouteLost(s("userId"))),
            "webrtc_connected" => return Some(ProbeEvent::Connected(s("userId"))),
            "webrtc_disconnected" => return Some(ProbeEvent::Disconnected(s("userId"))),
            "webrtc_data" => {
                let from = s("from");
                let msg: Value = serde_json::from_str(&s("payload")).unwrap_or_default();
                match msg.get("type").and_then(Value::as_str) {
                    Some("probe_ping") => {
                        let pong = json!({ "type": "probe_pong", "seq": msg["seq"] });
                        if let Err(e) = self.mgr.send(&from, pong.to_string()).await {
                            log::warn!("[netprobe] pong to {from} failed: {e}");
                        }
                    }
                    Some("probe_media_stop") => {
                        self.stop_media();
                        let report = json!({ "type": "probe_media_report", "report": self.media_report(&from).await });
                        if let Err(e) = self.mgr.send(&from, report.to_string()).await {
                            log::warn!("[netprobe] media report to {from} failed: {e}");
                        }
                    }
                    Some("probe_media_report") => return Some(ProbeEvent::MediaReport(msg["report"].clone())),
                    Some("probe_pong") => return msg["seq"].as_u64().map(ProbeEvent::Pong),
                    _ => {}
                }
            }
            other => log::debug!("[netprobe] event {other}: {p}"),
        }
        None
    }

    /// Wait for the next event the role loop cares about, until `deadline`.
    async fn next(&mut self, deadline: Instant) -> Option<ProbeEvent> {
        loop {
            let (name, payload) =
                tokio::time::timeout_at(deadline.into(), self.events.recv()).await.ok()??;
            if let Some(ev) = self.route(&name, payload).await {
                return Some(ev);
            }
        }
    }
}

async fn run_host(mut probe: Probe, timeout: Option<Duration>, manual: Option<(PathBuf, PathBuf)>) -> i32 {
    // Year-long deadline stands in for "run until killed".
    let deadline = Instant::now() + timeout.unwrap_or(Duration::from_secs(365 * 24 * 3600));
    if let Some((offer_out, answer_in)) = manual {
        if let Err(e) = host_manual_exchange(&mut probe, &offer_out, &answer_in, deadline).await {
            println!("{}", json!({ "event": "manual_failed", "error": e }));
            return 1;
        }
    }
    while Instant::now() < deadline {
        match probe.next(deadline).await {
            Some(ProbeEvent::Connected(peer)) => {
                let types = probe.mgr.selected_candidate_types(&peer).await;
                let connection_type = probe.mgr.connection_type(&peer).await.map(|t| t.as_str());
                println!(
                    "{}",
                    json!({ "event": "connected", "peer": peer, "candidates": types, "connection_type": connection_type })
                );
            }
            Some(ProbeEvent::Disconnected(peer)) => {
                println!("{}", json!({ "event": "disconnected", "peer": peer }));
            }
            Some(ProbeEvent::RendezvousState(state)) => {
                println!("{}", json!({ "event": "rendezvous", "state": state }));
            }
            Some(ProbeEvent::Pong(_) | ProbeEvent::PeerUnavailable(_) | ProbeEvent::RouteLost(_) | ProbeEvent::MediaReport(_)) => {}
            None => break,
        }
    }
    0
}

// ── Synthetic voice (plan step 6b) ──────────────────────────────────────────

/// Quality limits for the voice stage (`--max-*`), applied to both directions.
#[derive(Debug, Clone, Copy)]
struct MediaLimits {
    loss_pct: f64,
    jitter_ms: f64,
    rtt_ms: f64,
    silence_ms: f64,
    /// `Some`: also send video, and allow the picture to stand still this long.
    freeze_ms: Option<u64>,
}

impl Default for MediaLimits {
    fn default() -> Self {
        MediaLimits {
            loss_pct: 100.0,
            jitter_ms: f64::INFINITY,
            rtt_ms: f64::INFINITY,
            silence_ms: f64::INFINITY,
            freeze_ms: None,
        }
    }
}

/// Share of the sent packets the receiver must have been in a position to see
/// (sequence span / packets sent). Catches a stream that starts late or dies early,
/// which loss alone does not show.
const MIN_MEDIA_COVERAGE: f64 = 0.9;

/// Send a tone as 20 ms Opus frames in real time, with the mic encoder's settings.
async fn send_voice(track: &TrackLocalStaticSample) -> Result<(), String> {
    const FRAME: usize = 960;
    let mut encoder = voice_encoder().map_err(|e| e.to_string())?;
    let mut ticker = tokio::time::interval(Duration::from_millis(20));
    let mut encoded = vec![0u8; 4000];
    let mut n = 0usize;
    loop {
        ticker.tick().await;
        let pcm: Vec<f32> = (n..n + FRAME)
            .map(|i| (i as f32 * 440.0 * std::f32::consts::TAU / 48000.0).sin() * 0.3)
            .collect();
        n = (n + FRAME) % 48000; // whole periods per second, so the phase is continuous
        let len = encoder.encode_float(&pcm, &mut encoded).map_err(|e| e.to_string())?;
        let sample = Sample {
            data: encoded[..len].to_vec().into(),
            duration: Duration::from_millis(20),
            ..Default::default()
        };
        if let Err(e) = track.write_sample(&sample).await {
            log::debug!("[netprobe] write_sample: {e}");
        }
    }
}

const VIDEO_FPS: u32 = 30;

/// Limit for the time from sharing the screen to the first picture. It covers
/// the voice negotiations still running, the video's own and a keyframe
/// request: several round trips, with signaling (TCP) retransmits on a lossy link.
const MAX_VIDEO_START_MS: u64 = 5_000;

/// Send a moving picture as H.264 in real time: 640x360, 30 frames a second,
/// about 1.5 Mbit/s, with keyframes only at the start and when a viewer asks.
async fn send_video(track: &TrackLocalStaticSample, media: &MediaManager, sent: &AtomicU64) -> Result<(), String> {
    const W: usize = 640;
    const H: usize = 360;
    const FPS: u32 = VIDEO_FPS;
    let config = openh264::encoder::EncoderConfig::new()
        .max_frame_rate(openh264::encoder::FrameRate::from_hz(FPS as f32))
        .bitrate(openh264::encoder::BitRate::from_bps(1_500_000))
        .rate_control_mode(openh264::encoder::RateControlMode::Bitrate);
    let mut encoder = openh264::encoder::Encoder::with_api_config(openh264::OpenH264API::from_source(), config)
        .map_err(|e| e.to_string())?;
    let frame_time = Duration::from_secs(1) / FPS;
    let mut ticker = tokio::time::interval(frame_time);
    let mut luma = vec![0u8; W * H];
    let chroma = vec![128u8; W * H / 4];
    for n in 0usize.. {
        ticker.tick().await;
        for (i, y) in luma.iter_mut().enumerate() {
            let (col, row) = (i % W, i / W);
            // Texture that scrolls, so every frame has something to encode.
            *y = ((col + n * 3) ^ (row + n)) as u8;
        }
        if media.take_keyframe_request() {
            encoder.force_intra_frame();
        }
        let yuv = openh264::formats::YUVSlices::new((&luma, &chroma, &chroma), (W, H), (W, W / 2, W / 2));
        let data = encoder.encode(&yuv).map_err(|e| e.to_string())?.to_vec();
        if data.is_empty() {
            continue; // skipped by the rate control
        }
        sent.fetch_add(1, Ordering::Relaxed);
        if let Err(e) = track.write_sample(&Sample { data: data.into(), duration: frame_time, ..Default::default() }).await {
            log::debug!("[netprobe] write_sample (video): {e}");
        }
    }
    Ok(())
}

/// Collect the RTCP round-trip time to `peer` once a second, forever.
async fn sample_rtt(mgr: &WebRTCManager, peer: &str, out: &std::sync::Mutex<Vec<f64>>) {
    let mut ticker = tokio::time::interval(Duration::from_secs(1));
    loop {
        ticker.tick().await;
        if let Some(rtt) = mgr.audio_send_stats(peer).await.and_then(|s| s.rtt_ms) {
            log::debug!("[netprobe] voice RTT to {peer}: {rtt:.1} ms");
            out.lock().unwrap().push(rtt);
        }
    }
}

/// The median, because RTCP round trips use the wall clock: a clock step during
/// one report gives a sample that is far off.
fn median(samples: &[f64]) -> Option<f64> {
    let mut sorted = samples.to_vec();
    sorted.sort_by(f64::total_cmp);
    sorted.get(sorted.len() / 2).copied()
}

/// Combine one direction (`rx` from the receiving side's report, the rest from
/// the sending side's) and list the limits it breaks.
fn judge_media(name: &str, sender: &Value, receiver: &Value, limits: &MediaLimits) -> (Value, Vec<String>) {
    let round = |v: f64| (v * 10.0).round() / 10.0;
    let sent = sender["packets_sent"].as_u64().unwrap_or(0);
    let rtt = sender["rtt_ms"].as_f64();
    let rx = &receiver["rx"];
    let num = |k: &str| rx[k].as_f64().unwrap_or(0.0);
    let silence_ms = rx["playout"]["silent"].as_f64().unwrap_or(0.0) * 20.0;
    let mut problems = Vec::new();
    if sent == 0 || rx.is_null() {
        problems.push(format!("{name}: no audio arrived ({sent} packets sent)"));
    } else {
        let coverage = num("expected") / sent as f64;
        if coverage < MIN_MEDIA_COVERAGE {
            problems.push(format!("{name}: receiver saw only {:.0}% of the stream", coverage * 100.0));
        }
        if num("lossPct") > limits.loss_pct {
            problems.push(format!("{name}: loss {:.1}% > {}%", num("lossPct"), limits.loss_pct));
        }
        if num("jitterMs") > limits.jitter_ms {
            problems.push(format!("{name}: jitter {:.1} ms > {} ms", num("jitterMs"), limits.jitter_ms));
        }
        if silence_ms > limits.silence_ms {
            problems.push(format!("{name}: {silence_ms:.0} ms of silence > {} ms", limits.silence_ms));
        }
        match rtt {
            Some(ms) if ms > limits.rtt_ms => problems.push(format!("{name}: RTT {ms:.0} ms > {} ms", limits.rtt_ms)),
            Some(_) => {}
            None => problems.push(format!("{name}: no RTCP round-trip time")),
        }
    }
    let summary = json!({
        "sent": sent,
        "received": rx["received"],
        "loss_pct": round(num("lossPct")),
        "jitter_ms": round(num("jitterMs")),
        "max_gap_ms": round(num("maxGapMs")),
        "rtcp_lost": sender["rtcp_lost"],
        "rtt_ms": rtt.map(round),
        "silence_ms": silence_ms,
        "playout": rx["playout"],
    });
    (summary, problems)
}

/// The video half: pictures the host decoded of the `sent` frames.
fn judge_video(sent: u64, host: &Value, max_freeze_ms: u64) -> (Value, Vec<String>) {
    let rx = &host["video"];
    let mut problems = Vec::new();
    if sent == 0 || rx.is_null() {
        problems.push(format!("video: no picture arrived ({sent} frames sent)"));
        return (json!({ "sent": sent }), problems);
    }
    let frames = rx["frames"].as_u64().unwrap_or(0);
    let freeze = rx["max_freeze_ms"].as_u64().unwrap_or(0);
    // Frames sent before the first picture count as start-up time, not as loss.
    let active_ms = rx["active_ms"].as_u64().unwrap_or(0);
    let start_ms = (sent * 1000 / u64::from(VIDEO_FPS)).saturating_sub(active_ms);
    let expected = active_ms * u64::from(VIDEO_FPS) / 1000;
    if (frames as f64) < expected as f64 * MIN_MEDIA_COVERAGE {
        problems.push(format!("video: only {frames} of {expected} frames shown since the first picture"));
    }
    if start_ms > MAX_VIDEO_START_MS {
        problems.push(format!("video: first picture after {start_ms} ms > {MAX_VIDEO_START_MS} ms"));
    }
    if freeze > max_freeze_ms {
        problems.push(format!("video: picture stood still for {freeze} ms > {max_freeze_ms} ms"));
    }
    (json!({ "sent": sent, "shown": frames, "start_ms": start_ms, "max_freeze_ms": freeze, "stats": rx["stats"] }), problems)
}

/// Joiner's voice stage: send and receive for `secs`, then collect both halves.
async fn run_voice(probe: &mut Probe, peer: &str, secs: u64, limits: &MediaLimits, result: &mut Value) -> bool {
    if let Err(e) = probe.start_voice(peer).await {
        result["error"] = json!(format!("start voice: {e}"));
        return false;
    }
    if limits.freeze_ms.is_some() {
        // Started while the voice renegotiations still run: the manager must
        // announce the video afterwards.
        if let Err(e) = probe.start_video().await {
            result["error"] = json!(format!("start video: {e}"));
            return false;
        }
    }
    let end = Instant::now() + Duration::from_secs(secs);
    while probe.next(end).await.is_some() {}
    probe.stop_media();
    if let Err(e) = probe.mgr.send(peer, json!({ "type": "probe_media_stop" }).to_string()).await {
        result["error"] = json!(format!("media stop: {e}"));
        return false;
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    let host = loop {
        match probe.next(deadline).await {
            Some(ProbeEvent::MediaReport(r)) => break r,
            Some(_) => {}
            None => {
                result["error"] = json!("no media report from the host");
                return false;
            }
        }
    };
    let own = probe.media_report(peer).await;
    let (up, mut problems) = judge_media("up", &own, &host, limits);
    let (down, more) = judge_media("down", &host, &own, limits);
    problems.extend(more);
    result["media"] = json!({ "up": up, "down": down });
    if let Some(max_freeze_ms) = limits.freeze_ms {
        let (video, more) = judge_video(probe.video_sent.load(Ordering::Relaxed), &host, max_freeze_ms);
        problems.extend(more);
        result["media"]["video"] = video;
    }
    if !problems.is_empty() {
        result["error"] = json!(problems.join("; "));
    }
    problems.is_empty()
}

/// Echo-stage bookkeeping for the joiner.
#[derive(Default)]
struct EchoStats {
    rtts: Vec<f64>,
    sent: HashMap<u64, Instant>,
    /// Reconnects during the echo stage (the stall watchdog in webrtc_manager).
    reconnects: u32,
}

impl EchoStats {
    /// Record one event; returns the sequence number of a pong.
    fn record(&mut self, ev: ProbeEvent, peer: &str) -> Option<u64> {
        match ev {
            ProbeEvent::Pong(n) => {
                if let Some(t) = self.sent.remove(&n) {
                    self.rtts.push(t.elapsed().as_secs_f64() * 1000.0);
                }
                Some(n)
            }
            ProbeEvent::Connected(p) if p == peer => {
                self.reconnects += 1;
                None
            }
            _ => None,
        }
    }
}

/// Joiner echo-stage settings.
struct EchoOpts {
    pings: u32,
    ping_timeout: Duration,
    ping_interval: Duration,
    /// Long-run mode (`--duration`).
    duration: Option<Duration>,
    reconnect_after: Duration,
    /// Voice stage after the echoes (`--media-secs`).
    media: Option<(u64, MediaLimits)>,
}

/// Pause before each reconnect attempt in long-run mode (the last value repeats).
const RECONNECT_BACKOFF: [Duration; 4] =
    [Duration::from_secs(1), Duration::from_secs(2), Duration::from_secs(4), Duration::from_secs(8)];

/// Long-run bookkeeping: echo gaps and downtime.
struct Outages {
    interval: Duration,
    last_pong: Instant,
    max_gap: Duration,
    downtime: Duration,
}

impl Outages {
    fn new(interval: Duration, now: Instant) -> Self {
        Outages { interval, last_pong: now, max_gap: Duration::ZERO, downtime: Duration::ZERO }
    }

    /// A gap counts as downtime when it is longer than two ping intervals
    /// plus a second of slack; the downtime is the gap minus one interval.
    fn slack(&self) -> Duration {
        self.interval * 2 + Duration::from_secs(1)
    }

    fn add_gap(&mut self, gap: Duration) {
        self.max_gap = self.max_gap.max(gap);
        if gap > self.slack() {
            self.downtime += gap.saturating_sub(self.interval);
        }
    }

    fn pong(&mut self, now: Instant) {
        self.add_gap(now.saturating_duration_since(self.last_pong));
        self.last_pong = now;
    }

    /// Close the books at the end of the run (an outage still open counts).
    fn finish(&mut self, end: Instant) {
        self.add_gap(end.saturating_duration_since(self.last_pong));
    }
}

/// One long-run reconnect attempt over the signaling path the join used: for
/// a direct dial (`redial`), re-dial the host's signal server if its route is
/// gone; over the rendezvous server the connection stays up. Then a fresh
/// offer (which replaces the old PC).
async fn reconnect_attempt(probe: &Probe, peer: &str, redial: Option<&Vec<lan::SignalEndpoint>>) -> Result<(), String> {
    if let Some(endpoints) = redial {
        if !probe.lan_peers.lock().await.contains_key(peer) {
            dial_lan(probe, peer, endpoints.clone(), Instant::now() + Duration::from_secs(5)).await?;
        }
    }
    probe.mgr.create_offer(peer, &probe.media, &probe.sink).await
}

/// Long-run echo stage. Returns true when echoes flow at the end of the run.
async fn run_long_echo(
    probe: &mut Probe,
    peer: &str,
    redial: Option<&Vec<lan::SignalEndpoint>>,
    opts: &EchoOpts,
    duration: Duration,
    result: &mut Value,
) -> bool {
    let interval = if opts.ping_interval.is_zero() { Duration::from_secs(1) } else { opts.ping_interval };
    let start = Instant::now();
    let end = start + duration;
    let mut outages = Outages::new(interval, start);
    let mut sent: HashMap<u64, Instant> = HashMap::new();
    let (mut seq, mut pongs, mut reconnects, mut attempts) = (0u64, 0u32, 0u32, 0u32);
    let mut rtts: Vec<f64> = Vec::new();
    let mut next_ping = start;
    // Set while a reconnect is due; the index picks the backoff pause.
    let mut reconnect_at: Option<Instant> = None;
    let mut backoff = 0usize;
    // Last sign of life (an echo, or a new connection): the heartbeat baseline.
    let mut last_alive = start;

    loop {
        let now = Instant::now();
        if now >= end {
            break;
        }
        if reconnect_at.is_none() && now.saturating_duration_since(last_alive) > opts.reconnect_after {
            log::info!("[netprobe] no echo for {:?} — reconnecting", opts.reconnect_after);
            reconnect_at = Some(now);
        }
        if let Some(at) = reconnect_at {
            if now >= at {
                attempts += 1;
                log::info!("[netprobe] reconnect attempt {attempts}");
                if let Err(e) = reconnect_attempt(probe, peer, redial).await {
                    log::warn!("[netprobe] reconnect attempt {attempts} failed: {e}");
                }
                let pause = RECONNECT_BACKOFF[backoff.min(RECONNECT_BACKOFF.len() - 1)];
                backoff += 1;
                // Give an offer time to connect before the next attempt.
                reconnect_at = Some(Instant::now() + pause.max(Duration::from_secs(5)));
            }
        }
        if now >= next_ping {
            let ping = json!({ "type": "probe_ping", "seq": seq });
            match probe.mgr.send(peer, ping.to_string()).await {
                Ok(true) => {
                    sent.insert(seq, Instant::now());
                    seq += 1;
                }
                Ok(false) => log::debug!("[netprobe] no open data channel for ping {seq}"),
                Err(e) => log::warn!("[netprobe] ping {seq} failed: {e}"),
            }
            next_ping = now + interval;
        }
        let mut wake = next_ping.min(end).min(last_alive + opts.reconnect_after);
        if let Some(at) = reconnect_at {
            wake = wake.min(at);
        }
        match probe.next(wake).await {
            Some(ProbeEvent::Pong(n)) => {
                if let Some(t) = sent.remove(&n) {
                    rtts.push(t.elapsed().as_secs_f64() * 1000.0);
                    pongs += 1;
                    last_alive = Instant::now();
                    outages.pong(last_alive);
                }
            }
            Some(ProbeEvent::Connected(p)) if p == peer => {
                reconnects += 1;
                reconnect_at = None;
                backoff = 0;
                last_alive = Instant::now();
                // Pings sent on the old connection are gone with it.
                sent.clear();
                next_ping = Instant::now();
            }
            Some(ProbeEvent::Disconnected(p) | ProbeEvent::RouteLost(p)) if p == peer => {
                log::info!("[netprobe] lost {peer} — reconnecting");
                if reconnect_at.is_none() {
                    reconnect_at = Some(Instant::now());
                }
            }
            _ => {}
        }
    }
    outages.finish(end);
    // Recovered: an echo arrived within the last few intervals of the run.
    let recovered = pongs > 0 && end.saturating_duration_since(outages.last_pong) <= outages.slack();
    result["duration_s"] = json!(duration.as_secs());
    result["pings"] = json!(seq);
    result["pongs"] = json!(pongs);
    result["reconnects"] = json!(reconnects);
    result["reconnect_attempts"] = json!(attempts);
    result["ice_restarts"] = json!(probe.ice_restarts);
    result["downtime_ms"] = json!(outages.downtime.as_millis() as u64);
    result["max_gap_ms"] = json!(outages.max_gap.as_millis() as u64);
    result["recovered"] = json!(recovered);
    if !rtts.is_empty() {
        let avg = rtts.iter().sum::<f64>() / rtts.len() as f64;
        let max = rtts.iter().cloned().fold(0.0, f64::max);
        result["rtt_ms_avg"] = json!((avg * 10.0).round() / 10.0);
        result["rtt_ms_max"] = json!((max * 10.0).round() / 10.0);
    }
    recovered
}

async fn run_joiner(
    mut probe: Probe,
    signal: JoinSignal,
    opts: EchoOpts,
    timeout: Duration,
    expect_type: Option<String>,
) -> i32 {
    let started = Instant::now();
    let deadline = started + timeout;
    let mut result = json!({ "ok": false });

    // A long run re-dials the host after a reconnect when the join used the direct dial.
    let dial_target = match &signal {
        JoinSignal::Dial { endpoints, .. } => Some(endpoints.clone()),
        _ => None,
    };
    // 1. Signaling (direct dial, rendezvous or manual codes), then the offer.
    let peer = match join_signal(&mut probe, signal, deadline, &mut result).await {
        Ok(peer) => peer,
        Err((stage, e)) => {
            result["stage"] = json!(stage);
            result["error"] = json!(e);
            println!("{result}");
            return 1;
        }
    };
    result["signal_ms"] = json!(started.elapsed().as_millis() as u64);

    // 2. ICE + DTLS + SCTP: wait for the data channel to open.
    loop {
        match probe.next(deadline).await {
            Some(ProbeEvent::Connected(p)) if p == peer => break,
            Some(ProbeEvent::Disconnected(p)) if p == peer => {
                result["stage"] = json!("ice");
                result["error"] = json!("peer connection failed");
                println!("{result}");
                return 1;
            }
            Some(ProbeEvent::PeerUnavailable(p)) if p == peer => {
                result["stage"] = json!("signal");
                result["error"] = json!("peer_unavailable: the host is not connected to the rendezvous server");
                println!("{result}");
                return 1;
            }
            Some(_) => {}
            None => {
                // A selected candidate pair means ICE succeeded and the
                // DTLS/SCTP layers above it never opened the data channel.
                match probe.mgr.selected_candidate_types(&peer).await {
                    Some((local, remote)) => {
                        result["stage"] = json!("sctp");
                        result["local_candidate"] = json!(local);
                        result["remote_candidate"] = json!(remote);
                    }
                    None => result["stage"] = json!("ice"),
                }
                result["error"] = json!("timed out waiting for data channel");
                println!("{result}");
                return 1;
            }
        }
    }
    result["connect_ms"] = json!(started.elapsed().as_millis() as u64);
    result["relay_retry"] = json!(probe.relay_retried);
    let connection_type = probe.mgr.connection_type(&peer).await.map(|t| t.as_str());
    result["connection_type"] = json!(connection_type);
    result["media_allowed"] = json!(probe.mgr.media_allowed(&peer).await);
    if let Some((local, remote)) = probe.mgr.selected_candidate_types(&peer).await {
        result["local_candidate"] = json!(local);
        result["remote_candidate"] = json!(remote);
    }

    // 3. Data-channel echo round trips.
    let redial = if result["signal"] == "lan" { dial_target } else { None };
    if let Some(duration) = opts.duration {
        let recovered = run_long_echo(&mut probe, &peer, redial.as_ref(), &opts, duration, &mut result).await;
        // The connection type can change across a reconnect; report the final one.
        let connection_type = probe.mgr.connection_type(&peer).await.map(|t| t.as_str());
        result["final_connection_type"] = json!(connection_type);
        let type_ok = expect_type.as_deref().map_or(true, |t| connection_type == Some(t));
        let ok = recovered && type_ok;
        result["ok"] = json!(ok);
        result["stage"] = json!(if !recovered { "recover" } else if !type_ok { "type" } else { "done" });
        println!("{result}");
        let _ = probe.mgr.destroy_all().await;
        return if ok { 0 } else { 1 };
    }
    let EchoOpts { pings, ping_timeout, ping_interval, media, .. } = opts;
    let mut echo = EchoStats::default();
    for seq in 0..pings as u64 {
        if seq > 0 && !ping_interval.is_zero() {
            // Keep routing events (late pongs, reconnects) while pausing.
            let pause_end = Instant::now() + ping_interval;
            while let Some(ev) = probe.next(pause_end).await {
                echo.record(ev, &peer);
            }
        }
        let ping = json!({ "type": "probe_ping", "seq": seq });
        echo.sent.insert(seq, Instant::now());
        if let Err(e) = probe.mgr.send(&peer, ping.to_string()).await {
            log::warn!("[netprobe] ping {seq} failed: {e}");
            continue;
        }
        let ping_deadline = Instant::now() + ping_timeout;
        while let Some(ev) = probe.next(ping_deadline).await {
            if echo.record(ev, &peer) == Some(seq) {
                break;
            }
        }
    }
    let EchoStats { rtts, reconnects, .. } = echo;
    result["pings"] = json!(pings);
    result["pongs"] = json!(rtts.len());
    result["reconnects"] = json!(reconnects);
    result["ice_restarts"] = json!(probe.ice_restarts);
    if !rtts.is_empty() {
        let avg = rtts.iter().sum::<f64>() / rtts.len() as f64;
        let max = rtts.iter().cloned().fold(0.0, f64::max);
        result["rtt_ms_avg"] = json!((avg * 10.0).round() / 10.0);
        result["rtt_ms_max"] = json!((max * 10.0).round() / 10.0);
    }
    let echoes_ok = rtts.len() == pings as usize;
    let type_ok = expect_type.as_deref().map_or(true, |t| connection_type == Some(t));
    // 4. Voice, once the connection itself is known to be good.
    let media_ok = match media {
        Some((secs, limits)) if echoes_ok && type_ok => run_voice(&mut probe, &peer, secs, &limits, &mut result).await,
        _ => true,
    };
    let ok = echoes_ok && type_ok && media_ok;
    result["ok"] = json!(ok);
    result["stage"] = json!(if !echoes_ok {
        "echo"
    } else if !type_ok {
        "type"
    } else if !media_ok {
        "media"
    } else {
        "done"
    });
    println!("{result}");
    let _ = probe.mgr.destroy_all().await;
    if ok { 0 } else { 1 }
}

/// How the joiner reaches the host for signaling.
enum JoinSignal {
    /// Direct dial to the host's signal server, optionally falling back to the
    /// rendezvous connection (JoinView's order).
    Dial { endpoints: Vec<lan::SignalEndpoint>, peer: String, rendezvous_fallback: bool, dial_timeout: Duration },
    /// Rendezvous only.
    Rendezvous { peer: String },
    /// Manual code exchange through files.
    Manual { offer_in: PathBuf, answer_out: PathBuf },
}

/// Set up signaling and start the WebRTC handshake. Returns the host's userId,
/// or the failed stage and error. Records `signal` (lan|rendezvous|manual),
/// `peer` and `endpoint` in `result`.
async fn join_signal(
    probe: &mut Probe,
    signal: JoinSignal,
    deadline: Instant,
    result: &mut Value,
) -> Result<String, (&'static str, String)> {
    let (peer, via_rendezvous) = match signal {
        JoinSignal::Manual { offer_in, answer_out } => {
            result["signal"] = json!("manual");
            let peer = joiner_manual_exchange(probe, &offer_in, &answer_out, deadline).await.map_err(|e| ("manual", e))?;
            result["peer"] = json!(peer);
            // accept_offer_code already applied the offer and answered it.
            return Ok(peer);
        }
        JoinSignal::Rendezvous { peer } => (peer, true),
        JoinSignal::Dial { endpoints, peer, rendezvous_fallback, dial_timeout } => {
            result["endpoint"] = json!(endpoints.iter().map(|e| format!("{}:{}", e.addr, e.port)).collect::<Vec<_>>().join(" "));
            let dial_deadline = if rendezvous_fallback { deadline.min(Instant::now() + dial_timeout) } else { deadline };
            match dial_lan(probe, &peer, endpoints, dial_deadline).await {
                Ok(()) => (peer, false),
                Err(e) if rendezvous_fallback => {
                    log::info!("[netprobe] direct dial failed ({e}); falling back to the rendezvous server");
                    result["dial_error"] = json!(e);
                    (peer, true)
                }
                Err(e) => return Err(("signal", e)),
            }
        }
    };
    result["peer"] = json!(peer);
    result["signal"] = json!(if via_rendezvous { "rendezvous" } else { "lan" });
    if via_rendezvous {
        wait_rendezvous_connected(probe, deadline).await.map_err(|e| ("signal", e))?;
    }
    probe.mgr.create_offer(&peer, &probe.media, &probe.sink).await.map_err(|e| ("offer", e))?;
    Ok(peer)
}

/// The same direct dial JoinView does via `lan_connect_peer`.
async fn dial_lan(probe: &Probe, peer: &str, endpoints: Vec<lan::SignalEndpoint>, deadline: Instant) -> Result<(), String> {
    let dial = lan::connect_to_lan_peer(
        peer.to_string(), endpoints, probe.id.clone(), probe.lan_peers.clone(), probe.sink.clone(),
    );
    tokio::time::timeout_at(deadline.into(), dial).await.unwrap_or(Err("timed out".into()))?;
    // connect_to_lan_peer registers the route from a spawned task.
    while !probe.lan_peers.lock().await.contains_key(peer) {
        if Instant::now() >= deadline {
            return Err("LAN route never registered".into());
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    Ok(())
}

/// Authenticate with the rendezvous server and open its WebSocket. The state
/// arrives later as a `signal_state` event.
async fn start_rendezvous(probe: &Probe, base_url: &str) -> Result<(), String> {
    // A fresh identity per run: the server pins each user ID to its first key,
    // and nothing else in the lab needs a stable one.
    let mut seed = [0u8; 32];
    seed[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    seed[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    let key = ed25519_dalek::SigningKey::from_bytes(&seed);
    let (token, _expires_at) = rendezvous::authenticate(base_url, &probe.id, &key, "netprobe").await?;
    rendezvous::connect(
        &rendezvous::ws_url(base_url),
        Some(&token),
        probe.rendezvous_tx.clone(),
        probe.sink.clone(),
        rendezvous::Role::Primary,
    )
}

/// Wait until the rendezvous WebSocket reports `connected`.
async fn wait_rendezvous_connected(probe: &mut Probe, deadline: Instant) -> Result<(), String> {
    loop {
        match probe.next(deadline).await {
            Some(ProbeEvent::RendezvousState(st)) if st == "connected" => return Ok(()),
            Some(ProbeEvent::RendezvousState(st)) if st == "error" || st == "disconnected" => {
                return Err(format!("rendezvous WebSocket {st}"));
            }
            Some(_) => {}
            None => return Err("timed out connecting to the rendezvous server".into()),
        }
    }
}

// ── Manual code exchange through files ──────────────────────────────────────
//
// The app wraps the SDP in a signed, compressed code (directConnectService.ts);
// the probe exchanges the same non-trickle SDP from the Rust layer as JSON
// files `{ "v": 1, "from": <userId>, "sdp": <sdp> }`.

/// Write `{ v, from, sdp }` atomically, so the reader never sees half a file.
fn write_code_file(path: &Path, from: &str, sdp: &str) -> Result<(), String> {
    let body = json!({ "v": 1, "from": from, "sdp": sdp }).to_string();
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, body).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("rename to {}: {e}", path.display()))
}

/// Parse a code file into `(from, sdp)`.
fn parse_code_file(text: &str) -> Result<(String, String), String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("bad code file: {e}"))?;
    if v.get("v").and_then(Value::as_u64) != Some(1) {
        return Err("unsupported code file version".into());
    }
    let field = |k: &str| {
        v.get(k).and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string)
            .ok_or_else(|| format!("code file has no {k}"))
    };
    Ok((field("from")?, field("sdp")?))
}

/// Poll for a code file until `deadline`, while still routing events.
async fn wait_code_file(probe: &mut Probe, path: &Path, deadline: Instant) -> Result<(String, String), String> {
    loop {
        if let Ok(text) = std::fs::read_to_string(path) {
            return parse_code_file(&text);
        }
        if Instant::now() >= deadline {
            return Err(format!("timed out waiting for {}", path.display()));
        }
        let tick = Instant::now() + Duration::from_millis(100);
        while probe.next(tick.min(deadline)).await.is_some() {}
    }
}

const MANUAL_SESSION: &str = "netprobe-manual";

async fn host_manual_exchange(probe: &mut Probe, offer_out: &Path, answer_in: &Path, deadline: Instant) -> Result<(), String> {
    let sdp = probe.mgr.create_offer_code(MANUAL_SESSION).await?;
    write_code_file(offer_out, &probe.id, &sdp)?;
    println!("{}", json!({ "event": "offer_written", "path": offer_out, "bytes": sdp.len() }));
    let (from, answer) = wait_code_file(probe, answer_in, deadline).await?;
    probe.mgr.apply_answer_code(MANUAL_SESSION, &from, answer, &probe.media, &probe.sink).await?;
    println!("{}", json!({ "event": "answer_applied", "peer": from }));
    Ok(())
}

async fn joiner_manual_exchange(probe: &mut Probe, offer_in: &Path, answer_out: &Path, deadline: Instant) -> Result<String, String> {
    let (from, offer) = wait_code_file(probe, offer_in, deadline).await?;
    let answer = probe.mgr.accept_offer_code(&from, offer, &probe.media, &probe.sink).await?;
    write_code_file(answer_out, &probe.id, &answer)?;
    Ok(from)
}

#[tokio::main]
async fn main() {
    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            if !e.is_empty() {
                eprintln!("error: {e}\n");
            }
            eprintln!("{USAGE}");
            std::process::exit(2);
        }
    };

    // Same crypto-provider pin as the app (see lib.rs / Known Pitfalls).
    let _ = rustls::crypto::ring::default_provider().install_default();

    VERBOSE.store(args.verbose, Ordering::Relaxed);
    DEBUG_DEPS.store(args.debug_deps, Ordering::Relaxed);
    TRACE_DEPS.store(args.trace_deps, Ordering::Relaxed);
    let _ = log::set_logger(&LOGGER);
    log::set_max_level(if args.trace_deps {
        log::LevelFilter::Trace
    } else if args.verbose {
        log::LevelFilter::Debug
    } else {
        log::LevelFilter::Info
    });

    let (tx, rx) = unbounded_channel::<(String, Value)>();
    let sink: SharedSink = Arc::new(tx);
    let mgr = Arc::new(WebRTCManager::new());
    mgr.set_local_user_id(args.id.clone());
    if !args.ice.is_empty() {
        mgr.set_ice_servers(ice_servers(&args));
    }
    mgr.set_relay_only(args.relay_only);
    mgr.set_relay_retry(!args.no_relay_retry);
    let lan_peers: Arc<LanPeers> = Arc::new(Default::default());

    if let Some(port) = args.listen_port {
        match lan::start_lan_server(sink.clone(), lan_peers.clone(), port).await {
            // `endpoints`: what the app would put in an invite.
            Ok(bound) => println!(
                "{}",
                json!({ "event": "listening", "id": args.id, "port": bound, "endpoints": lan::local_endpoints(bound) }),
            ),
            Err(e) => {
                eprintln!("error: {e}");
                std::process::exit(1);
            }
        }
    }

    let probe = Probe {
        id: args.id.clone(),
        mgr,
        media: Arc::new(MediaManager::new()),
        sink,
        lan_peers,
        rendezvous_tx: Arc::default(),
        events: rx,
        relay_retried: false,
        ice_restarts: 0,
        audio_rx: None,
        voice: None,
        voice_rtts: Arc::default(),
        video_rx: None,
        video: None,
        video_sent: Arc::default(),
    };

    if let Some(url) = &args.rendezvous {
        if let Err(e) = start_rendezvous(&probe, url).await {
            if args.peer.is_some() {
                println!("{}", json!({ "ok": false, "stage": "signal", "error": format!("rendezvous: {e}") }));
            } else {
                eprintln!("error: rendezvous: {e}");
            }
            std::process::exit(1);
        }
    }

    let joiner = match (args.offer_in, args.answer_out, args.connect, args.peer) {
        (Some(offer_in), Some(answer_out), _, _) => Some(JoinSignal::Manual { offer_in, answer_out }),
        (_, _, endpoints, Some(peer)) if !endpoints.is_empty() => Some(JoinSignal::Dial {
            endpoints,
            peer,
            rendezvous_fallback: args.rendezvous.is_some(),
            dial_timeout: Duration::from_secs(args.dial_timeout_secs),
        }),
        (_, _, _, Some(peer)) => Some(JoinSignal::Rendezvous { peer }),
        _ => None,
    };
    let code = match joiner {
        Some(signal) => {
            let timeout = Duration::from_secs(args.timeout_secs.unwrap_or(30));
            let opts = EchoOpts {
                pings: args.pings,
                ping_timeout: Duration::from_secs(args.ping_timeout_secs),
                ping_interval: Duration::from_millis(args.ping_interval_ms),
                duration: args.duration_secs.map(Duration::from_secs),
                reconnect_after: Duration::from_secs(args.reconnect_after_secs),
                media: args.media_secs.map(|s| (s, args.media_limits)),
            };
            run_joiner(probe, signal, opts, timeout, args.expect_type).await
        }
        None => {
            let manual = args.offer_out.zip(args.answer_in);
            run_host(probe, args.timeout_secs.map(Duration::from_secs), manual).await
        }
    };
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(id: &str) -> Args {
        Args {
            id: id.into(),
            listen_port: None,
            connect: Vec::new(),
            peer: None,
            rendezvous: None,
            dial_timeout_secs: 5,
            offer_out: None,
            answer_in: None,
            offer_in: None,
            answer_out: None,
            ice: Vec::new(),
            turn_user: String::new(),
            turn_pass: String::new(),
            pings: 10,
            ping_timeout_secs: 5,
            ping_interval_ms: 0,
            timeout_secs: None,
            duration_secs: None,
            reconnect_after_secs: 25,
            media_secs: None,
            media_limits: MediaLimits::default(),
            relay_only: false,
            expect_type: None,
            no_relay_retry: false,
            verbose: false,
            debug_deps: false,
            trace_deps: false,
        }
    }

    #[test]
    fn validate_accepts_each_role() {
        let mut host = args("host");
        host.listen_port = Some(7800);
        assert!(validate(&host).is_ok());

        let mut rdv_host = args("host");
        rdv_host.rendezvous = Some("http://r:7700".into());
        assert!(validate(&rdv_host).is_ok());

        let mut manual_host = args("host");
        manual_host.offer_out = Some("o".into());
        manual_host.answer_in = Some("a".into());
        assert!(validate(&manual_host).is_ok());

        let mut dial = args("joiner");
        dial.connect = vec![lan::SignalEndpoint { addr: "10.0.1.2".into(), port: 7800 }];
        dial.peer = Some("host".into());
        assert!(validate(&dial).is_ok());
        dial.rendezvous = Some("http://r:7700".into());
        assert!(validate(&dial).is_ok(), "dial with rendezvous fallback");

        let mut rdv_joiner = args("joiner");
        rdv_joiner.peer = Some("host".into());
        rdv_joiner.rendezvous = Some("http://r:7700".into());
        assert!(validate(&rdv_joiner).is_ok());

        let mut manual_joiner = args("joiner");
        manual_joiner.offer_in = Some("o".into());
        manual_joiner.answer_out = Some("a".into());
        assert!(validate(&manual_joiner).is_ok());
    }

    #[test]
    fn validate_rejects_bad_combinations() {
        assert!(validate(&args("x")).is_err(), "no role");

        let mut half = args("x");
        half.offer_out = Some("o".into());
        assert!(validate(&half).is_err(), "--offer-out without --answer-in");

        let mut half = args("x");
        half.answer_out = Some("a".into());
        assert!(validate(&half).is_err(), "--answer-out without --offer-in");

        let mut peer_only = args("x");
        peer_only.peer = Some("host".into());
        assert!(validate(&peer_only).is_err(), "--peer without a signal path");

        let mut connect_only = args("x");
        connect_only.connect = vec![lan::SignalEndpoint { addr: "h".into(), port: 1 }];
        assert!(validate(&connect_only).is_err(), "--connect without --peer");

        let mut both = args("x");
        both.offer_out = Some("o".into());
        both.answer_in = Some("a".into());
        both.offer_in = Some("o2".into());
        both.answer_out = Some("a2".into());
        assert!(validate(&both).is_err(), "manual host and joiner at once");

        let mut manual_with_peer = args("x");
        manual_with_peer.offer_in = Some("o".into());
        manual_with_peer.answer_out = Some("a".into());
        manual_with_peer.peer = Some("host".into());
        assert!(validate(&manual_with_peer).is_err());
    }

    #[test]
    fn code_file_round_trips() {
        let dir = std::env::temp_dir().join(format!("netprobe-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("offer.json");
        write_code_file(&path, "host", "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n").unwrap();
        assert!(!path.with_extension("tmp").exists(), "temp file renamed away");
        let (from, sdp) = parse_code_file(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(from, "host");
        assert!(sdp.starts_with("v=0\r\n"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn code_file_rejects_bad_input() {
        assert!(parse_code_file("not json").is_err());
        assert!(parse_code_file(r#"{"v":2,"from":"h","sdp":"x"}"#).is_err());
        assert!(parse_code_file(r#"{"v":1,"from":"","sdp":"x"}"#).is_err());
        assert!(parse_code_file(r#"{"v":1,"from":"h"}"#).is_err());
    }

    #[test]
    fn short_gaps_are_not_downtime() {
        let t0 = Instant::now();
        let mut o = Outages::new(Duration::from_secs(1), t0);
        o.pong(t0 + Duration::from_millis(1100));
        o.pong(t0 + Duration::from_millis(3000)); // 1.9 s gap, under the 3 s slack
        assert_eq!(o.downtime, Duration::ZERO);
        assert_eq!(o.max_gap, Duration::from_millis(1900));
    }

    #[test]
    fn a_long_gap_counts_minus_one_interval() {
        let t0 = Instant::now();
        let mut o = Outages::new(Duration::from_secs(1), t0);
        o.pong(t0 + Duration::from_secs(1));
        o.pong(t0 + Duration::from_secs(9)); // 8 s gap
        assert_eq!(o.downtime, Duration::from_secs(7));
        assert_eq!(o.max_gap, Duration::from_secs(8));
    }

    #[test]
    fn an_outage_still_open_at_the_end_counts() {
        let t0 = Instant::now();
        let mut o = Outages::new(Duration::from_secs(1), t0);
        o.pong(t0 + Duration::from_secs(1));
        o.finish(t0 + Duration::from_secs(21));
        assert_eq!(o.downtime, Duration::from_secs(19));
    }

    #[test]
    fn validate_rejects_voice_in_a_long_run() {
        let mut a = args("joiner");
        a.connect = vec![lan::SignalEndpoint { addr: "10.0.1.2".into(), port: 7800 }];
        a.peer = Some("host".into());
        a.media_secs = Some(20);
        assert!(validate(&a).is_ok());
        a.duration_secs = Some(60);
        assert!(validate(&a).unwrap_err().contains("--media-secs"));
    }

    fn sender(sent: u64, rtt: Option<f64>) -> Value {
        json!({ "rx": null, "packets_sent": sent, "rtcp_lost": 0, "rtt_ms": rtt })
    }

    fn receiver(expected: u64, loss: f64, jitter: f64) -> Value {
        json!({ "rx": { "received": expected, "expected": expected, "lossPct": loss, "jitterMs": jitter, "maxGapMs": 21.0 } })
    }

    #[test]
    fn media_within_the_limits_passes() {
        let limits = MediaLimits { loss_pct: 5.0, jitter_ms: 30.0, rtt_ms: 400.0, ..Default::default() };
        let (_, problems) = judge_media("up", &sender(1000, Some(300.0)), &receiver(990, 2.0, 8.0), &limits);
        assert!(problems.is_empty(), "{problems:?}");
    }

    #[test]
    fn each_broken_media_limit_is_reported() {
        let limits = MediaLimits { loss_pct: 5.0, jitter_ms: 30.0, rtt_ms: 400.0, ..Default::default() };
        let (_, problems) = judge_media("up", &sender(1000, Some(500.0)), &receiver(500, 6.0, 31.0), &limits);
        assert_eq!(problems.len(), 4, "{problems:?}");
        let (_, problems) = judge_media("down", &sender(1000, None), &receiver(1000, 0.0, 1.0), &limits);
        assert_eq!(problems, ["down: no RTCP round-trip time"]);
    }

    #[test]
    fn audible_silence_is_reported() {
        let limits = MediaLimits { silence_ms: 100.0, ..Default::default() };
        let mut rx = receiver(1000, 2.0, 8.0);
        rx["rx"]["playout"] = json!({ "silent": 5 });
        assert!(judge_media("up", &sender(1000, Some(1.0)), &rx, &limits).1.is_empty());
        rx["rx"]["playout"] = json!({ "silent": 6 });
        assert_eq!(judge_media("up", &sender(1000, Some(1.0)), &rx, &limits).1, ["up: 120 ms of silence > 100 ms"]);
    }

    #[test]
    fn video_needs_most_frames_and_no_long_freeze() {
        let host = |frames: u64, active_ms: u64, freeze: u64| {
            json!({ "video": { "frames": frames, "active_ms": active_ms, "max_freeze_ms": freeze } })
        };
        assert!(judge_video(900, &host(880, 29_500, 500), 800).1.is_empty());
        assert_eq!(judge_video(900, &host(500, 29_500, 900), 800).1.len(), 2);
        // 4 s to the first picture is start-up, 10 s is too long.
        assert!(judge_video(900, &host(770, 26_000, 500), 800).1.is_empty());
        assert_eq!(judge_video(900, &host(600, 20_000, 500), 800).1.len(), 1);
        assert_eq!(judge_video(900, &json!({ "video": null }), 800).1.len(), 1);
    }

    #[test]
    fn median_ignores_an_outlier() {
        assert_eq!(median(&[]), None);
        assert_eq!(median(&[300.0]), Some(300.0));
        assert_eq!(median(&[290.0, 1216.0, 300.0]), Some(300.0));
    }

    #[test]
    fn silence_fails_even_without_limits() {
        let limits = MediaLimits::default();
        assert_eq!(judge_media("up", &sender(1000, Some(1.0)), &json!({ "rx": null }), &limits).1.len(), 1);
        assert_eq!(judge_media("up", &sender(0, None), &receiver(10, 0.0, 0.0), &limits).1.len(), 1);
    }

    #[test]
    fn validate_rejects_a_long_run_over_a_manual_exchange() {
        let mut manual = args("joiner");
        manual.offer_in = Some("o".into());
        manual.answer_out = Some("a".into());
        assert!(validate(&manual).is_ok());
        manual.duration_secs = Some(60);
        assert!(validate(&manual).unwrap_err().contains("--duration"));
    }
}
