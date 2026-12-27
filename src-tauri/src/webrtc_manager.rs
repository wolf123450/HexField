//! WebRTCManager — owns one RTCPeerConnection per remote peer.
//!
//! Lifecycle:
//!   1. set_local_user_id()    — called once from webrtc_init command
//!   2. create_offer()         — caller side; emits webrtc_offer event
//!   3. handle_offer()         — callee side; emits webrtc_answer event
//!   4. handle_answer()        — caller receives answer
//!   5. add_ice_candidate()    — both sides; called as signal_ice arrives
//!   6. send()                 — send arbitrary UTF-8 over data channel
//!   7. close_peer() / destroy_all()
//!
//! ICE buffering
//! ─────────────
//! ICE trickling races are handled at the manager level with an `ice_queue`
//! HashMap.  Candidates for a peer are buffered there whenever:
//!   a) the peer entry doesn't exist yet (offer not yet processed), OR
//!   b) `remote_desc_ready` is false (set_remote_description still in flight).
//! After set_remote_description completes in both handle_offer and handle_answer,
//! the queue is drained and the candidates are applied to the actual PeerConnection.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use crate::event_sink::SharedSink;
use tokio::sync::Mutex;
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::MediaEngine;
use webrtc::api::setting_engine::SettingEngine;
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::data_channel::data_channel_state::RTCDataChannelState;
use webrtc::data_channel::RTCDataChannel;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::interceptor::registry::Registry;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::offer_answer_options::RTCOfferOptions;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::policy::bundle_policy::RTCBundlePolicy;
use webrtc::peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::signaling_state::RTCSignalingState;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtcp::payload_feedbacks::full_intra_request::FullIntraRequest;
use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use webrtc::rtp_transceiver::rtp_codec::{RTCRtpCodecCapability, RTPCodecType};
use webrtc::rtp_transceiver::rtp_receiver::RTCRtpReceiver;
use webrtc::rtp_transceiver::rtp_sender::RTCRtpSender;
use webrtc::rtp_transceiver::RTCRtpTransceiver;
use webrtc::stats::StatsReportType;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;
use webrtc::track::track_remote::TrackRemote;

use crate::media_manager::MediaManager;
use crate::rtp_stats::RtpReceiveStats;
use crate::video_receive::VideoReceiver;
use crate::voice_playout::VoicePlayout;

// ── Event payload types ─────────────────────────────────────────────────────

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct OfferEvent {
    to: String,
    sdp: String,
    /// The answerer should also restrict ICE to relay candidates.
    relay_only: bool,
}

#[derive(Clone, serde::Serialize)]
struct AnswerEvent {
    to: String,
    sdp: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct IceEvent {
    to: String,
    candidate: String,
    sdp_mid: Option<String>,
    sdp_mline_index: Option<u16>,
}

/// Payload of `webrtc_connected`, and of `webrtc_connection_type` when the path
/// of an open connection changes.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectedEvent {
    user_id: String,
    /// `lan` | `direct` | `relay`; absent if no candidate pair was selected yet.
    connection_type: Option<&'static str>,
}

// ── Connection type (relay policy) ───────────────────────────────────────────

/// How a peer connection reaches the other side. Relayed connections carry
/// only lightweight data — no voice, video or screen share
/// (see "Relay policy" in docs/network-compatibility-plan.md).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConnectionType {
    /// Both ends use host candidates (same network, or public addresses).
    Lan,
    /// Direct path through NAT (server-/peer-reflexive candidates).
    Direct,
    /// Traffic goes through a TURN relay.
    Relay,
}

impl ConnectionType {
    pub fn as_str(self) -> &'static str {
        match self {
            ConnectionType::Lan => "lan",
            ConnectionType::Direct => "direct",
            ConnectionType::Relay => "relay",
        }
    }

    /// Classify a selected ICE pair from its candidate types (`host`, `srflx`, `prflx`, `relay`).
    pub fn from_candidate_types(local: &str, remote: &str) -> Self {
        if local == "relay" || remote == "relay" {
            ConnectionType::Relay
        } else if local == "host" && remote == "host" {
            ConnectionType::Lan
        } else {
            ConnectionType::Direct
        }
    }
}

/// Connection type of a peer connection, from its selected candidate pair.
async fn connection_type_of(pc: &RTCPeerConnection) -> Option<ConnectionType> {
    let pair = pc
        .sctp()
        .transport()
        .ice_transport()
        .get_selected_candidate_pair()
        .await?;
    Some(ConnectionType::from_candidate_types(
        &pair.local.typ.to_string(),
        &pair.remote.typ.to_string(),
    ))
}

/// Relay-only connections: fewer ICE keepalives (default 2 s), since each one
/// costs relay bandwidth. The disconnect/failure timeouts must exceed the
/// keepalive interval or idle connections would flap.
const RELAY_ICE_KEEPALIVE: std::time::Duration = std::time::Duration::from_secs(10);
const RELAY_ICE_DISCONNECTED: std::time::Duration = std::time::Duration::from_secs(25);
const RELAY_ICE_FAILED: std::time::Duration = std::time::Duration::from_secs(45);

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DisconnectedEvent {
    user_id: String,
}

#[derive(Clone, serde::Serialize)]
struct DataEvent {
    from: String,
    payload: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TrackEvent {
    user_id: String,
    kind: String,
    track_id: String,
    stream_id: String,
}

// ── Video quality tiers ──────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum VideoQualityTier {
    Low,  // 720p
    High, // 1080p
}

impl Default for VideoQualityTier {
    fn default() -> Self {
        VideoQualityTier::Low
    }
}

// ── Manual code exchange (plan step 1b) ─────────────────────────────────────
//
// A PC created for a "Direct connect" offer is built and gathers ICE before
// the offerer knows the remote peer's real userId (the two sides discover
// each other's identity only when the codes are pasted). Rather than keying
// it into `peers` under a placeholder and renaming later — which would
// require every `wire_callbacks`/`wire_data_channel` closure to read the peer
// id from a shared cell instead of capturing it by value — the pending PC and
// its (still unwired) data channel are held here, keyed by a caller-chosen
// session id. `apply_answer_code` wires the callbacks with the now-known real
// userId and moves the entry into `peers`.

struct PendingOffer {
    pc: Arc<RTCPeerConnection>,
    /// Created but not yet wired to `wire_data_channel` (no peer id to label events with yet).
    dc: Arc<RTCDataChannel>,
}

// ── Per-peer state ──────────────────────────────────────────────────────────

/// Offer/answer bookkeeping of one connection. The lock around it is held for
/// each whole negotiation step (make an offer, answer one, apply an answer), so
/// the steps never interleave. Lock order: `peers` before this, never after.
///
/// Glare (both sides offer at the same time): the lower user ID yields. webrtc-rs
/// 0.17.5 has no working rollback (`have-local-offer` rejects it), so the
/// yielding side sends its offer *without* applying it as the local description,
/// and does that when the answer arrives. Until then its PC stays `Stable`, and
/// it can drop the offer, answer the other one and offer again.
#[derive(Default)]
struct Negotiation {
    /// Local tracks changed and no offer announced it yet. Any number of
    /// changes is covered by the next offer.
    owed: bool,
    /// Yielding side: the offer that was sent but not applied locally yet.
    held_offer: Option<RTCSessionDescription>,
    /// Other side: an offer that arrived while ours waits for its answer. It is
    /// either the losing side of glare, or was made after the answer that is
    /// still on its way (the frontend delivers signals concurrently). The
    /// version tells which, once the answer is applied.
    parked_offer: Option<String>,
    /// Version stamped on the last description sent (see `stamp_sdp_version`).
    local_version: u64,
    /// Version of the last remote description applied; older ones are stale.
    remote_version: u64,
}

impl Negotiation {
    /// Stamp an SDP about to be sent with the next version.
    fn stamp(&mut self, sdp: &str) -> String {
        self.local_version += 1;
        stamp_sdp_version(sdp, self.local_version)
    }

    /// True when a newer description from the remote was applied already.
    fn is_stale(&self, sdp: &str) -> bool {
        sdp_version(sdp).is_some_and(|v| v <= self.remote_version)
    }

    fn applied_remote(&mut self, sdp: &str) {
        self.remote_version = sdp_version(sdp).unwrap_or(self.remote_version);
    }
}

type DcSlot = Arc<Mutex<Option<Arc<RTCDataChannel>>>>;

/// Shared per-connection state that the PC and data-channel callbacks need.
/// Every field is an `Arc`, so clones refer to the same connection.
#[derive(Clone)]
struct ConnState {
    /// The negotiated data channel; None until `on_open` fires.
    dc: DcSlot,
    /// True while the remote description is applied; while false (offer in
    /// flight, or an ICE restart offer awaiting its answer), remote ICE
    /// candidates are queued instead of applied.
    remote_desc_ready: Arc<AtomicBool>,
    /// Once true, this connection emits no more `webrtc_disconnected`. Set
    /// before replacing the entry (so its teardown does not tear down the
    /// *new* connection that took its place) and by the first disconnect
    /// event, so one connection reports its end at most once.
    being_replaced: Arc<AtomicBool>,
    /// While `Some`, local ICE candidates are held here instead of emitted:
    /// an ICE restart gathers inside `create_offer`, before the restart
    /// offer has been sent, and the remote must get the offer first.
    ice_hold: Arc<std::sync::Mutex<Option<Vec<IceEvent>>>>,
    /// An ICE restart loop is running for this connection.
    restarting: Arc<AtomicBool>,
    /// This side yields when both sides offer at the same time.
    yields: bool,
    negotiation: Arc<Mutex<Negotiation>>,
    /// Connection type the frontend knows; `None` before `webrtc_connected`.
    reported_type: Arc<Mutex<Option<Option<ConnectionType>>>>,
    /// Local audio track attached to this peer (None if mic not active).
    audio_track: Arc<Mutex<Option<Arc<TrackLocalStaticSample>>>>,
    /// Local video track attached to this peer (None if screen share not active).
    video_track: Arc<Mutex<Option<Arc<TrackLocalStaticSample>>>>,
}

impl ConnState {
    fn new(yields: bool) -> Self {
        ConnState {
            dc: Arc::new(Mutex::new(None)),
            remote_desc_ready: Arc::new(AtomicBool::new(false)),
            being_replaced: Arc::new(AtomicBool::new(false)),
            ice_hold: Arc::new(std::sync::Mutex::new(None)),
            restarting: Arc::new(AtomicBool::new(false)),
            yields,
            negotiation: Arc::new(Mutex::new(Negotiation::default())),
            reported_type: Arc::new(Mutex::new(None)),
            audio_track: Arc::new(Mutex::new(None)),
            video_track: Arc::new(Mutex::new(None)),
        }
    }

    /// Claim the right to report this connection's end. True only for the
    /// first caller, and never after the connection was replaced.
    fn retire(&self) -> bool {
        !self.being_replaced.swap(true, Ordering::AcqRel)
    }
}

struct PeerEntry {
    pc: Arc<RTCPeerConnection>,
    /// Data channel slot, ICE gating, negotiation and local tracks (see `ConnState`).
    conn: ConnState,
    /// Which quality tier this peer is currently receiving.
    video_quality_tier: Arc<Mutex<VideoQualityTier>>,
}

impl PeerEntry {
    fn new(pc: Arc<RTCPeerConnection>, conn: &ConnState) -> Self {
        PeerEntry {
            pc,
            conn: conn.clone(),
            video_quality_tier: Arc::new(Mutex::new(VideoQualityTier::default())),
        }
    }
}

// ── Manager ─────────────────────────────────────────────────────────────────

pub struct WebRTCManager {
    local_user_id: Arc<std::sync::Mutex<String>>,
    peers: Arc<Mutex<HashMap<String, PeerEntry>>>,
    /// Manager-level ICE candidate queue.  Candidates are stored here when they
    /// arrive before the peer entry exists or before set_remote_description
    /// completes.  Drained immediately after set_remote_description succeeds.
    ice_queue: Arc<Mutex<HashMap<String, Vec<RTCIceCandidateInit>>>>,
    /// The local audio track being sent to all peers (if mic active).
    local_audio_track: Arc<Mutex<Option<Arc<TrackLocalStaticSample>>>>,
    /// The local video track (low quality tier) being sent to all peers (if screen share active).
    local_video_track_low: Arc<Mutex<Option<Arc<TrackLocalStaticSample>>>>,
    /// The local video track (high quality tier) for peers that request it.
    local_video_track_high: Arc<Mutex<Option<Arc<TrackLocalStaticSample>>>>,
    /// ICE servers used for every new PeerConnection.
    ice_servers: std::sync::Mutex<Vec<RTCIceServer>>,
    /// Restrict ICE to TURN relay candidates (diagnostics / netprobe).
    relay_only: AtomicBool,
    /// Tests: gather no host candidates, also in ICE restarts of existing
    /// connections, as if the direct path were gone.
    #[cfg(test)]
    no_host_candidates: Arc<AtomicBool>,
    /// Re-offer relay-only when a first attempt stalls (on by default; the
    /// probe can turn it off to observe the raw outcome).
    relay_retry: AtomicBool,
    /// Direct-connect offers awaiting a pasted answer code, keyed by a
    /// frontend-chosen session id (the remote userId isn't known yet).
    pending_offers: Arc<Mutex<HashMap<String, PendingOffer>>>,
}

/// How long the offerer waits for the data channel before re-offering with
/// relay-only ICE. A safety net for TURN servers that stop relaying for an
/// allocation after one failed send: coturn does this when it has no route to a
/// peer's private host candidate ("udp send: Network is unreachable"), which
/// kills the relay candidate for every pair. Relay-only ICE never sends to host
/// addresses, so the retry connects (NAT lab row `symA-symB-fwd-turn-noroute`;
/// plan step 3b).
const RELAY_RETRY_AFTER: std::time::Duration = std::time::Duration::from_secs(15);

/// How often an open data channel's `buffered_amount()` is polled for signs
/// that the SCTP association has stalled (plan step 6a).
///
/// webrtc-sctp 0.17.1 has a bug in `process_selective_ack`
/// (`association_internal.rs`): the function pops acknowledged chunks off
/// `inflight_queue` in a loop *before* it has fully validated the SACK, and
/// only advances `cumulative_tsn_ack_point` if the whole loop succeeds. Under
/// packet loss, a SACK can reference a TSN that a previous (also-failed) SACK
/// already popped, so the loop returns `Err(ErrInflightQueueTsnPop)` — logged
/// and swallowed by the caller (`handle_inbound` treats it as non-fatal) —
/// but `cumulative_tsn_ack_point` is never advanced. Every later SACK then
/// retries popping the *same* already-removed TSN and hits the same error, so
/// the ack point is permanently stuck: queued outbound data never drains and
/// the data channel is silently dead even though ICE and DTLS stay up. This
/// matches the escalating-T3-RTX-with-no-recovery signature reported against
/// pion/webrtc (pion/webrtc#1270) for the same SCTP lineage.
///
/// webrtc-rs 0.17.1 doesn't expose SCTP RTO/retransmit tuning through
/// `SettingEngine` (`RTO_INITIAL`/`RTO_MIN`/`RTO_MAX`/`MAX_INIT_RETRANS` are
/// `pub(crate)` constants in `webrtc-sctp`), so this can't be tuned from here
/// and isn't fixable without patching the dependency. The mitigation is a
/// full reconnect: once outstanding bytes stop draining for
/// `DATA_CHANNEL_STALL_TRIGGER_POLLS` consecutive polls, tear down the
/// PeerConnection and re-offer, exactly like `schedule_relay_retry` already
/// does for a data channel that never opens at all.
///
/// This must stay well above `RTO_MAX` (60 s, also hardcoded): a slow but
/// *working* link (e.g. a tight bandwidth cap plus real RTT) can legitimately
/// leave a few bytes queued for many seconds while SCTP paces sends or backs
/// off a retransmission, and a first version of this watchdog (8 s total)
/// mistook that for a stall and force-reconnected a passing
/// `cone-fwd-stun-slow` (250 ms delay, 512 kbit) lab run, turning a pass into
/// a fail. The permanent desync this targets never drains no matter how long
/// we wait, so there's no cost to waiting well past `RTO_MAX` before acting.
const DATA_CHANNEL_STALL_CHECK_INTERVAL: std::time::Duration = std::time::Duration::from_secs(10);

/// Consecutive non-draining polls (with `buffered_amount() > 0`) before a
/// data channel is treated as stalled. 8 polls (~80 s) clears `RTO_MAX`
/// (60 s) with margin, so it can't fire while a legitimate single
/// retransmission backoff is still in flight.
const DATA_CHANNEL_STALL_TRIGGER_POLLS: u32 = 8;

/// ICE restart (plan step 4). When an established connection's ICE goes
/// `disconnected` (no traffic for 5 s; 25 s on relay-only PCs), the side that
/// made the original offer re-offers on the same PC with new ICE
/// credentials, so a changed network path (Wi-Fi to hotspot, a NAT that
/// dropped its mapping, a lost TURN allocation) is found again without
/// replacing the PC: the DTLS session, SCTP association and data channel
/// stay. Only the original offerer restarts, so the two sides never send
/// restart offers at the same time.
///
/// Wait this long after `disconnected` first, because ICE often recovers on
/// its own from a short gap and a restart costs a full gather.
const ICE_RESTART_GRACE: std::time::Duration = std::time::Duration::from_secs(2);
/// Restart offers per `disconnected` episode, and the pause after each one.
/// An offer can be lost (signaling down, local network still down), so the
/// loop repeats until ICE is back or the PC fails (then the frontend's
/// reconnect replaces the PC).
const ICE_RESTART_BACKOFF: [std::time::Duration; 4] = [
    std::time::Duration::from_secs(4),
    std::time::Duration::from_secs(8),
    std::time::Duration::from_secs(16),
    std::time::Duration::from_secs(16),
];

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct IceRestartEvent {
    user_id: String,
    /// 1-based attempt number in this `disconnected` episode.
    attempt: usize,
}

/// Default ICE configuration: two of Google's public STUN servers, so one
/// being unreachable doesn't cost us server-reflexive candidates.
pub fn default_ice_servers() -> Vec<RTCIceServer> {
    vec![RTCIceServer {
        urls: vec![
            "stun:stun.l.google.com:19302".to_owned(),
            "stun:stun1.l.google.com:19302".to_owned(),
        ],
        ..Default::default()
    }]
}

/// TLS settings for `turns:` servers (TURN over TLS, for networks that only
/// allow TCP 443): certificates are checked against the OS trust store. Built
/// once. `None` (webrtc-rs then skips `turns:` servers) if the store can't load.
fn turn_tls_config() -> Option<Arc<rustls::ClientConfig>> {
    use rustls_platform_verifier::BuilderVerifierExt;
    static CONFIG: std::sync::OnceLock<Option<Arc<rustls::ClientConfig>>> = std::sync::OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            rustls::ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .and_then(|builder| builder.with_platform_verifier())
                .map(|builder| Arc::new(builder.with_no_client_auth()))
                .map_err(|e| log::error!("[webrtc] no TLS for turns: servers: {e}"))
                .ok()
        })
        .clone()
}

/// The DTLS certificate fingerprint of an SDP (the first `a=fingerprint:`
/// value; with BUNDLE every section carries the same one).
fn sdp_fingerprint(sdp: &str) -> Option<&str> {
    sdp.lines()
        .find_map(|line| line.trim_end().strip_prefix("a=fingerprint:"))
        .map(str::trim)
}

/// The version in an SDP's origin line (`o=- <id> <version> IN IP4 …`).
fn sdp_version(sdp: &str) -> Option<u64> {
    sdp.lines()
        .find_map(|line| line.strip_prefix("o="))?
        .split_whitespace()
        .nth(2)?
        .parse()
        .ok()
}

/// Replace the version in an SDP's origin line. webrtc-rs 0.17.5 fills it with
/// the clock's nanosecond part, so its values do not increase; ours do, which
/// lets the receiver recognise a description that arrives late.
fn stamp_sdp_version(sdp: &str, version: u64) -> String {
    let stamped = sdp.split_inclusive('\n').map(|line| {
        let Some(origin) = line.strip_prefix("o=") else { return line.to_string() };
        let mut fields: Vec<String> = origin.split_whitespace().map(str::to_string).collect();
        if fields.len() > 2 {
            fields[2] = version.to_string();
        }
        format!("o={}\r\n", fields.join(" "))
    });
    stamped.collect()
}

/// True when `offer_sdp` comes from a different PeerConnection than the one
/// that produced `current_remote_sdp`. Every new PC generates a new DTLS
/// certificate, while a renegotiation or ICE restart on the same PC keeps it,
/// so a changed fingerprint means the remote side started over: a webview
/// reload, an app restart, a stall-recovery or relay-only re-offer. Such an
/// offer can't be applied to the existing PC — its DTLS and SCTP state
/// belong to the remote's old PC — so it needs a fresh PC.
fn is_new_remote_session(current_remote_sdp: Option<&str>, offer_sdp: &str) -> bool {
    match (current_remote_sdp.and_then(sdp_fingerprint), sdp_fingerprint(offer_sdp)) {
        (Some(current), Some(offered)) => !current.eq_ignore_ascii_case(offered),
        _ => true,
    }
}

/// What RTCP says about the audio this side sends to a peer.
#[derive(Debug, Clone, Default)]
pub struct AudioSendStats {
    pub packets_sent: u64,
    /// Packets the peer reported missing.
    pub packets_lost: i64,
    /// Round-trip time from the peer's last receiver report, if one arrived.
    pub rtt_ms: Option<f64>,
}

/// Read an audio sender's RTCP until the sender stops. webrtc-rs processes incoming
/// RTCP (receiver reports: loss and round-trip time) only while someone reads it.
fn read_sender_rtcp(sender: Arc<RTCRtpSender>) {
    tokio::spawn(async move { while sender.read_rtcp().await.is_ok() {} });
}

/// The same for a video sender. Reading also makes webrtc-rs answer NACKs (it
/// sends the missing packets again). A viewer that lost the picture asks for a
/// keyframe (PLI or FIR).
fn read_video_sender_rtcp(sender: Arc<RTCRtpSender>, media_manager: Arc<MediaManager>) {
    tokio::spawn(async move {
        while let Ok((packets, _attr)) = sender.read_rtcp().await {
            let wants_keyframe = packets.iter().any(|p| {
                let p = p.as_any();
                p.is::<PictureLossIndication>() || p.is::<FullIntraRequest>()
            });
            if wants_keyframe {
                media_manager.request_keyframe_for_viewer();
            }
        }
    });
}

/// Read a receiver's RTCP until the receiver stops. The sender reports are what
/// lets our receiver reports carry the timestamps for the peer's round-trip time.
fn read_receiver_rtcp(receiver: Arc<RTCRtpReceiver>) {
    tokio::spawn(async move { while receiver.read_rtcp().await.is_ok() {} });
}

/// How often (in packets) a headless sink gets `media_audio_stats`: 0.5 s of audio.
const HEADLESS_STATS_EVERY: u64 = 25;

/// Video packets to queue while a frame is being decoded.
const VIDEO_QUEUE_PACKETS: usize = 2048;

/// How far behind the newest packet SRTP still accepts one. The default (64) is
/// a fifth of a second of video, so retransmitted packets would be thrown away
/// as replays on any longer round trip.
const SRTP_REPLAY_WINDOW: usize = 4096;

/// Headless stand-in for playback: play the track to nowhere, at the pace of a
/// sound card, and report how it arrives and what a listener would hear.
async fn measure_remote_audio(track: Arc<TrackRemote>, peer_id: String, app: SharedSink) {
    let playout = match VoicePlayout::new() {
        Ok(p) => Arc::new(std::sync::Mutex::new(p)),
        Err(e) => {
            log::error!("[webrtc] voice playout init failed: {e}");
            return;
        }
    };
    let playing = playout.clone();
    let player = tokio::spawn(async move {
        // 10 ms device buffers. Missed ticks are caught up, as a sound card would.
        let mut ticker = tokio::time::interval(std::time::Duration::from_millis(10));
        let mut out = [0f32; 480];
        loop {
            ticker.tick().await;
            playing.lock().unwrap().fill(&mut out);
        }
    });
    let mut stats = RtpReceiveStats::new(track.codec().capability.clock_rate);
    while let Ok((pkt, _attr)) = track.read_rtp().await {
        stats.record(pkt.header.sequence_number, pkt.header.timestamp, std::time::Instant::now());
        let heard = {
            let mut playout = playout.lock().unwrap();
            playout.push(pkt.header.sequence_number, pkt.payload);
            playout.stats()
        };
        if stats.received() % HEADLESS_STATS_EVERY == 0 {
            let _ = app.emit(
                "media_audio_stats",
                serde_json::json!({
                    "userId": peer_id,
                    "received": stats.received(),
                    "expected": stats.expected(),
                    "lossPct": stats.loss_pct(),
                    "jitterMs": stats.jitter_ms(),
                    "maxGapMs": stats.max_gap_ms(),
                    "playout": heard,
                }),
            );
        }
    }
    player.abort();
    log::debug!("[webrtc] audio track from {peer_id} ended");
}

/// Receive one remote video track: RTP → whole H.264 frames in order → JPEG →
/// `media_video_frame` events. Asks the sender for a keyframe when the picture
/// is lost.
async fn receive_video(
    track: Arc<TrackRemote>,
    peer_id: String,
    pc: std::sync::Weak<RTCPeerConnection>,
    app: SharedSink,
) {
    let mut decoder = match openh264::decoder::Decoder::new() {
        Ok(d) => d,
        Err(e) => {
            log::error!("[webrtc] H.264 decoder init failed: {e}");
            return;
        }
    };

    // Read in a task of its own: `read_rtp` must not be cancelled by the timer below.
    let (tx, mut rx) = tokio::sync::mpsc::channel(VIDEO_QUEUE_PACKETS);
    let ssrc = track.ssrc();
    let pid = peer_id.clone();
    tokio::spawn(async move {
        loop {
            match track.read_rtp().await {
                Ok((pkt, _attr)) => {
                    if tx.send((pkt, std::time::Instant::now())).await.is_err() {
                        break;
                    }
                }
                Err(e) => {
                    log::debug!("[webrtc] video track read ended for {pid}: {e}");
                    break;
                }
            }
        }
    });

    let mut receiver = VideoReceiver::default();
    let mut frame_number: u64 = 0;
    loop {
        let retry = std::time::Instant::now() + std::time::Duration::from_secs(1);
        let wake = receiver.deadline().map_or(retry, |d| d.min(retry));
        // Packets first: one that is already queued may fill the gap.
        tokio::select! {
            biased;
            packet = rx.recv() => {
                let Some((pkt, arrival)) = packet else { break };
                receiver.push(pkt.header.sequence_number, pkt.header.marker, pkt.payload, arrival);
            }
            _ = tokio::time::sleep_until(wake.into()) => {}
        }
        // A slow decoder must not make packets look late: only give up on a gap
        // when everything that arrived has been looked at.
        while let Ok((pkt, arrival)) = rx.try_recv() {
            receiver.push(pkt.header.sequence_number, pkt.header.marker, pkt.payload, arrival);
        }
        while let Some(frame) = receiver.pop(std::time::Instant::now()) {
            match MediaManager::decode_to_data_url(&mut decoder, &frame) {
                Ok(Some(data_url)) => {
                    frame_number += 1;
                    let mut event = serde_json::json!({
                        "userId": peer_id,
                        "frameNumber": frame_number,
                        "dataUrl": data_url,
                    });
                    if app.app_handle().is_none() {
                        event["stats"] = serde_json::json!(receiver.stats());
                    }
                    let _ = app.emit("media_video_frame", event);
                }
                Ok(None) => {} // the decoder needs more data
                Err(e) => {
                    log::debug!("[webrtc] H.264 decode failed for {peer_id}: {e}");
                    receiver.decode_failed();
                }
            }
        }
        if receiver.wants_keyframe(std::time::Instant::now()) {
            let Some(pc) = pc.upgrade() else { break };
            log::debug!("[webrtc] asking {peer_id} for a keyframe");
            let pli = PictureLossIndication { sender_ssrc: 0, media_ssrc: ssrc };
            if let Err(e) = pc.write_rtcp(&[Box::new(pli)]).await {
                log::debug!("[webrtc] keyframe request to {peer_id} failed: {e}");
            }
        }
    }
    log::debug!("[webrtc] video from {peer_id} ended: {:?}", receiver.stats());

    let _ = app.emit("media_video_frame_ended", serde_json::json!({ "userId": peer_id }));
}

impl WebRTCManager {
    pub fn new() -> Self {
        WebRTCManager {
            local_user_id: Arc::new(std::sync::Mutex::new(String::new())),
            peers: Arc::new(Mutex::new(HashMap::new())),
            ice_queue: Arc::new(Mutex::new(HashMap::new())),
            local_audio_track: Arc::new(Mutex::new(None)),
            local_video_track_low: Arc::new(Mutex::new(None)),
            local_video_track_high: Arc::new(Mutex::new(None)),
            ice_servers: std::sync::Mutex::new(default_ice_servers()),
            relay_only: AtomicBool::new(false),
            #[cfg(test)]
            no_host_candidates: Arc::new(AtomicBool::new(false)),
            relay_retry: AtomicBool::new(true),
            pending_offers: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Replace the ICE servers used for PeerConnections created from now on.
    pub fn set_ice_servers(&self, servers: Vec<RTCIceServer>) {
        *self.ice_servers.lock().unwrap() = servers;
    }

    /// Only use TURN relay candidates for PeerConnections created from now on.
    pub fn set_relay_only(&self, relay_only: bool) {
        self.relay_only.store(relay_only, Ordering::Relaxed);
    }

    /// Enable or disable the relay-only retry for offers made from now on.
    pub fn set_relay_retry(&self, enabled: bool) {
        self.relay_retry.store(enabled, Ordering::Relaxed);
    }

    /// True when a TURN server is configured, i.e. a relay path may exist.
    fn has_turn(&self) -> bool {
        self.ice_servers
            .lock()
            .unwrap()
            .iter()
            .any(|s| s.urls.iter().any(|u| u.starts_with("turn:") || u.starts_with("turns:")))
    }

    /// True when an offer made with this ICE policy should schedule the
    /// relay-only retry: it is not relay-only already, the retry is enabled,
    /// and a TURN server could provide relay candidates.
    fn wants_relay_retry(&self, relay_only: bool) -> bool {
        !relay_only && self.relay_retry.load(Ordering::Relaxed) && self.has_turn()
    }

    pub fn set_local_user_id(&self, id: String) {
        *self.local_user_id.lock().unwrap() = id;
    }

    // ── Internal: build a new RTCPeerConnection ─────────────────────────────

    async fn build_pc(&self, relay_only: bool) -> Result<Arc<RTCPeerConnection>, String> {
        let ice_servers = self.ice_servers.lock().unwrap().clone();
        let mut media_engine = MediaEngine::default();
        media_engine
            .register_default_codecs()
            .map_err(|e| e.to_string())?;

        let mut registry = Registry::new();
        registry = register_default_interceptors(registry, &mut media_engine)
            .map_err(|e| e.to_string())?;

        let relay_only = relay_only || self.relay_only.load(Ordering::Relaxed);
        let mut setting_engine = SettingEngine::default();
        setting_engine.set_turn_tls_config(turn_tls_config());
        #[cfg(test)]
        {
            let no_host = self.no_host_candidates.clone();
            setting_engine.set_ip_filter(Box::new(move |_ip| !no_host.load(Ordering::Acquire)));
        }
        // Each side names its media sections with its own prefix. By default both
        // count up from the same number, so after glare the yielding side's
        // section 1 (audio, say) would be taken for the other side's section 1
        // (video, say).
        let mid_prefix = uuid::Uuid::new_v4().simple().to_string()[..6].to_string();
        let next_mid = AtomicUsize::new(0);
        setting_engine.set_mid_generator(move |_| {
            format!("m{mid_prefix}-{}", next_mid.fetch_add(1, Ordering::Relaxed))
        });
        setting_engine.set_srtp_replay_protection_window(SRTP_REPLAY_WINDOW);
        if relay_only {
            setting_engine.set_ice_timeouts(
                Some(RELAY_ICE_DISCONNECTED),
                Some(RELAY_ICE_FAILED),
                Some(RELAY_ICE_KEEPALIVE),
            );
        }

        let api = APIBuilder::new()
            .with_media_engine(media_engine)
            .with_interceptor_registry(registry)
            .with_setting_engine(setting_engine)
            .build();

        let config = RTCConfiguration {
            ice_servers,
            bundle_policy: RTCBundlePolicy::MaxBundle,
            ice_transport_policy: if relay_only {
                RTCIceTransportPolicy::Relay
            } else {
                RTCIceTransportPolicy::default()
            },
            ..Default::default()
        };

        api.new_peer_connection(config)
            .await
            .map(Arc::new)
            .map_err(|e| e.to_string())
    }

    /// State for a new connection to `peer_id`. The lower user ID yields on glare.
    fn new_conn(&self, peer_id: &str) -> ConnState {
        ConnState::new(self.local_user_id.lock().unwrap().as_str() < peer_id)
    }

    // ── Internal: SDP renegotiation ─────────────────────────────────────────

    /// Announce changed local tracks to a peer: now when possible, otherwise as
    /// soon as the negotiation in progress ends.
    async fn renegotiate(entry: &PeerEntry, peer_id: &str, app: &SharedSink) -> Result<(), String> {
        let mut neg = entry.conn.negotiation.lock().await;
        neg.owed = true;
        Self::offer_if_owed(&entry.pc, peer_id, &entry.conn, &mut neg, app).await
    }

    /// Relay policy: take local media off a relayed connection. Tracks can get
    /// there because they were added before ICE chose a path, or because an ICE
    /// restart moved a direct connection to the relay. Call before every offer
    /// and answer, so that none announces them.
    async fn drop_relayed_media(
        pc: &RTCPeerConnection,
        peer_id: &str,
        conn: &ConnState,
        neg: &mut Negotiation,
    ) -> Result<(), String> {
        if connection_type_of(pc).await != Some(ConnectionType::Relay) {
            return Ok(());
        }
        for sender in pc.get_senders().await {
            if sender.track().await.is_some() {
                log::info!("[webrtc] {peer_id} is relayed: removing local media (relay policy)");
                pc.remove_track(&sender)
                    .await
                    .map_err(|e| format!("remove_track from {peer_id}: {e}"))?;
                neg.owed = true;
            }
        }
        *conn.audio_track.lock().await = None;
        *conn.video_track.lock().await = None;
        // Media that was never in a description needs no offer to take it back.
        if pc.get_transceivers().await.iter().all(|t| t.mid().is_none()) {
            neg.owed = false;
        }
        Ok(())
    }

    /// Send the owed offer, unless the PC can't make one yet. Called again after
    /// every completed offer/answer exchange and when the PC gets connected.
    async fn offer_if_owed(
        pc: &RTCPeerConnection,
        peer_id: &str,
        conn: &ConnState,
        neg: &mut Negotiation,
        app: &SharedSink,
    ) -> Result<(), String> {
        Self::drop_relayed_media(pc, peer_id, conn, neg).await?;
        if !neg.owed {
            return Ok(());
        }
        // Before the first connection the remote may not have applied our answer
        // yet, and would take this offer for one from a new session.
        let connecting = matches!(
            pc.connection_state(),
            RTCPeerConnectionState::New | RTCPeerConnectionState::Connecting
        );
        if connecting || neg.held_offer.is_some() || pc.signaling_state() != RTCSignalingState::Stable {
            log::debug!("[webrtc] renegotiation with {peer_id} waits for the current negotiation");
            return Ok(());
        }
        let sdp = Self::make_offer(pc, conn, neg, None)
            .await
            .map_err(|e| format!("renegotiate {peer_id}: {e}"))?;
        app.emit("webrtc_offer", OfferEvent { to: peer_id.to_string(), sdp, relay_only: false })
    }

    /// Create an offer on an established PC and return the SDP to send. The
    /// yielding side holds the offer back from its own PC (see `Negotiation`).
    async fn make_offer(
        pc: &RTCPeerConnection,
        conn: &ConnState,
        neg: &mut Negotiation,
        options: Option<RTCOfferOptions>,
    ) -> Result<String, String> {
        let offer = pc.create_offer(options).await.map_err(|e| e.to_string())?;
        let sdp = neg.stamp(&offer.sdp);
        if conn.yields {
            neg.held_offer = Some(offer);
        } else {
            pc.set_local_description(offer).await.map_err(|e| e.to_string())?;
        }
        neg.owed = false;
        Ok(sdp)
    }

    /// ICE connected, or chose another path (an ICE restart can move an open
    /// connection to the relay or back). Announces tracks added meanwhile, or
    /// drops them if the path is a relay, then tells the frontend about a changed
    /// type. Spawned: ICE callbacks must not wait for a negotiation step.
    fn spawn_path_update(
        pc: std::sync::Weak<RTCPeerConnection>,
        peer_id: String,
        conn: ConnState,
        app: SharedSink,
    ) {
        tokio::spawn(async move {
            let Some(pc) = pc.upgrade() else { return };
            {
                let mut neg = conn.negotiation.lock().await;
                if let Err(e) = Self::offer_if_owed(&pc, &peer_id, &conn, &mut neg, &app).await {
                    log::warn!("[webrtc] {e}");
                }
            }
            let mut reported = conn.reported_type.lock().await;
            // No path during a restart: wait for the next one.
            let Some(now) = connection_type_of(&pc).await else { return };
            let known = reported.is_some_and(|before| before != Some(now));
            if !known || conn.being_replaced.load(Ordering::Acquire) {
                return;
            }
            *reported = Some(Some(now));
            log::info!("[webrtc] connection to {peer_id} is now {}", now.as_str());
            let _ = app.emit(
                "webrtc_connection_type",
                ConnectedEvent { user_id: peer_id, connection_type: Some(now.as_str()) },
            );
        });
    }

    // ── Internal: wire ICE, state, and on_data_channel callbacks ───────────

    /// `offerer`: this side made the PC's first offer, so it owns ICE restarts.
    fn wire_callbacks(
        pc: Arc<RTCPeerConnection>,
        peer_id: String,
        conn: ConnState,
        offerer: bool,
        media_manager: Arc<MediaManager>,
        app: SharedSink,
        manager: std::sync::Weak<Self>,
    ) {
        // ICE candidate → relay through frontend to remote peer (held while
        // an ICE restart offer is being prepared, see `ConnState::ice_hold`)
        let app_ice = app.clone();
        let pid_ice = peer_id.clone();
        let hold_ice = conn.ice_hold.clone();
        pc.on_ice_candidate(Box::new(move |c| {
            let app2 = app_ice.clone();
            let pid2 = pid_ice.clone();
            let hold = hold_ice.clone();
            Box::pin(async move {
                let Some(candidate) = c else { return };
                let Ok(init) = candidate.to_json() else { return };
                let event = IceEvent {
                    to: pid2,
                    candidate: init.candidate,
                    sdp_mid: init.sdp_mid,
                    sdp_mline_index: init.sdp_mline_index,
                };
                let event = match hold.lock() {
                    Ok(mut held) => match held.as_mut() {
                        Some(queue) => {
                            queue.push(event);
                            return;
                        }
                        None => event,
                    },
                    Err(_) => event,
                };
                let _ = app2.emit("webrtc_ice", event);
            })
        }));

        // Connection state → ICE restart on `disconnected`, emit disconnect
        // once a terminal state is reached
        let app_state = app.clone();
        let pid_state = peer_id.clone();
        let conn_state = conn.clone();
        let pc_state = Arc::downgrade(&pc);
        pc.on_peer_connection_state_change(Box::new(move |s| {
            let app2 = app_state.clone();
            let pid2 = pid_state.clone();
            let conn2 = conn_state.clone();
            let pc2 = pc_state.clone();
            Box::pin(async move {
                log::debug!("[webrtc] peer state {s:?} for {pid2}");
                match s {
                    RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed => {
                        // Skip if superseded by a newer connection (otherwise the
                        // new peer entry gets destroyed) or already reported.
                        if conn2.retire() {
                            let _ = app2.emit("webrtc_disconnected", DisconnectedEvent { user_id: pid2 });
                        }
                    }
                    RTCPeerConnectionState::Disconnected if offerer => {
                        Self::spawn_ice_restart(pc2, pid2, conn2, app2);
                    }
                    RTCPeerConnectionState::Connected => {
                        Self::spawn_path_update(pc2, pid2, conn2, app2);
                    }
                    _ => {}
                }
            })
        }));

        // ICE can also change its path while the PC stays `Connected`.
        let app_path = app.clone();
        let pid_path = peer_id.clone();
        let conn_path = conn.clone();
        let pc_path = Arc::downgrade(&pc);
        pc.sctp().transport().ice_transport().on_selected_candidate_pair_change(Box::new(move |_pair| {
            Self::spawn_path_update(pc_path.clone(), pid_path.clone(), conn_path.clone(), app_path.clone());
            Box::pin(async {})
        }));

        // Callee side: remote peer opened a data channel for us
        let app_dc = app.clone();
        let pid_dc = peer_id.clone();
        let conn_dc = conn.clone();
        let pc_dc = Arc::downgrade(&pc);
        let media_dc = media_manager.clone();
        let manager_dc = manager.clone();
        pc.on_data_channel(Box::new(move |d| {
            let app2 = app_dc.clone();
            let pid2 = pid_dc.clone();
            let conn2 = conn_dc.clone();
            let pc2 = pc_dc.clone();
            let media2 = media_dc.clone();
            let manager2 = manager_dc.clone();
            Box::pin(async move {
                Self::wire_data_channel(d, pid2, conn2, pc2, app2, media2, manager2);
            })
        }));

        // Incoming remote media track → playback (audio) or frame events (video)
        let pc_track = Arc::downgrade(&pc);
        let app_track = app.clone();
        let pid_track = peer_id.clone();
        let media_mgr = media_manager.clone();
        pc.on_track(Box::new(
            move |track: Arc<TrackRemote>,
                  receiver: Arc<RTCRtpReceiver>,
                  transceiver: Arc<RTCRtpTransceiver>| {
                let app2 = app_track.clone();
                let pid2 = pid_track.clone();
                let media_mgr2 = media_mgr.clone();
                let kind = if track.kind() == RTPCodecType::Audio {
                    "audio"
                } else {
                    "video"
                };
                let track_id = track.id().to_string();
                let stream_id = track.stream_id().to_string();
                // The remote starts sending once it has answered, and that media can
                // overtake the answer. webrtc-rs then makes up a nameless video
                // track for each stream. Reading it takes packets away from the
                // real track, which follows when the answer is applied.
                if track_id.is_empty() {
                    log::debug!("[webrtc] ignoring media from {pid2} that is not described yet");
                    let pc2 = pc_track.clone();
                    return Box::pin(async move {
                        // It also came with a placeholder sender: keep that out of our offers.
                        let Some(pc) = pc2.upgrade() else { return };
                        if let Err(e) = pc.remove_track(&transceiver.sender().await).await {
                            log::warn!("[webrtc] removing a placeholder sender for {pid2}: {e}");
                        }
                    });
                }

                log::info!(
                    "[webrtc] on_track: peer={pid2} kind={kind} track_id={track_id} stream_id={stream_id}"
                );

                let _ = app2.emit(
                    "webrtc_track",
                    TrackEvent {
                        user_id: pid2.clone(),
                        kind: kind.to_string(),
                        track_id: track_id.clone(),
                        stream_id,
                    },
                );

                read_receiver_rtcp(receiver);
                if kind == "audio" {
                    // Audio playback needs the Tauri handle; headless sinks only measure it.
                    let Some(app3) = app2.app_handle() else {
                        tokio::spawn(measure_remote_audio(track, pid2, app2));
                        return Box::pin(async {});
                    };
                    let pid3 = pid2.clone();
                    let track2 = track.clone();
                    tokio::spawn(async move {
                        if let Err(e) = media_mgr2
                            .handle_remote_audio_track(pid3.clone(), track2, app3)
                            .await
                        {
                            log::error!("[webrtc] handle_remote_audio_track failed for {pid3}: {e}");
                        }
                    });
                } else {
                    tokio::spawn(receive_video(track, pid2, pc_track.clone(), app2));
                }

                Box::pin(async {})
            },
        ));
    }

    // ── Internal: wire on_open + on_message on a data channel ─────────────

    /// `pc` is weak: the PC owns this callback, so a strong ref would leak it.
    fn wire_data_channel(
        dc: Arc<RTCDataChannel>,
        peer_id: String,
        conn: ConnState,
        pc: std::sync::Weak<RTCPeerConnection>,
        app: SharedSink,
        media_manager: Arc<MediaManager>,
        manager: std::sync::Weak<Self>,
    ) {
        let slot = conn.dc.clone();

        // The channel closed (the remote closed it, or its SCTP association
        // ended) while it was the peer's current one. The PC can stay
        // `Connected` after that, so without this the dead channel stays in
        // the slot: `get_connected_peers` keeps listing the peer and nothing
        // reports the loss. A replaced connection clears its slot before it
        // closes, so this never fires for a channel that was swapped out.
        let dc_close = Arc::downgrade(&dc);
        let pid_close = peer_id.clone();
        let app_close = app.clone();
        let conn_close = conn.clone();
        let pc_close = pc.clone();
        let manager_close = manager.clone();
        dc.on_close(Box::new(move || {
            let dc2 = dc_close.clone();
            let pid2 = pid_close.clone();
            let app2 = app_close.clone();
            let conn2 = conn_close.clone();
            let pc2 = pc_close.clone();
            let manager2 = manager_close.clone();
            Box::pin(async move {
                {
                    let mut current = conn2.dc.lock().await;
                    let is_current = current
                        .as_ref()
                        .is_some_and(|cur| std::ptr::eq(Arc::as_ptr(cur), dc2.as_ptr()));
                    if !is_current {
                        return;
                    }
                    *current = None;
                }
                if !conn2.retire() {
                    return;
                }
                log::info!("[webrtc] data channel to {pid2} closed — disconnecting");
                if let Some(mgr) = manager2.upgrade() {
                    mgr.remove_entry_if_current(&pid2, &conn2.dc).await;
                }
                let _ = app2.emit("webrtc_disconnected", DisconnectedEvent { user_id: pid2 });
                if let Some(pc) = pc2.upgrade() {
                    tokio::spawn(async move {
                        let _ = pc.close().await;
                    });
                }
            })
        }));

        let slot_open = slot.clone();
        let dc_open = dc.clone();
        let pid_open = peer_id.clone();
        let app_open = app.clone();
        let slot_watchdog = slot.clone();
        let reported_open = conn.reported_type.clone();
        let dc_watchdog = dc.clone();
        let pid_watchdog = peer_id.clone();
        let app_watchdog = app.clone();
        // webrtc-rs runs the open handler and the message reader as separate
        // tasks, so the first messages can be read before the handler is done.
        let (ready_tx, ready_rx) = tokio::sync::watch::channel(false);
        let ready_tx = Arc::new(ready_tx);

        dc.on_open(Box::new(move || {
            let slot2 = slot_open.clone();
            let reported2 = reported_open.clone();
            let dc2 = dc_open.clone();
            let pid2 = pid_open.clone();
            let app2 = app_open.clone();
            let pc2 = pc.clone();
            let media2 = media_manager.clone();
            let manager2 = manager.clone();
            let slot_wd = slot_watchdog.clone();
            let dc_wd = dc_watchdog.clone();
            let pid_wd = pid_watchdog.clone();
            let app_wd = app_watchdog.clone();
            let ready = ready_tx.clone();
            Box::pin(async move {
                *slot2.lock().await = Some(dc2);
                // Held until the event is out, so a change is reported after it.
                let mut reported = reported2.lock().await;
                let connection_type = match pc2.upgrade() {
                    Some(pc) => connection_type_of(&pc).await,
                    None => None,
                };
                *reported = Some(connection_type);
                log::debug!("[webrtc] DC opened for {pid2} ({connection_type:?})");
                let _ = app2.emit(
                    "webrtc_connected",
                    ConnectedEvent { user_id: pid2, connection_type: connection_type.map(ConnectionType::as_str) },
                );
                drop(reported);
                ready.send_replace(true);
                Self::spawn_stall_watchdog(manager2, pid_wd, dc_wd, slot_wd, media2, app_wd);
            })
        }));

        let pid_msg = peer_id.clone();
        let app_msg = app.clone();
        dc.on_message(Box::new(move |msg: DataChannelMessage| {
            let pid2 = pid_msg.clone();
            let app2 = app_msg.clone();
            let mut ready = ready_rx.clone();
            Box::pin(async move {
                // Until then a reply would find no channel, and the frontend
                // does not know the peer is connected.
                let _ = ready.wait_for(|open| *open).await;
                if let Ok(text) = String::from_utf8(msg.data.to_vec()) {
                    let _ = app2.emit("webrtc_data", DataEvent { from: pid2, payload: text });
                }
            })
        }));
    }

    /// Poll an open data channel's `buffered_amount()` for a stalled SCTP
    /// association (see `DATA_CHANNEL_STALL_CHECK_INTERVAL`) and force a full
    /// reconnect if outstanding bytes stop draining. Stops on its own once the
    /// channel closes, is replaced by a newer connection, or the manager is
    /// dropped.
    fn spawn_stall_watchdog(
        manager: std::sync::Weak<Self>,
        peer_id: String,
        dc: Arc<RTCDataChannel>,
        dc_slot: Arc<Mutex<Option<Arc<RTCDataChannel>>>>,
        media_manager: Arc<MediaManager>,
        app: SharedSink,
    ) {
        tokio::spawn(async move {
            let mut last_buffered: Option<usize> = None;
            let mut stalled_polls: u32 = 0;

            loop {
                tokio::time::sleep(DATA_CHANNEL_STALL_CHECK_INTERVAL).await;

                let Some(mgr) = manager.upgrade() else { break };

                // Stop watching once this channel is no longer the peer's current one
                // (replaced by a reconnect, relay retry, or renegotiation).
                {
                    let current = dc_slot.lock().await;
                    match current.as_ref() {
                        Some(cur) if Arc::ptr_eq(cur, &dc) => {}
                        _ => break,
                    }
                }
                if dc.ready_state() != RTCDataChannelState::Open {
                    break;
                }

                let buffered = dc.buffered_amount().await;
                if buffered == 0 {
                    stalled_polls = 0;
                    last_buffered = Some(0);
                    continue;
                }
                let draining = matches!(last_buffered, Some(prev) if buffered < prev);
                last_buffered = Some(buffered);
                if draining {
                    stalled_polls = 0;
                    continue;
                }
                stalled_polls += 1;

                if stalled_polls >= DATA_CHANNEL_STALL_TRIGGER_POLLS {
                    let stuck_for = DATA_CHANNEL_STALL_CHECK_INTERVAL * stalled_polls;
                    log::warn!(
                        "[webrtc] {peer_id}: data channel stalled ({buffered} bytes not draining for {stuck_for:?}), forcing reconnect"
                    );
                    let _ = app.emit("webrtc_stall_recovery", serde_json::json!({ "userId": peer_id }));
                    if let Err(e) = Box::pin(mgr.start_offer(&peer_id, &media_manager, &app, false)).await {
                        log::warn!("[webrtc] stall-recovery re-offer for {peer_id} failed: {e}");
                    }
                    break;
                }
            }
        });
    }

    /// Mark `peer_id`'s current entry (if any) as replaced and close its PC, so that:
    ///   a) its teardown (PC `Closed`, data channel `on_close`) doesn't emit
    ///      `webrtc_disconnected` for the new connection taking its place
    ///   b) its data channel never opens and never fires a spurious
    ///      `webrtc_connected` (which would cause waitForPeer to resolve while
    ///      sendToPeer still uses the new PC whose DC slot is still None,
    ///      silently dropping the first message).
    async fn retire_existing_entry(&self, peer_id: &str) {
        let old = {
            let peers = self.peers.lock().await;
            peers.get(peer_id).map(|old| {
                old.conn.being_replaced.store(true, Ordering::Release);
                (old.pc.clone(), old.conn.dc.clone())
            })
        };
        if let Some((old_pc, old_dc_slot)) = old {
            tokio::spawn(async move {
                *old_dc_slot.lock().await = None;
                let _ = old_pc.close().await;
            });
        }
    }

    /// Remove `peer_id`'s entry if it is still the connection that owns `dc_slot`
    /// (a newer connection may have replaced it meanwhile).
    async fn remove_entry_if_current(&self, peer_id: &str, dc_slot: &DcSlot) {
        let mut peers = self.peers.lock().await;
        if peers.get(peer_id).is_some_and(|e| Arc::ptr_eq(&e.conn.dc, dc_slot)) {
            peers.remove(peer_id);
        }
    }

    // ── Internal: ICE restart (plan step 4) ────────────────────────────────

    /// Start the ICE restart loop for an established connection whose ICE
    /// went `disconnected` (see `ICE_RESTART_GRACE`). At most one loop runs per
    /// connection; it stops once ICE is back, the PC fails or closes, or the
    /// connection is replaced.
    fn spawn_ice_restart(
        pc: std::sync::Weak<RTCPeerConnection>,
        peer_id: String,
        conn: ConnState,
        app: SharedSink,
    ) {
        if conn.restarting.swap(true, Ordering::AcqRel) {
            return;
        }
        tokio::spawn(async move {
            tokio::time::sleep(ICE_RESTART_GRACE).await;
            for (i, pause) in ICE_RESTART_BACKOFF.iter().enumerate() {
                let Some(pc) = pc.upgrade() else { break };
                if !Self::wants_ice_restart(&pc, &conn).await {
                    break;
                }
                let attempt = i + 1;
                log::info!("[webrtc] ICE to {peer_id} disconnected — ICE restart, attempt {attempt}");
                let _ = app.emit("webrtc_ice_restart", IceRestartEvent { user_id: peer_id.clone(), attempt });
                if let Err(e) = Self::send_ice_restart_offer(&pc, &peer_id, &conn, &app).await {
                    log::warn!("[webrtc] ICE restart offer to {peer_id} failed: {e}");
                }
                drop(pc);
                tokio::time::sleep(*pause).await;
            }
            conn.restarting.store(false, Ordering::Release);
        });
    }

    /// True while an ICE restart can still help this connection: it was
    /// established (its data channel opened), is still current, and its PC
    /// is `disconnected` (not recovered, and not yet failed or closed).
    async fn wants_ice_restart(pc: &RTCPeerConnection, conn: &ConnState) -> bool {
        !conn.being_replaced.load(Ordering::Acquire)
            && pc.connection_state() == RTCPeerConnectionState::Disconnected
            && conn.dc.lock().await.is_some()
    }

    /// Re-offer on the same PC with new ICE credentials. Local candidates
    /// gathered meanwhile are held until the offer has been emitted, and
    /// remote candidates are queued until the answer is applied.
    async fn send_ice_restart_offer(
        pc: &RTCPeerConnection,
        peer_id: &str,
        conn: &ConnState,
        app: &SharedSink,
    ) -> Result<(), String> {
        let mut neg = conn.negotiation.lock().await;
        let sig_state = pc.signaling_state();
        if !matches!(sig_state, RTCSignalingState::Stable | RTCSignalingState::HaveLocalOffer) {
            return Err(format!("signaling state {sig_state:?}"));
        }
        if let Ok(mut hold) = conn.ice_hold.lock() {
            *hold = Some(Vec::new());
        }
        let result = async {
            Self::drop_relayed_media(pc, peer_id, conn, &mut neg).await?;
            let options = RTCOfferOptions { ice_restart: true, ..Default::default() };
            let sdp = Self::make_offer(pc, conn, &mut neg, Some(options)).await?;
            conn.remote_desc_ready.store(false, Ordering::Release);
            app.emit("webrtc_offer", OfferEvent { to: peer_id.to_string(), sdp, relay_only: false })
        }
        .await;
        let held = conn.ice_hold.lock().ok().and_then(|mut hold| hold.take()).unwrap_or_default();
        for event in held {
            let _ = app.emit("webrtc_ice", event);
        }
        result
    }

    // ── Public API ──────────────────────────────────────────────────────────

    // ── Internal: drain ICE queue into a peer connection ──────────────────────

    async fn drain_ice_queue(&self, peer_id: &str, pc: &Arc<RTCPeerConnection>) {
        let queued = self
            .ice_queue
            .lock()
            .await
            .remove(peer_id)
            .unwrap_or_default();
        for candidate in queued {
            if let Err(e) = pc.add_ice_candidate(candidate).await {
                log::warn!("[webrtc] ICE drain error for {peer_id}: {e}");
            }
        }
    }

    /// Caller side: create offer and emit `webrtc_offer` event.
    ///
    /// If TURN is configured and the data channel hasn't opened after
    /// `RELAY_RETRY_AFTER`, the offer is repeated once with relay-only ICE
    /// (emitting `webrtc_relay_retry`).
    pub async fn create_offer(
        self: &Arc<Self>,
        peer_id: &str,
        media_manager: &Arc<MediaManager>,
        app: &SharedSink,
    ) -> Result<(), String> {
        self.start_offer(peer_id, media_manager, app, false).await
    }

    async fn start_offer(
        self: &Arc<Self>,
        peer_id: &str,
        media_manager: &Arc<MediaManager>,
        app: &SharedSink,
        relay_only: bool,
    ) -> Result<(), String> {
        log::debug!("[webrtc] create_offer → {peer_id} (relay_only={relay_only})");
        let pc = self.build_pc(relay_only).await?;
        let conn = self.new_conn(peer_id);
        self.retire_existing_entry(peer_id).await;

        Self::wire_callbacks(pc.clone(), peer_id.to_string(), conn.clone(), true, media_manager.clone(), app.clone(), Arc::downgrade(self));

        // Caller creates the data channel; callee receives it via on_data_channel
        let dc = pc
            .create_data_channel("hexfield", None)
            .await
            .map_err(|e| e.to_string())?;
        Self::wire_data_channel(dc, peer_id.to_string(), conn.clone(), Arc::downgrade(&pc), app.clone(), media_manager.clone(), Arc::downgrade(self));

        let offer = pc.create_offer(None).await.map_err(|e| e.to_string())?;
        pc.set_local_description(offer.clone())
            .await
            .map_err(|e| e.to_string())?;

        if self.wants_relay_retry(relay_only) {
            self.schedule_relay_retry(peer_id, conn.dc.clone(), media_manager, app);
        }

        let sdp = conn.negotiation.lock().await.stamp(&offer.sdp);

        // remote_desc_ready stays false until handle_answer sets the remote description.
        self.peers.lock().await.insert(peer_id.to_string(), PeerEntry::new(pc, &conn));

        app.emit(
            "webrtc_offer",
            OfferEvent {
                to: peer_id.to_string(),
                sdp,
                relay_only,
            },
        )
        .map_err(|e| e.to_string())
    }

    /// After `RELAY_RETRY_AFTER`, re-offer with relay-only ICE if this attempt
    /// (identified by its data-channel slot) is still current and not open.
    fn schedule_relay_retry(
        self: &Arc<Self>,
        peer_id: &str,
        dc_slot: Arc<Mutex<Option<Arc<RTCDataChannel>>>>,
        media_manager: &Arc<MediaManager>,
        app: &SharedSink,
    ) {
        let weak = Arc::downgrade(self);
        let peer = peer_id.to_string();
        let media = media_manager.clone();
        let app = app.clone();
        tokio::spawn(async move {
            tokio::time::sleep(RELAY_RETRY_AFTER).await;
            let Some(mgr) = weak.upgrade() else { return };
            let still_waiting = {
                let peers = mgr.peers.lock().await;
                match peers.get(&peer) {
                    Some(entry) if Arc::ptr_eq(&entry.conn.dc, &dc_slot) => entry.conn.dc.lock().await.is_none(),
                    _ => false, // replaced or closed meanwhile
                }
            };
            if !still_waiting {
                return;
            }
            log::info!("[webrtc] {peer}: no data channel after {RELAY_RETRY_AFTER:?}, retrying relay-only");
            let _ = app.emit("webrtc_relay_retry", serde_json::json!({ "userId": peer }));
            if let Err(e) = Box::pin(mgr.start_offer(&peer, &media, &app, true)).await {
                log::warn!("[webrtc] relay-only retry for {peer} failed: {e}");
            }
        });
    }

    /// Callee side: consume an offer, emit `webrtc_answer` event.
    /// `relay_only` mirrors the offerer's ICE policy for a new connection.
    pub async fn handle_offer(
        self: &Arc<Self>,
        from: &str,
        sdp: String,
        relay_only: bool,
        media_manager: &Arc<MediaManager>,
        app: &SharedSink,
    ) -> Result<(), String> {
        log::debug!("[webrtc] handle_offer from {from}");

        // An offer from the remote's *current* PC (same DTLS fingerprint) is a
        // renegotiation — adding audio/video tracks, or an ICE restart after a
        // network change — and must be applied to the EXISTING PeerConnection to
        // keep the data channel. That holds while ICE is disconnected or even
        // failed: the restart is what brings it back. An offer with a new
        // fingerprint comes from a new remote PC and needs a new PC here.
        let existing = {
            let peers = self.peers.lock().await;
            peers.get(from).map(|entry| {
                (entry.pc.clone(), entry.conn.clone())
            })
        };

        if let Some((pc, conn)) = existing {
            let mut neg = conn.negotiation.lock().await;
            let state = pc.connection_state();
            let current_remote_sdp = pc.remote_description().await.map(|d| d.sdp);
            let new_session = is_new_remote_session(current_remote_sdp.as_deref(), &sdp);
            if new_session && state == RTCPeerConnectionState::Connected {
                log::info!("[webrtc] offer from {from} has a new DTLS fingerprint — new remote session, replacing the Connected PC");
            }
            if !new_session && state != RTCPeerConnectionState::Closed {
                log::debug!("[webrtc] renegotiation offer from {from} ({state:?}) — reusing existing PC");
                return self.apply_renegotiation_offer(&pc, &conn, &mut neg, from, sdp, app).await;
            }
            // New remote session, or our PC is closed — replace the old PC below.
            log::debug!("[webrtc] replacing PC ({state:?}, new session: {new_session}) for {from}");
        }

        // Initial offer (or replacing a dead PC) — create a new PeerConnection
        let pc = self.build_pc(relay_only).await?;
        let conn = self.new_conn(from);
        self.retire_existing_entry(from).await;

        Self::wire_callbacks(pc.clone(), from.to_string(), conn.clone(), false, media_manager.clone(), app.clone(), Arc::downgrade(self));

        // Taken before anyone else can see the entry: until the offer is applied
        // the PC looks `Stable`, and an offer of our own would break it.
        let mut neg = conn.negotiation.lock().await;

        // Insert the peer entry early so add_ice_candidate buffers rather than
        // errors with "no peer entry".  remote_desc_ready stays false until
        // set_remote_description completes, so candidates go to ice_queue.
        self.peers.lock().await.insert(from.to_string(), PeerEntry::new(pc.clone(), &conn));

        self.answer_offer(&pc, &conn, &mut neg, from, sdp, app).await
    }

    /// Apply a renegotiation offer (tracks, ICE restart) to the existing PC and
    /// answer it, or settle glare when our own offer is still unanswered.
    async fn apply_renegotiation_offer(
        &self,
        pc: &Arc<RTCPeerConnection>,
        conn: &ConnState,
        neg: &mut Negotiation,
        from: &str,
        sdp: String,
        app: &SharedSink,
    ) -> Result<(), String> {
        if neg.is_stale(&sdp) {
            log::info!("[webrtc] ignoring an outdated offer from {from}");
            return Ok(());
        }
        let sig_state = pc.signaling_state();
        if neg.held_offer.take().is_some() {
            log::info!("[webrtc] glare with {from}: we yield, and offer again after this one");
            neg.owed = true;
        } else if sig_state == RTCSignalingState::HaveLocalOffer {
            log::info!("[webrtc] offer from {from} while ours is unanswered: waiting for the answer");
            // Offers can arrive out of order: keep the newest.
            if neg.parked_offer.as_deref().is_none_or(|parked| sdp_version(&sdp) >= sdp_version(parked)) {
                neg.parked_offer = Some(sdp);
            }
            return Ok(());
        } else if sig_state != RTCSignalingState::Stable {
            return Err(format!("offer from {from} in signaling state {sig_state:?}"));
        }

        self.answer_offer(pc, conn, neg, from, sdp, app).await?;
        // The answer is out, so a failure here is not a failure of this offer.
        if let Err(e) = Self::offer_if_owed(pc, from, conn, neg, app).await {
            log::warn!("[webrtc] {e}");
        }
        Ok(())
    }

    /// Apply a remote offer to a `Stable` PC and emit the answer.
    async fn answer_offer(
        &self,
        pc: &Arc<RTCPeerConnection>,
        conn: &ConnState,
        neg: &mut Negotiation,
        from: &str,
        sdp: String,
        app: &SharedSink,
    ) -> Result<(), String> {
        Self::drop_relayed_media(pc, from, conn, neg).await?;

        // An ICE restart offer brings new remote credentials, and candidates
        // for them can race this call (the frontend invokes concurrently):
        // queue them until the new description is in place.
        let ready_before = conn.remote_desc_ready.swap(false, Ordering::AcqRel);
        let offer = RTCSessionDescription::offer(sdp.clone()).map_err(|e| e.to_string());
        let applied = match offer {
            Ok(offer) => pc.set_remote_description(offer).await.map_err(|e| e.to_string()),
            Err(e) => Err(e),
        };
        // A failed first offer leaves no remote description to add candidates to.
        if applied.is_ok() || ready_before {
            conn.remote_desc_ready.store(true, Ordering::Release);
            self.drain_ice_queue(from, pc).await;
        }
        applied?;
        neg.applied_remote(&sdp);

        let answer = pc.create_answer(None).await.map_err(|e| e.to_string())?;
        let sdp = neg.stamp(&answer.sdp);
        pc.set_local_description(answer).await.map_err(|e| e.to_string())?;

        app.emit("webrtc_answer", AnswerEvent { to: from.to_string(), sdp })
    }

    /// Caller side: receive answer from callee.
    ///
    /// When the answer comes from a *new* remote PC (DTLS fingerprint differs
    /// from the remote description already applied), the remote restarted and
    /// answered our renegotiation or ICE restart offer with a fresh PC. That
    /// answer cannot be applied to our PC — its DTLS and SCTP state belong to
    /// the remote's old PC — so start over with a fresh offer instead.
    pub async fn handle_answer(
        self: &Arc<Self>,
        from: &str,
        sdp: String,
        media_manager: &Arc<MediaManager>,
        app: &SharedSink,
    ) -> Result<(), String> {
        let (pc, conn) = {
            let peers = self.peers.lock().await;
            let entry = peers
                .get(from)
                .ok_or_else(|| format!("no peer entry for {from}"))?;
            (entry.pc.clone(), entry.conn.clone())
        };
        let mut neg = conn.negotiation.lock().await;
        let current_remote_sdp = pc.remote_description().await.map(|d| d.sdp);
        if current_remote_sdp.is_some() && is_new_remote_session(current_remote_sdp.as_deref(), &sdp) {
            log::info!("[webrtc] answer from {from} comes from a new remote PC — re-offering on a fresh PC");
            drop(neg); // start_offer locks `peers`
            return Box::pin(self.start_offer(from, media_manager, app, false)).await;
        }
        if neg.is_stale(&sdp) {
            log::info!("[webrtc] ignoring an outdated answer from {from}");
            return Ok(());
        }
        if let Some(offer) = neg.held_offer.take() {
            // Announce the tracks again if this fails; cleared once it worked.
            let owed = std::mem::replace(&mut neg.owed, true);
            pc.set_local_description(offer).await.map_err(|e| e.to_string())?;
            neg.owed = owed;
        }
        let answer = RTCSessionDescription::answer(sdp.clone()).map_err(|e| e.to_string())?;
        pc.set_remote_description(answer)
            .await
            .map_err(|e| e.to_string())?;
        neg.applied_remote(&sdp);

        // Remote description is set — flip the flag and drain any buffered candidates.
        conn.remote_desc_ready.store(true, Ordering::Release);
        self.drain_ice_queue(from, &pc).await;

        // The answer is applied, so a failure from here on is not its failure.
        let next = match neg.parked_offer.take() {
            // Dropped there as outdated if its sender yielded to our offer.
            Some(parked) => self.apply_renegotiation_offer(&pc, &conn, &mut neg, from, parked, app).await,
            None => Ok(()),
        };
        let next = match next {
            Ok(()) => Self::offer_if_owed(&pc, from, &conn, &mut neg, app).await,
            Err(e) => Err(e),
        };
        if let Err(e) = next {
            log::warn!("[webrtc] {e}");
        }
        Ok(())
    }

    // ── Manual code exchange (plan step 1b) ────────────────────────────────
    //
    // Non-trickle variants for serverless, out-of-band signaling: the caller
    // waits for ICE gathering to finish and pastes a single self-contained
    // code instead of the offerer/answerer/ICE events used elsewhere in this
    // file. See PendingOffer above for why the offer side is staged separately
    // from `peers` until the remote userId is known.

    /// Offerer side: build a PC, create an offer, and wait for ICE gathering to
    /// complete so the returned SDP carries every candidate (no trickle).
    /// `session_id` is a caller-chosen id (the remote userId isn't known yet);
    /// pass it to `apply_answer_code` once the pasted-back answer arrives, or
    /// to `cancel_offer_session` if the user gives up first.
    pub async fn create_offer_code(&self, session_id: &str) -> Result<String, String> {
        log::debug!("[webrtc] create_offer_code session={session_id}");
        let pc = self.build_pc(false).await?;
        let dc = pc
            .create_data_channel("hexfield", None)
            .await
            .map_err(|e| e.to_string())?;

        let offer = pc.create_offer(None).await.map_err(|e| e.to_string())?;
        let mut gather_complete = pc.gathering_complete_promise().await;
        pc.set_local_description(offer)
            .await
            .map_err(|e| e.to_string())?;
        let _ = gather_complete.recv().await;

        let final_desc = pc
            .local_description()
            .await
            .ok_or_else(|| "no local description after ICE gathering".to_string())?;

        self.pending_offers
            .lock()
            .await
            .insert(session_id.to_string(), PendingOffer { pc, dc });

        Ok(final_desc.sdp)
    }

    /// Answerer side: consume a pasted offer code and return a complete answer
    /// (ICE gathering finished, non-trickle). `from` is the offerer's real
    /// userId, decoded from the offer code by the frontend before this call.
    pub async fn accept_offer_code(
        self: &Arc<Self>,
        from: &str,
        sdp: String,
        media_manager: &Arc<MediaManager>,
        app: &SharedSink,
    ) -> Result<String, String> {
        log::debug!("[webrtc] accept_offer_code from {from}");
        let pc = self.build_pc(false).await?;
        let conn = self.new_conn(from);
        self.retire_existing_entry(from).await;

        Self::wire_callbacks(pc.clone(), from.to_string(), conn.clone(), false, media_manager.clone(), app.clone(), Arc::downgrade(self));

        self.peers.lock().await.insert(from.to_string(), PeerEntry::new(pc.clone(), &conn));

        let offer = RTCSessionDescription::offer(sdp).map_err(|e| e.to_string())?;
        pc.set_remote_description(offer)
            .await
            .map_err(|e| e.to_string())?;
        conn.remote_desc_ready.store(true, Ordering::Release);
        self.drain_ice_queue(from, &pc).await;

        let answer = pc.create_answer(None).await.map_err(|e| e.to_string())?;
        let mut gather_complete = pc.gathering_complete_promise().await;
        pc.set_local_description(answer)
            .await
            .map_err(|e| e.to_string())?;
        let _ = gather_complete.recv().await;

        let final_desc = pc
            .local_description()
            .await
            .ok_or_else(|| "no local description after ICE gathering".to_string())?;
        Ok(final_desc.sdp)
    }

    /// Offerer side: apply a pasted answer code to the PC created by
    /// `create_offer_code`, now that `remote_user_id` (decoded from the answer
    /// code) is known. Wires the callbacks and moves the entry into `peers`.
    pub async fn apply_answer_code(
        self: &Arc<Self>,
        session_id: &str,
        remote_user_id: &str,
        sdp: String,
        media_manager: &Arc<MediaManager>,
        app: &SharedSink,
    ) -> Result<(), String> {
        log::debug!("[webrtc] apply_answer_code session={session_id} from {remote_user_id}");
        let PendingOffer { pc, dc } = self
            .pending_offers
            .lock()
            .await
            .remove(session_id)
            .ok_or_else(|| "no pending offer for this session (expired or already used)".to_string())?;

        let conn = self.new_conn(remote_user_id);
        conn.remote_desc_ready.store(true, Ordering::Release);
        self.retire_existing_entry(remote_user_id).await;

        Self::wire_callbacks(pc.clone(), remote_user_id.to_string(), conn.clone(), true, media_manager.clone(), app.clone(), Arc::downgrade(self));
        Self::wire_data_channel(dc, remote_user_id.to_string(), conn.clone(), Arc::downgrade(&pc), app.clone(), media_manager.clone(), Arc::downgrade(self));

        let answer = RTCSessionDescription::answer(sdp).map_err(|e| e.to_string())?;
        pc.set_remote_description(answer)
            .await
            .map_err(|e| e.to_string())?;

        self.drain_ice_queue(remote_user_id, &pc).await;

        self.peers.lock().await.insert(remote_user_id.to_string(), PeerEntry::new(pc, &conn));
        Ok(())
    }

    /// Discard a pending offer session (user cancelled before a reply arrived,
    /// or the code expired). No-op if the session id is unknown.
    pub async fn cancel_offer_session(&self, session_id: &str) {
        if let Some(pending) = self.pending_offers.lock().await.remove(session_id) {
            let _ = pending.pc.close().await;
        }
    }

    /// Both sides: add a remote ICE candidate.
    /// If the peer entry doesn't exist yet, or set_remote_description hasn't
    /// completed, the candidate is buffered in ice_queue and applied once ready.
    pub async fn add_ice_candidate(
        &self,
        from: &str,
        candidate: RTCIceCandidateInit,
    ) -> Result<(), String> {
        // Snapshot the pc if the entry exists AND remote desc is ready.
        let maybe_pc = {
            let peers = self.peers.lock().await;
            peers
                .get(from)
                .filter(|e| e.conn.remote_desc_ready.load(Ordering::Acquire))
                .map(|e| e.pc.clone())
        };

        if let Some(pc) = maybe_pc {
            pc.add_ice_candidate(candidate)
                .await
                .map_err(|e| e.to_string())
        } else {
            // Buffer — either no peer entry yet, or remote desc still in flight.
            self.ice_queue
                .lock()
                .await
                .entry(from.to_string())
                .or_default()
                .push(candidate);
            Ok(())
        }
    }

    /// Send a UTF-8 string to a connected peer's data channel.
    /// Returns false if the peer has no open data channel yet.
    pub async fn send(&self, peer_id: &str, data: String) -> Result<bool, String> {
        let peers = self.peers.lock().await;
        let entry = match peers.get(peer_id) {
            Some(e) => e,
            None => return Ok(false),
        };
        let dc_guard = entry.conn.dc.lock().await;
        let dc = match dc_guard.as_ref() {
            Some(d) => d.clone(),
            None => return Ok(false),
        };
        drop(dc_guard);
        drop(peers);
        dc.send_text(data).await.map(|_| true).map_err(|e| e.to_string())
    }

    /// Close a single peer connection and remove it from the map.
    pub async fn close_peer(&self, peer_id: &str) -> Result<(), String> {
        let entry = self.peers.lock().await.remove(peer_id);
        self.ice_queue.lock().await.remove(peer_id);
        if let Some(e) = entry {
            e.pc.close().await.map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Close all peer connections.
    pub async fn destroy_all(&self) -> Result<(), String> {
        self.ice_queue.lock().await.clear();
        let mut peers = self.peers.lock().await;
        let mut errors: Vec<String> = vec![];
        for (_, entry) in peers.drain() {
            if let Err(e) = entry.pc.close().await {
                errors.push(e.to_string());
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }

    /// The ICE candidate pair the connection to `peer_id` settled on, as
    /// `(local_type, remote_type)` — e.g. `("srflx", "relay")`.
    pub async fn selected_candidate_types(&self, peer_id: &str) -> Option<(String, String)> {
        let pc = self.peers.lock().await.get(peer_id)?.pc.clone();
        let pair = pc
            .sctp()
            .transport()
            .ice_transport()
            .get_selected_candidate_pair()
            .await?;
        Some((pair.local.typ.to_string(), pair.remote.typ.to_string()))
    }

    /// How the connection to `peer_id` reaches the other side, once ICE has selected a pair.
    pub async fn connection_type(&self, peer_id: &str) -> Option<ConnectionType> {
        let pc = self.peers.lock().await.get(peer_id)?.pc.clone();
        connection_type_of(&pc).await
    }

    /// Relay policy: no voice, video or screen share over relayed connections.
    pub async fn media_allowed(&self, peer_id: &str) -> bool {
        self.connection_type(peer_id).await != Some(ConnectionType::Relay)
    }

    /// RTCP view of the audio sent to `peer_id`; `None` when none is being sent.
    pub async fn audio_send_stats(&self, peer_id: &str) -> Option<AudioSendStats> {
        let pc = self.peers.lock().await.get(peer_id)?.pc.clone();
        let mut out = None;
        for report in pc.get_stats().await.reports.into_values() {
            match report {
                StatsReportType::OutboundRTP(s) if s.kind == "audio" => {
                    out.get_or_insert_with(AudioSendStats::default).packets_sent = s.packets_sent;
                }
                StatsReportType::RemoteInboundRTP(s) if s.kind == "audio" => {
                    let stats = out.get_or_insert_with(AudioSendStats::default);
                    stats.packets_lost = s.packets_lost;
                    stats.rtt_ms = s.round_trip_time;
                }
                _ => {}
            }
        }
        out
    }

    /// Returns user IDs of peers whose data channel is open.
    pub async fn get_connected_peers(&self) -> Vec<String> {
        let peers = self.peers.lock().await;
        let mut out = vec![];
        for (id, entry) in peers.iter() {
            if entry.conn.dc.lock().await.is_some() {
                out.push(id.clone());
            }
        }
        out
    }

    /// Add a local audio track to every connected peer and trigger SDP renegotiation.
    /// Returns the shared TrackLocalStaticSample for the mic encoder to write into.
    pub async fn add_audio_track_to_all(
        &self,
        app: &SharedSink,
    ) -> Result<Arc<TrackLocalStaticSample>, String> {
        // Use a unique track ID each session so add_track() creates a fresh
        // transceiver instead of trying to reuse a stopped sender from a
        // previous voice session (which fails with "envelope" mismatch).
        let track = Arc::new(TrackLocalStaticSample::new(
            RTCRtpCodecCapability {
                mime_type: "audio/opus".to_owned(),
                clock_rate: 48000,
                channels: 1,
                ..Default::default()
            },
            format!("hexfield-audio-{}", uuid::Uuid::new_v4()),
            "hexfield-stream".to_owned(),
        ));

        let peers = self.peers.lock().await;
        for (peer_id, entry) in peers.iter() {
            if connection_type_of(&entry.pc).await == Some(ConnectionType::Relay) {
                log::info!("[webrtc] add_audio: skipping relayed peer {peer_id} (relay policy)");
                continue;
            }
            // Add the track to this peer connection
            let track_local: Arc<dyn TrackLocal + Send + Sync> = track.clone();
            let sender = entry
                .pc
                .add_track(track_local)
                .await
                .map_err(|e| format!("add_track to {peer_id}: {e}"))?;
            read_sender_rtcp(sender);

            // Store a clone in the entry
            *entry.conn.audio_track.lock().await = Some(track.clone());

            Self::renegotiate(entry, peer_id, app).await?;
        }

        // Store track at manager level for late-joining peers
        *self.local_audio_track.lock().await = Some(track.clone());

        Ok(track)
    }

    /// Remove audio tracks from all peers and trigger SDP renegotiation.
    pub async fn remove_audio_tracks_from_all(&self, app: &SharedSink) -> Result<(), String> {
        // Clear manager-level track first
        *self.local_audio_track.lock().await = None;

        let peers = self.peers.lock().await;
        for (peer_id, entry) in peers.iter() {
            // Clear the stored track
            *entry.conn.audio_track.lock().await = None;

            // Find and remove any audio senders
            let senders = entry.pc.get_senders().await;
            for sender in senders {
                if let Some(track) = sender.track().await {
                    if track.kind() == RTPCodecType::Audio {
                        entry
                            .pc
                            .remove_track(&sender)
                            .await
                            .map_err(|e| format!("remove_track from {peer_id}: {e}"))?;
                    }
                }
            }

            Self::renegotiate(entry, peer_id, app).await?;
        }

        Ok(())
    }

    /// Ensure existing media tracks are added to a specific peer's connection.
    /// Called when a new peer connects while the local user is already in a voice
    /// channel or sharing their screen, so they receive the existing audio/video,
    /// and when a relayed connection gets a direct path.
    pub async fn ensure_tracks_for_peer(
        &self,
        peer_id: &str,
        app: &SharedSink,
        media_manager: &Arc<MediaManager>,
    ) -> Result<(), String> {
        // Use the manager-level local tracks (set by add_audio/video_track_to_all)
        // rather than iterating other peers — the sender may be alone with no
        // other peers to copy from.
        let local_audio = self.local_audio_track.lock().await.clone();
        let local_video = self.local_video_track_low.lock().await.clone();

        let peers = self.peers.lock().await;
        let entry = match peers.get(peer_id) {
            Some(e) => e,
            None => return Ok(()),
        };
        if connection_type_of(&entry.pc).await == Some(ConnectionType::Relay) {
            log::info!("[webrtc] ensure_tracks: {peer_id} is relayed, no media (relay policy)");
            return Ok(());
        }

        let mut needs_reneg = false;

        // `add_transceiver_from_track`, not `add_track`: after the relay policy
        // took a track off this PC, `add_track` picks its stopped sender for the
        // same track and fails.

        // Add local audio track to the new peer if not already present
        if let Some(track) = local_audio {
            let this_audio = entry.conn.audio_track.lock().await;
            if this_audio.is_none() {
                drop(this_audio);
                let track_local: Arc<dyn TrackLocal + Send + Sync> = track.clone();
                let transceiver = entry.pc.add_transceiver_from_track(track_local, None).await
                    .map_err(|e| format!("add_track audio to {peer_id}: {e}"))?;
                read_sender_rtcp(transceiver.sender().await);
                *entry.conn.audio_track.lock().await = Some(track);
                needs_reneg = true;
            }
        }

        // Add local video track to the new peer if not already present
        if let Some(track) = local_video {
            let this_video = entry.conn.video_track.lock().await;
            if this_video.is_none() {
                drop(this_video);
                let track_local: Arc<dyn TrackLocal + Send + Sync> = track.clone();
                let transceiver = entry.pc.add_transceiver_from_track(track_local, None).await
                    .map_err(|e| format!("add_track video to {peer_id}: {e}"))?;
                read_video_sender_rtcp(transceiver.sender().await, media_manager.clone());
                *entry.conn.video_track.lock().await = Some(track);
                *entry.video_quality_tier.lock().await = VideoQualityTier::Low;
                needs_reneg = true;
                // Force an IDR keyframe so the new peer can decode immediately
                media_manager.request_keyframe();
            }
        }

        if needs_reneg {
            Self::renegotiate(entry, peer_id, app).await?;
        }

        Ok(())
    }

    /// Add a local H.264 video track to every connected peer and trigger SDP renegotiation.
    /// Returns the shared TrackLocalStaticSample for the capture pipeline to write into.
    pub async fn add_video_track_to_all(
        &self,
        app: &SharedSink,
        media_manager: &Arc<MediaManager>,
    ) -> Result<Arc<TrackLocalStaticSample>, String> {
        let track = Arc::new(TrackLocalStaticSample::new(
            RTCRtpCodecCapability {
                mime_type: "video/H264".to_owned(),
                clock_rate: 90000,
                ..Default::default()
            },
            format!("hexfield-video-{}", uuid::Uuid::new_v4()),
            "hexfield-screen".to_owned(),
        ));

        let peers = self.peers.lock().await;
        for (peer_id, entry) in peers.iter() {
            if connection_type_of(&entry.pc).await == Some(ConnectionType::Relay) {
                log::info!("[webrtc] add_video: skipping relayed peer {peer_id} (relay policy)");
                continue;
            }
            let track_local: Arc<dyn TrackLocal + Send + Sync> = track.clone();
            let sender = entry
                .pc
                .add_track(track_local)
                .await
                .map_err(|e| format!("add_video_track to {peer_id}: {e}"))?;
            read_video_sender_rtcp(sender, media_manager.clone());

            *entry.conn.video_track.lock().await = Some(track.clone());

            Self::renegotiate(entry, peer_id, app).await?;
        }

        // Store track at manager level for late-joining peers
        *self.local_video_track_low.lock().await = Some(track.clone());

        Ok(track)
    }

    /// Create both quality tiers of video tracks and add the low tier to all peers.
    /// Returns (track_low, track_high) for the capture pipeline.
    pub async fn add_video_tracks_dual(
        &self,
        app: &SharedSink,
        media_manager: &Arc<MediaManager>,
    ) -> Result<(Arc<TrackLocalStaticSample>, Arc<TrackLocalStaticSample>), String> {
        let make_track = || {
            Arc::new(TrackLocalStaticSample::new(
                RTCRtpCodecCapability {
                    mime_type: "video/H264".to_owned(),
                    clock_rate: 90000,
                    ..Default::default()
                },
                format!("hexfield-video-{}", uuid::Uuid::new_v4()),
                "hexfield-screen".to_owned(),
            ))
        };

        let track_low = make_track();
        let track_high = make_track();

        // Add low track to all peers by default
        let peers = self.peers.lock().await;
        for (peer_id, entry) in peers.iter() {
            if connection_type_of(&entry.pc).await == Some(ConnectionType::Relay) {
                log::info!("[webrtc] add_video_dual: skipping relayed peer {peer_id} (relay policy)");
                continue;
            }
            let track_local: Arc<dyn TrackLocal + Send + Sync> = track_low.clone();
            let sender = entry.pc.add_track(track_local).await
                .map_err(|e| format!("add_video_track_low to {peer_id}: {e}"))?;
            read_video_sender_rtcp(sender, media_manager.clone());
            *entry.conn.video_track.lock().await = Some(track_low.clone());
            *entry.video_quality_tier.lock().await = VideoQualityTier::Low;

            Self::renegotiate(entry, peer_id, app).await?;
        }

        *self.local_video_track_low.lock().await = Some(track_low.clone());
        *self.local_video_track_high.lock().await = Some(track_high.clone());

        Ok((track_low, track_high))
    }

    /// Switch a specific peer to a different quality tier.
    /// Replaces the video sender's track without full SDP renegotiation.
    pub async fn set_peer_video_quality(
        &self,
        peer_id: &str,
        tier: VideoQualityTier,
        app: &SharedSink,
        media_manager: &Arc<MediaManager>,
    ) -> Result<(), String> {
        let peers = self.peers.lock().await;
        let entry = peers.get(peer_id)
            .ok_or_else(|| format!("peer not found: {peer_id}"))?;
        if connection_type_of(&entry.pc).await == Some(ConnectionType::Relay) {
            log::info!("[webrtc] video quality: {peer_id} is relayed, no media (relay policy)");
            return Ok(());
        }

        let current = *entry.video_quality_tier.lock().await;
        if current == tier {
            return Ok(());
        }

        let new_track = match tier {
            VideoQualityTier::Low => {
                self.local_video_track_low.lock().await.clone()
            }
            VideoQualityTier::High => {
                self.local_video_track_high.lock().await.clone()
            }
        };

        let new_track = new_track.ok_or("requested video track tier not available")?;

        // Find the video sender and replace its track
        let senders = entry.pc.get_senders().await;
        let mut replaced = false;
        for sender in senders {
            if let Some(track) = sender.track().await {
                if track.kind() == RTPCodecType::Video {
                    sender.replace_track(Some(new_track.clone())).await
                        .map_err(|e| format!("replace_track for {peer_id}: {e}"))?;
                    replaced = true;
                    break;
                }
            }
        }

        if !replaced {
            let track_local: Arc<dyn TrackLocal + Send + Sync> = new_track.clone();
            let transceiver = entry.pc.add_transceiver_from_track(track_local, None).await
                .map_err(|e| format!("add_video_track to {peer_id}: {e}"))?;
            read_video_sender_rtcp(transceiver.sender().await, media_manager.clone());
        }
        *entry.conn.video_track.lock().await = Some(new_track);
        if !replaced {
            Self::renegotiate(entry, peer_id, app).await?;
        }

        // The two tiers are separate encodes: the viewer needs a keyframe of the new one.
        media_manager.request_keyframe();
        *entry.video_quality_tier.lock().await = tier;

        log::info!("[webrtc] peer {peer_id} switched to {tier:?} quality tier");
        Ok(())
    }

    /// Remove video tracks from all peers and trigger SDP renegotiation.
    pub async fn remove_video_tracks_from_all(&self, app: &SharedSink) -> Result<(), String> {
        // Clear manager-level tracks first
        *self.local_video_track_low.lock().await = None;
        *self.local_video_track_high.lock().await = None;

        let peers = self.peers.lock().await;
        for (peer_id, entry) in peers.iter() {
            *entry.conn.video_track.lock().await = None;

            let senders = entry.pc.get_senders().await;
            for sender in senders {
                if let Some(track) = sender.track().await {
                    if track.kind() == RTPCodecType::Video {
                        entry
                            .pc
                            .remove_track(&sender)
                            .await
                            .map_err(|e| format!("remove_video_track from {peer_id}: {e}"))?;
                    }
                }
            }

            Self::renegotiate(entry, peer_id, app).await?;
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{ConnectionType, WebRTCManager};
    use webrtc::ice_transport::ice_server::RTCIceServer;

    fn turn_server() -> RTCIceServer {
        RTCIceServer {
            urls: vec!["turn:198.51.100.1:3478?transport=udp".to_owned()],
            username: "u".to_owned(),
            credential: "p".to_owned(),
        }
    }

    #[test]
    fn relay_retry_needs_turn_and_is_skipped_for_relay_only_offers() {
        let mgr = WebRTCManager::new();
        // Default ICE servers are STUN only: no relay path, no retry.
        assert!(!mgr.wants_relay_retry(false));

        mgr.set_ice_servers(vec![turn_server()]);
        assert!(mgr.wants_relay_retry(false));
        assert!(!mgr.wants_relay_retry(true), "a relay-only offer is already the retry");

        // TURN over TLS alone also gives a relay path.
        let urls = vec!["turns:198.51.100.1:443?transport=tcp".to_owned()];
        mgr.set_ice_servers(vec![RTCIceServer { urls, ..turn_server() }]);
        assert!(mgr.wants_relay_retry(false));
    }

    #[test]
    fn relay_retry_can_be_disabled() {
        let mgr = WebRTCManager::new();
        mgr.set_ice_servers(vec![turn_server()]);
        mgr.set_relay_retry(false);
        assert!(!mgr.wants_relay_retry(false));
        mgr.set_relay_retry(true);
        assert!(mgr.wants_relay_retry(false));
    }
    use super::*;
    use serde_json::Value;
    use std::time::Duration;
    use tokio::sync::mpsc::UnboundedSender;

    #[test]
    fn classifies_selected_pairs() {
        assert_eq!(ConnectionType::from_candidate_types("host", "host"), ConnectionType::Lan);
        assert_eq!(ConnectionType::from_candidate_types("srflx", "srflx"), ConnectionType::Direct);
        assert_eq!(ConnectionType::from_candidate_types("host", "prflx"), ConnectionType::Direct);
        assert_eq!(ConnectionType::from_candidate_types("relay", "srflx"), ConnectionType::Relay);
        assert_eq!(ConnectionType::from_candidate_types("host", "relay"), ConnectionType::Relay);
    }

    /// A manager with no ICE servers configured — gathering completes almost
    /// immediately (host candidates only, no STUN round trip to wait on),
    /// which keeps these tests fast and independent of real network access.
    fn test_manager() -> Arc<WebRTCManager> {
        // DTLS needs the process-level crypto provider, as lib.rs installs it.
        let _ = rustls::crypto::ring::default_provider().install_default();
        let mgr = Arc::new(WebRTCManager::new());
        mgr.set_ice_servers(vec![]);
        mgr
    }

    fn test_sink() -> SharedSink {
        let (tx, _rx): (UnboundedSender<(String, Value)>, _) = tokio::sync::mpsc::unbounded_channel();
        Arc::new(tx)
    }

    async fn with_timeout<F, T>(fut: F) -> T
    where
        F: std::future::Future<Output = T>,
    {
        tokio::time::timeout(Duration::from_secs(10), fut)
            .await
            .expect("operation timed out")
    }

    #[tokio::test]
    async fn create_offer_code_gathers_ice_and_returns_full_sdp() {
        let mgr = test_manager();
        let sdp = with_timeout(mgr.create_offer_code("session-1")).await.unwrap();
        assert!(sdp.contains("m=application"), "sdp missing data channel media line: {sdp}");
        assert!(sdp.contains("a=ice-ufrag"), "non-trickle sdp missing ICE credentials: {sdp}");
        // The session is now staged, awaiting a pasted-back answer.
        assert_eq!(mgr.pending_offers.lock().await.len(), 1);
    }

    #[tokio::test]
    async fn accept_offer_code_returns_full_answer_sdp() {
        let offerer = test_manager();
        let offer_sdp = with_timeout(offerer.create_offer_code("session-a")).await.unwrap();

        let answerer = test_manager();
        let media = Arc::new(MediaManager::new());
        let sink = test_sink();
        let answer_sdp = with_timeout(answerer.accept_offer_code("alice", offer_sdp, &media, &sink))
            .await
            .unwrap();
        assert!(answer_sdp.contains("m=application"), "answer missing data channel media line: {answer_sdp}");
        assert!(answer_sdp.contains("a=ice-ufrag"), "non-trickle answer missing ICE credentials: {answer_sdp}");
        assert!(answerer.peers.lock().await.contains_key("alice"));
    }

    #[tokio::test]
    async fn apply_answer_code_finalizes_the_pending_session_under_the_real_user_id() {
        let offerer = test_manager();
        let offer_sdp = with_timeout(offerer.create_offer_code("session-b")).await.unwrap();

        let answerer = test_manager();
        let media = Arc::new(MediaManager::new());
        let sink = test_sink();
        let answer_sdp = with_timeout(answerer.accept_offer_code("alice", offer_sdp, &media, &sink))
            .await
            .unwrap();

        with_timeout(offerer.apply_answer_code("session-b", "bob", answer_sdp, &media, &sink))
            .await
            .unwrap();

        assert!(offerer.peers.lock().await.contains_key("bob"));
        assert!(offerer.pending_offers.lock().await.is_empty());
    }

    #[tokio::test]
    async fn apply_answer_code_rejects_unknown_session() {
        let mgr = test_manager();
        let media = Arc::new(MediaManager::new());
        let sink = test_sink();
        let err = mgr
            .apply_answer_code("no-such-session", "bob", "v=0".to_string(), &media, &sink)
            .await
            .unwrap_err();
        assert!(err.contains("no pending offer"), "unexpected error: {err}");
    }

    #[tokio::test]
    async fn accept_offer_code_rejects_malformed_sdp() {
        let mgr = test_manager();
        let media = Arc::new(MediaManager::new());
        let sink = test_sink();
        let err = mgr
            .accept_offer_code("alice", "not an sdp".to_string(), &media, &sink)
            .await
            .unwrap_err();
        assert!(!err.is_empty());
    }

    #[tokio::test]
    async fn cancel_offer_session_discards_the_pending_pc() {
        let mgr = test_manager();
        with_timeout(mgr.create_offer_code("session-c")).await.unwrap();
        assert_eq!(mgr.pending_offers.lock().await.len(), 1);

        mgr.cancel_offer_session("session-c").await;
        assert!(mgr.pending_offers.lock().await.is_empty());

        // Cancelling twice, or a session that never existed, is a harmless no-op.
        mgr.cancel_offer_session("session-c").await;
        mgr.cancel_offer_session("never-existed").await;
    }

    #[test]
    fn sdp_fingerprint_reads_the_first_fingerprint_line() {
        let sdp = "v=0
a=fingerprint:sha-256 AB:CD 
m=application 9
a=fingerprint:sha-256 EF
";
        assert_eq!(sdp_fingerprint(sdp), Some("sha-256 AB:CD"));
        assert_eq!(sdp_fingerprint("v=0
m=application 9
"), None);
    }

    /// A reloaded or restarted remote sends an offer from a brand-new PC while
    /// our PC for it may still be Connected; that offer must not be treated as
    /// a renegotiation of the old session (the reload-reconnect bug).
    #[tokio::test]
    async fn offer_from_a_new_peer_connection_is_a_new_session() {
        let mgr = test_manager();

        let first = with_timeout(mgr.build_pc(false)).await.unwrap();
        with_timeout(first.create_data_channel("hexfield", None)).await.unwrap();
        let original = with_timeout(first.create_offer(None)).await.unwrap();
        with_timeout(first.set_local_description(original.clone())).await.unwrap();

        // An ICE restart on the same PC changes the ICE credentials but keeps
        // the DTLS certificate: still the same session.
        let restart = RTCOfferOptions { ice_restart: true, ..Default::default() };
        let renegotiation = with_timeout(first.create_offer(Some(restart))).await.unwrap();
        assert_ne!(original.sdp, renegotiation.sdp);
        assert!(!is_new_remote_session(Some(&original.sdp), &renegotiation.sdp));

        let second = with_timeout(mgr.build_pc(false)).await.unwrap();
        with_timeout(second.create_data_channel("hexfield", None)).await.unwrap();
        let fresh = with_timeout(second.create_offer(None)).await.unwrap();
        assert!(is_new_remote_session(Some(&original.sdp), &fresh.sdp));

        // No remote description yet: nothing to renegotiate.
        assert!(is_new_remote_session(None, &original.sdp));

        let _ = first.close().await;
        let _ = second.close().await;
    }

    // ── Two managers wired together in-process (trickle signaling) ─────────

    type Events = tokio::sync::mpsc::UnboundedReceiver<(String, Value)>;

    /// Test control over the signaling between the two managers.
    #[derive(Default)]
    struct Signaling {
        /// While locked, nothing is delivered (signals still in flight).
        gate: Mutex<()>,
        /// `(sender, event name)`: deliver the next such event only after the
        /// offer that follows it, as concurrent frontend calls can.
        overtaken: std::sync::Mutex<Option<(&'static str, &'static str)>>,
        offers: AtomicUsize,
        /// Drop server-reflexive candidates. The relay has an address of its
        /// own, so TURN permissions then block every path around it.
        no_reflexive: AtomicBool,
    }

    /// Route one side's signaling events into the other manager, as
    /// networkStore does over the signal transport, and forward every other
    /// event to the returned receiver for the test to inspect.
    fn pump(
        mut rx: Events,
        from: &'static str,
        target: Arc<WebRTCManager>,
        target_sink: SharedSink,
        media: Arc<MediaManager>,
        signaling: Arc<Signaling>,
    ) -> Events {
        let (tx, rest) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            let mut delayed = std::collections::VecDeque::new();
            loop {
                let next = match delayed.pop_front() {
                    Some(event) => Some(event),
                    None => rx.recv().await,
                };
                let Some((name, p)) = next else { break };
                let overtaken = signaling
                    .overtaken
                    .lock()
                    .unwrap()
                    .take_if(|(sender, event)| *sender == from && *event == name)
                    .is_some();
                if overtaken {
                    let offer = loop {
                        let event = rx.recv().await.expect("an offer after the overtaken signal");
                        if event.0 == "webrtc_offer" {
                            break event;
                        }
                        delayed.push_back(event);
                    };
                    delayed.push_front((name, p));
                    delayed.push_front(offer);
                    continue;
                }
                if name == "webrtc_offer" {
                    signaling.offers.fetch_add(1, Ordering::AcqRel);
                }
                if name.starts_with("webrtc_offer") || name.starts_with("webrtc_answer") {
                    drop(signaling.gate.lock().await);
                }
                let s = |k: &str| p.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
                let r = match name.as_str() {
                    "webrtc_offer" => target.handle_offer(from, s("sdp"), false, &media, &target_sink).await,
                    "webrtc_answer" => target.handle_answer(from, s("sdp"), &media, &target_sink).await,
                    "webrtc_ice"
                        if signaling.no_reflexive.load(Ordering::Acquire) && s("candidate").contains("typ srflx") =>
                    {
                        Ok(())
                    }
                    "webrtc_ice" => {
                        let init = RTCIceCandidateInit {
                            candidate: s("candidate"),
                            sdp_mid: p.get("sdpMid").and_then(Value::as_str).map(str::to_string),
                            sdp_mline_index: p.get("sdpMlineIndex").and_then(Value::as_u64).map(|i| i as u16),
                            username_fragment: None,
                        };
                        target.add_ice_candidate(from, init).await
                    }
                    _ => {
                        let _ = tx.send((name, p));
                        Ok(())
                    }
                };
                if let Err(e) = r {
                    log::warn!("[test pump] {from}: {e}");
                }
            }
        });
        rest
    }

    struct Pair {
        alice: Arc<WebRTCManager>,
        bob: Arc<WebRTCManager>,
        alice_sink: SharedSink,
        bob_sink: SharedSink,
        media: Arc<MediaManager>,
        signaling: Arc<Signaling>,
        /// Non-signaling events emitted by alice's / bob's manager.
        alice_events: Events,
        bob_events: Events,
    }

    /// Wait for the next event called `name`, skipping others.
    async fn next_named(events: &mut Events, name: &str, within: Duration) -> Option<Value> {
        let deadline = tokio::time::Instant::now() + within;
        loop {
            match tokio::time::timeout_at(deadline, events.recv()).await {
                Ok(Some((n, p))) if n == name => return Some(p),
                Ok(Some(_)) => {}
                _ => return None,
            }
        }
    }

    /// Alice and bob, not connected yet.
    fn new_pair() -> Pair {
        let alice = test_manager();
        alice.set_local_user_id("alice".into());
        let bob = test_manager();
        bob.set_local_user_id("bob".into());
        let media = Arc::new(MediaManager::new());
        let (alice_tx, alice_rx) = tokio::sync::mpsc::unbounded_channel::<(String, Value)>();
        let (bob_tx, bob_rx) = tokio::sync::mpsc::unbounded_channel::<(String, Value)>();
        let alice_sink: SharedSink = Arc::new(alice_tx);
        let bob_sink: SharedSink = Arc::new(bob_tx);
        let signaling = Arc::new(Signaling::default());
        let alice_events = pump(alice_rx, "alice", bob.clone(), bob_sink.clone(), media.clone(), signaling.clone());
        let bob_events = pump(bob_rx, "bob", alice.clone(), alice_sink.clone(), media.clone(), signaling.clone());
        Pair { alice, bob, alice_sink, bob_sink, media, signaling, alice_events, bob_events }
    }

    /// Alice (the offerer) has started to connect to bob.
    async fn connecting_pair() -> Pair {
        let pair = new_pair();
        with_timeout(pair.alice.create_offer("bob", &pair.media, &pair.alice_sink)).await.unwrap();
        pair
    }

    /// Alice (the offerer) connected to bob; both data channels open.
    async fn connected_pair() -> Pair {
        let mut pair = connecting_pair().await;
        assert!(next_named(&mut pair.alice_events, "webrtc_connected", Duration::from_secs(15)).await.is_some());
        assert!(next_named(&mut pair.bob_events, "webrtc_connected", Duration::from_secs(15)).await.is_some());
        pair
    }

    async fn entry_parts(mgr: &WebRTCManager, peer: &str) -> (Arc<RTCPeerConnection>, ConnState) {
        let peers = mgr.peers.lock().await;
        let e = peers.get(peer).expect("peer entry");
        (e.pc.clone(), e.conn.clone())
    }

    /// A message can arrive before our open handler has stored the channel. It
    /// must wait: a reply would find no channel and be dropped, and the frontend
    /// would see data from a peer that is not connected yet.
    #[tokio::test]
    async fn a_message_waits_until_the_channel_is_ready_for_a_reply() {
        let mut pair = connecting_pair().await;
        let slot = with_timeout(async {
            loop {
                if let Some(entry) = pair.bob.peers.lock().await.get("alice") {
                    break entry.conn.dc.clone();
                }
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await;
        // Keep bob's open handler from finishing while alice's message arrives.
        let held = slot.lock().await;
        assert!(held.is_none(), "bob's channel opened too early for this test");
        assert!(next_named(&mut pair.alice_events, "webrtc_connected", Duration::from_secs(15)).await.is_some());
        assert!(pair.alice.send("bob", "first".into()).await.unwrap());
        let early = next_named(&mut pair.bob_events, "webrtc_data", Duration::from_millis(500)).await;
        assert!(early.is_none(), "the message overtook the open handler");
        drop(held);

        assert!(next_named(&mut pair.bob_events, "webrtc_connected", Duration::from_secs(5)).await.is_some());
        let data = next_named(&mut pair.bob_events, "webrtc_data", Duration::from_secs(5)).await;
        assert_eq!(data.expect("the held message")["payload"], "first");
        assert!(pair.bob.send("alice", "reply".into()).await.unwrap());
        assert!(next_named(&mut pair.alice_events, "webrtc_data", Duration::from_secs(5)).await.is_some());
    }

    /// The remote closed the data channel (its SCTP side went away) while the
    /// PC stays up: the peer must be reported gone, not kept as connected.
    #[tokio::test]
    async fn a_closed_data_channel_disconnects_the_peer() {
        let mut pair = connected_pair().await;
        let (bob_pc, bob_conn) = entry_parts(&pair.bob, "alice").await;
        let bob_dc = bob_conn.dc.lock().await.clone().expect("bob's data channel");
        bob_dc.close().await.unwrap();

        let gone = next_named(&mut pair.alice_events, "webrtc_disconnected", Duration::from_secs(10)).await;
        assert_eq!(gone.expect("alice reports bob gone")["userId"], "bob");
        assert!(pair.alice.get_connected_peers().await.is_empty());
        assert!(!pair.alice.peers.lock().await.contains_key("bob"), "the dead entry is removed");
        // Reported once, even though the PC closes afterwards too.
        assert!(next_named(&mut pair.alice_events, "webrtc_disconnected", Duration::from_secs(2)).await.is_none());
        let _ = bob_pc.close().await;
    }

    /// A connection that is replaced (new offer, relay retry, stall recovery)
    /// must stay silent while it tears down, or the new connection is destroyed.
    #[tokio::test]
    async fn a_replaced_connection_reports_nothing() {
        let mut pair = connected_pair().await;
        pair.alice.retire_existing_entry("bob").await;
        assert!(next_named(&mut pair.alice_events, "webrtc_disconnected", Duration::from_secs(3)).await.is_none());
    }

    /// `close_peer` (kick, ban) still reports the peer gone — exactly once.
    #[tokio::test]
    async fn close_peer_reports_the_disconnect_once() {
        let mut pair = connected_pair().await;
        pair.alice.close_peer("bob").await.unwrap();
        assert!(next_named(&mut pair.alice_events, "webrtc_disconnected", Duration::from_secs(5)).await.is_some());
        assert!(next_named(&mut pair.alice_events, "webrtc_disconnected", Duration::from_secs(2)).await.is_none());
    }

    fn ice_ufrag(sdp: &str) -> Option<String> {
        sdp.lines().find_map(|l| l.trim_end().strip_prefix("a=ice-ufrag:")).map(str::to_string)
    }

    /// An ICE restart renegotiates on the same PCs: new ICE credentials, the
    /// same data channel, no disconnect, and data still flows.
    #[tokio::test]
    async fn ice_restart_keeps_the_data_channel() {
        let mut pair = connected_pair().await;
        let (alice_pc, alice_conn) = entry_parts(&pair.alice, "bob").await;
        let (bob_pc, bob_conn) = entry_parts(&pair.bob, "alice").await;
        let alice_dc = alice_conn.dc.lock().await.clone().unwrap();
        let ufrag_before = ice_ufrag(&alice_pc.local_description().await.unwrap().sdp);

        with_timeout(WebRTCManager::send_ice_restart_offer(&alice_pc, "bob", &alice_conn, &pair.alice_sink))
            .await
            .unwrap();

        // The answer is applied and ICE checks run again on the new credentials.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while !(alice_conn.remote_desc_ready.load(Ordering::Acquire)
            && alice_pc.signaling_state() == RTCSignalingState::Stable)
        {
            assert!(tokio::time::Instant::now() < deadline, "restart answer never applied");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let ufrag_after = ice_ufrag(&alice_pc.local_description().await.unwrap().sdp);
        assert_ne!(ufrag_before, ufrag_after, "the restart offer carries new ICE credentials");

        // Same PCs and data channel on both sides.
        let (alice_pc2, alice_conn2) = entry_parts(&pair.alice, "bob").await;
        let (bob_pc2, _) = entry_parts(&pair.bob, "alice").await;
        assert!(Arc::ptr_eq(&alice_pc, &alice_pc2));
        assert!(Arc::ptr_eq(&bob_pc, &bob_pc2), "bob applied the restart to its existing PC");
        assert!(Arc::ptr_eq(&alice_dc, alice_conn2.dc.lock().await.as_ref().unwrap()));
        assert!(Arc::ptr_eq(&bob_conn.dc, &entry_parts(&pair.bob, "alice").await.1.dc));

        assert!(pair.alice.send("bob", "after-restart".into()).await.unwrap());
        let data = next_named(&mut pair.bob_events, "webrtc_data", Duration::from_secs(10)).await;
        assert_eq!(data.expect("message after restart")["payload"], "after-restart");
        assert!(next_named(&mut pair.alice_events, "webrtc_disconnected", Duration::from_secs(1)).await.is_none());
    }

    /// The remote restarted (new PC) and answered our renegotiation offer from
    /// it: that answer can't be applied to our PC, so we start over on a new PC.
    #[tokio::test]
    async fn an_answer_from_a_new_remote_pc_triggers_a_fresh_offer() {
        let pair = connected_pair().await;
        let (alice_pc, alice_conn) = entry_parts(&pair.alice, "bob").await;
        let offer = alice_pc.create_offer(None).await.unwrap();
        alice_pc.set_local_description(offer.clone()).await.unwrap();

        // A restarted bob (fresh manager) answers that offer with a brand-new PC.
        let restarted = test_manager();
        let (sink, mut rx) = {
            let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<(String, Value)>();
            (Arc::new(tx) as SharedSink, rx)
        };
        with_timeout(restarted.handle_offer("alice", offer.sdp, false, &pair.media, &sink)).await.unwrap();
        let answer = loop {
            let (name, p) = with_timeout(rx.recv()).await.unwrap();
            if name == "webrtc_answer" {
                break p["sdp"].as_str().unwrap().to_string();
            }
        };

        with_timeout(pair.alice.handle_answer("bob", answer, &pair.media, &pair.alice_sink)).await.unwrap();
        let (new_pc, _) = entry_parts(&pair.alice, "bob").await;
        assert!(!Arc::ptr_eq(&alice_pc, &new_pc), "alice re-offered on a fresh PC");
        assert!(alice_conn.being_replaced.load(Ordering::Acquire), "the old connection was retired");
    }

    // ── Renegotiation while another one is in progress, and glare ──────────

    /// Send media on a track until the test ends: `on_track` fires on the
    /// first packet, so a `webrtc_track` event proves that media arrived.
    fn feed(track: Arc<TrackLocalStaticSample>) {
        tokio::spawn(async move {
            loop {
                let _ = track
                    .write_sample(&webrtc::media::Sample {
                        data: vec![0, 0, 0, 1, 0x65, 1, 2, 3].into(),
                        duration: Duration::from_millis(20),
                        ..Default::default()
                    })
                    .await;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        });
    }

    async fn share_audio(mgr: &WebRTCManager, sink: &SharedSink) {
        feed(with_timeout(mgr.add_audio_track_to_all(sink)).await.unwrap());
    }

    async fn share_video(mgr: &WebRTCManager, sink: &SharedSink, media: &Arc<MediaManager>) {
        feed(with_timeout(mgr.add_video_track_to_all(sink, media)).await.unwrap());
    }

    /// The kinds of the next `count` remote tracks, sorted, and no more after them.
    async fn received_kinds(events: &mut Events, count: usize) -> Vec<String> {
        let mut kinds = Vec::new();
        for _ in 0..count {
            let Some(track) = next_named(events, "webrtc_track", Duration::from_secs(8)).await else { break };
            kinds.push(track["kind"].as_str().unwrap().to_string());
        }
        while let Some(track) = next_named(events, "webrtc_track", Duration::from_millis(500)).await {
            kinds.push(format!("unexpected {}", track["kind"]));
        }
        kinds.sort();
        kinds
    }

    async fn assert_settled(mgr: &WebRTCManager, peer: &str) {
        let (pc, conn) = entry_parts(mgr, peer).await;
        let neg = conn.negotiation.lock().await;
        assert_eq!(pc.signaling_state(), RTCSignalingState::Stable, "to {peer}");
        assert!(!neg.owed && neg.held_offer.is_none() && neg.parked_offer.is_none(), "to {peer}");
    }

    /// Tracks added and removed while an offer is unanswered are announced once
    /// it is answered, all in one offer. Checked from the side that yields on
    /// glare and from the one that does not.
    #[tokio::test]
    async fn track_changes_during_a_negotiation_share_one_later_offer() {
        for from_alice in [true, false] {
            let mut pair = connected_pair().await;
            let (mgr, sink, peer, events) = if from_alice {
                (&pair.alice, &pair.alice_sink, "bob", &mut pair.bob_events)
            } else {
                (&pair.bob, &pair.bob_sink, "alice", &mut pair.alice_events)
            };
            let in_flight = pair.signaling.gate.lock().await;
            let offers_before = pair.signaling.offers.load(Ordering::Acquire);
            share_audio(mgr, sink).await;
            share_video(mgr, sink, &pair.media).await;
            with_timeout(mgr.remove_video_tracks_from_all(sink)).await.unwrap();
            share_video(mgr, sink, &pair.media).await;
            assert!(entry_parts(mgr, peer).await.1.negotiation.lock().await.owed);
            drop(in_flight);

            assert_eq!(received_kinds(events, 2).await, ["audio", "video"], "from_alice={from_alice}");
            assert_eq!(pair.signaling.offers.load(Ordering::Acquire) - offers_before, 2);
            assert_settled(&pair.alice, "bob").await;
            assert_settled(&pair.bob, "alice").await;
        }
    }

    /// Both sides offer before either offer arrives: both get the other's media,
    /// also when the two offers add different kinds of media.
    #[tokio::test]
    async fn simultaneous_offers_both_get_through() {
        for (alice_video, bob_video) in [(false, false), (true, false), (false, true)] {
            let mut pair = connected_pair().await;
            let in_flight = pair.signaling.gate.lock().await;
            for (mgr, sink, video) in [
                (&pair.alice, &pair.alice_sink, alice_video),
                (&pair.bob, &pair.bob_sink, bob_video),
            ] {
                if video {
                    share_video(mgr, sink, &pair.media).await;
                } else {
                    share_audio(mgr, sink).await;
                }
            }
            drop(in_flight);

            let kind = |video| if video { "video" } else { "audio" };
            let (at_bob, at_alice) = tokio::join!(
                received_kinds(&mut pair.bob_events, 1),
                received_kinds(&mut pair.alice_events, 1),
            );
            assert_eq!(at_bob, [kind(alice_video)], "bob, alice_video={alice_video} bob_video={bob_video}");
            assert_eq!(at_alice, [kind(bob_video)], "alice, alice_video={alice_video} bob_video={bob_video}");
            assert_settled(&pair.alice, "bob").await;
            assert_settled(&pair.bob, "alice").await;
            assert!(pair.alice.send("bob", "still-open".into()).await.unwrap());
        }
    }

    /// Alice answers bob's offer and offers at once; bob handles her offer
    /// before her answer. That is not glare, so her offer must not be lost.
    #[tokio::test]
    async fn an_offer_that_overtakes_an_answer_is_applied_after_it() {
        let mut pair = connected_pair().await;
        let in_flight = pair.signaling.gate.lock().await;
        share_audio(&pair.bob, &pair.bob_sink).await;
        // Alice's own offer yields to bob's, so she offers right after answering.
        share_video(&pair.alice, &pair.alice_sink, &pair.media).await;
        *pair.signaling.overtaken.lock().unwrap() = Some(("alice", "webrtc_answer"));
        drop(in_flight);

        assert_eq!(received_kinds(&mut pair.bob_events, 1).await, ["video"]);
        assert_eq!(received_kinds(&mut pair.alice_events, 1).await, ["audio"]);
        assert_settled(&pair.alice, "bob").await;
        assert_settled(&pair.bob, "alice").await;
    }

    /// Alice offers (v1), yields to bob's offer with an answer (v2) and offers
    /// again (v3). They reach bob as v3, v1, v2: the old offer must not replace
    /// the newer one that waits for the answer.
    #[tokio::test]
    async fn an_older_offer_does_not_replace_a_newer_parked_one() {
        let mut pair = connected_pair().await;
        *pair.signaling.overtaken.lock().unwrap() = Some(("alice", "webrtc_offer"));
        let in_flight = pair.signaling.gate.lock().await;
        share_audio(&pair.bob, &pair.bob_sink).await;
        share_video(&pair.alice, &pair.alice_sink, &pair.media).await;
        drop(in_flight);

        assert_eq!(received_kinds(&mut pair.bob_events, 1).await, ["video"]);
        assert_eq!(received_kinds(&mut pair.alice_events, 1).await, ["audio"]);
        assert_settled(&pair.alice, "bob").await;
        assert_settled(&pair.bob, "alice").await;
    }

    // ── Relay policy ───────────────────────────────────────────────────────

    struct AnyUser;
    impl webrtc::turn::auth::AuthHandler for AnyUser {
        fn auth_handle(
            &self,
            username: &str,
            realm: &str,
            _src: std::net::SocketAddr,
        ) -> Result<Vec<u8>, webrtc::turn::Error> {
            Ok(webrtc::turn::auth::generate_auth_key(username, realm, "p"))
        }
    }

    /// A TURN server on loopback; it stops when dropped.
    async fn local_turn_server() -> (webrtc::turn::server::Server, RTCIceServer) {
        use webrtc::turn::relay::relay_static::RelayAddressGeneratorStatic;
        use webrtc::turn::server::{config::{ConnConfig, ServerConfig}, Server};
        let socket = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let addr = socket.local_addr().unwrap();
        let server = Server::new(ServerConfig {
            conn_configs: vec![ConnConfig {
                conn: Arc::new(socket),
                relay_addr_generator: Box::new(RelayAddressGeneratorStatic {
                    relay_address: "127.0.0.2".parse().unwrap(),
                    address: "127.0.0.2".to_owned(),
                    net: Arc::new(webrtc::util::vnet::net::Net::new(None)),
                }),
            }],
            realm: "test".to_owned(),
            auth_handler: Arc::new(AnyUser),
            channel_bind_timeout: Duration::from_secs(0),
            alloc_close_notify: None,
        })
        .await
        .unwrap();
        (server, RTCIceServer { urls: vec![format!("turn:{addr}?transport=udp")], ..turn_server() })
    }

    /// Connect alice and bob while both already share voice and screen: the
    /// tracks are added before ICE has chosen a path. Returns before they are
    /// connected: media can arrive before `webrtc_connected`.
    async fn pair_sharing_while_connecting(pair: &Pair) {
        async fn share_early(mgr: &WebRTCManager, peer: &str, sink: &SharedSink, media: &Arc<MediaManager>) {
            share_audio(mgr, sink).await;
            share_video(mgr, sink, media).await;
            assert_eq!(mgr.connection_type(peer).await, None, "too late: a path to {peer} is chosen");
            assert!(entry_parts(mgr, peer).await.1.negotiation.lock().await.owed);
        }

        let gate = pair.signaling.gate.lock().await;
        with_timeout(pair.alice.create_offer("bob", &pair.media, &pair.alice_sink)).await.unwrap();
        share_early(&pair.alice, "bob", &pair.alice_sink, &pair.media).await;
        drop(gate);
        // Let the offer pass, then hold bob's answer.
        with_timeout(async {
            while !pair.bob.peers.lock().await.contains_key("alice") {
                tokio::task::yield_now().await;
            }
        })
        .await;
        let gate = pair.signaling.gate.lock().await;
        share_early(&pair.bob, "alice", &pair.bob_sink, &pair.media).await;
        drop(gate);
    }

    async fn local_media(mgr: &WebRTCManager, peer: &str) -> usize {
        let (pc, conn) = entry_parts(mgr, peer).await;
        let mut count = 0;
        for sender in pc.get_senders().await {
            count += usize::from(sender.track().await.is_some());
        }
        let slots = [conn.audio_track.lock().await.is_some(), conn.video_track.lock().await.is_some()];
        assert_eq!(slots.iter().filter(|s| **s).count(), count, "slots and senders to {peer} disagree");
        count
    }

    #[tokio::test]
    async fn tracks_added_while_connecting_reach_a_direct_peer() {
        let mut pair = new_pair();
        pair_sharing_while_connecting(&pair).await;
        assert_eq!(received_kinds(&mut pair.bob_events, 2).await, ["audio", "video"]);
        assert_eq!(received_kinds(&mut pair.alice_events, 2).await, ["audio", "video"]);
        assert_settled(&pair.alice, "bob").await;
        assert_settled(&pair.bob, "alice").await;
        assert_eq!(local_media(&pair.alice, "bob").await, 2);
        assert_eq!(local_media(&pair.bob, "alice").await, 2);
    }

    fn relayed_pair(turn: &RTCIceServer) -> Pair {
        let pair = new_pair();
        for mgr in [&pair.alice, &pair.bob] {
            mgr.set_ice_servers(vec![turn.clone()]);
            mgr.set_relay_only(true);
        }
        pair
    }

    /// Media that was already announced (as when an ICE restart moves a direct
    /// connection to the relay) is stopped, and the peer is told.
    #[tokio::test]
    async fn announced_media_is_taken_off_a_relayed_connection() {
        let (_server, turn) = local_turn_server().await;
        let mut pair = relayed_pair(&turn);
        with_timeout(pair.alice.create_offer("bob", &pair.media, &pair.alice_sink)).await.unwrap();
        assert!(next_named(&mut pair.alice_events, "webrtc_connected", Duration::from_secs(15)).await.is_some());
        assert!(next_named(&mut pair.bob_events, "webrtc_connected", Duration::from_secs(15)).await.is_some());

        // Announce a track without the policy check.
        let track = Arc::new(TrackLocalStaticSample::new(
            RTCRtpCodecCapability { mime_type: "audio/opus".to_owned(), clock_rate: 48000, channels: 1, ..Default::default() },
            "early".to_owned(),
            "hexfield-stream".to_owned(),
        ));
        let (pc, conn) = entry_parts(&pair.alice, "bob").await;
        pc.add_track(track.clone()).await.unwrap();
        *conn.audio_track.lock().await = Some(track.clone());
        feed(track);
        let mut neg = conn.negotiation.lock().await;
        let sdp = WebRTCManager::make_offer(&pc, &conn, &mut neg, None).await.unwrap();
        pair.alice_sink.emit("webrtc_offer", OfferEvent { to: "bob".into(), sdp, relay_only: false }).unwrap();
        drop(neg);

        // The answer to that offer is the next point where the policy applies.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while pair.signaling.offers.load(Ordering::Acquire) < 3 {
            assert!(tokio::time::Instant::now() < deadline, "the removal was never announced");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(local_media(&pair.alice, "bob").await, 0);
        assert_eq!(pair.signaling.offers.load(Ordering::Acquire), 3, "one offer for the removal");
        assert_settled(&pair.alice, "bob").await;
        assert_settled(&pair.bob, "alice").await;
        let offer = entry_parts(&pair.bob, "alice").await.0.remote_description().await.unwrap().sdp;
        let audio = offer.split("m=audio").nth(1).expect("the audio section stays");
        assert!(audio.contains("a=recvonly") || audio.contains("a=inactive"), "still announced: {audio}");
    }

    /// An ICE restart moves a call to the relay and a later one back: each side
    /// reports the new type once, without a second `webrtc_connected`. Media
    /// stops on the relay, and `ensure_tracks_for_peer` brings it back after.
    #[tokio::test]
    async fn a_changed_path_is_reported_and_media_can_come_back() {
        let (_server, turn) = local_turn_server().await;
        let mut pair = new_pair();
        for mgr in [&pair.alice, &pair.bob] {
            mgr.set_ice_servers(vec![turn.clone()]);
        }
        with_timeout(pair.alice.create_offer("bob", &pair.media, &pair.alice_sink)).await.unwrap();
        assert!(next_named(&mut pair.alice_events, "webrtc_connected", Duration::from_secs(15)).await.is_some());
        assert!(next_named(&mut pair.bob_events, "webrtc_connected", Duration::from_secs(15)).await.is_some());
        assert_ne!(pair.alice.connection_type("bob").await, Some(ConnectionType::Relay));
        share_audio(&pair.alice, &pair.alice_sink).await;
        share_video(&pair.alice, &pair.alice_sink, &pair.media).await;
        assert_eq!(received_kinds(&mut pair.bob_events, 2).await, ["audio", "video"]);
        let (pc, conn) = entry_parts(&pair.alice, "bob").await;
        *entry_tier(&pair.alice, "bob").await.lock().await = VideoQualityTier::High;

        for relayed in [true, false] {
            for mgr in [&pair.alice, &pair.bob] {
                mgr.no_host_candidates.store(relayed, Ordering::Release);
            }
            pair.signaling.no_reflexive.store(relayed, Ordering::Release);
            with_timeout(WebRTCManager::send_ice_restart_offer(&pc, "bob", &conn, &pair.alice_sink)).await.unwrap();
            for (events, peer) in [(&mut pair.alice_events, "bob"), (&mut pair.bob_events, "alice")] {
                let (name, change) = loop {
                    let event = with_timeout(events.recv()).await.expect("an event");
                    if event.0 == "webrtc_connection_type" || event.0 == "webrtc_connected" {
                        break event;
                    }
                };
                assert_eq!(name, "webrtc_connection_type");
                assert_eq!(change["userId"], peer);
                assert_eq!(change["connectionType"] == "relay", relayed, "{change}");
            }
            if relayed {
                assert_eq!(local_media(&pair.alice, "bob").await, 0, "media stays on the relay");
            }
        }

        with_timeout(pair.alice.ensure_tracks_for_peer("bob", &pair.alice_sink, &pair.media)).await.unwrap();
        assert_eq!(received_kinds(&mut pair.bob_events, 2).await, ["audio", "video"]);
        assert_eq!(local_media(&pair.alice, "bob").await, 2);
        assert_eq!(*entry_tier(&pair.alice, "bob").await.lock().await, VideoQualityTier::Low);
        assert_settled(&pair.alice, "bob").await;
        assert_settled(&pair.bob, "alice").await;
        let again = next_named(&mut pair.alice_events, "webrtc_connection_type", Duration::from_millis(200)).await;
        assert!(again.is_none(), "reported twice: {again:?}");
    }

    async fn entry_tier(mgr: &WebRTCManager, peer: &str) -> Arc<Mutex<VideoQualityTier>> {
        mgr.peers.lock().await.get(peer).expect("peer entry").video_quality_tier.clone()
    }

    #[tokio::test]
    async fn tracks_added_while_connecting_never_reach_a_relayed_peer() {
        let (_server, turn) = local_turn_server().await;
        let mut pair = relayed_pair(&turn);
        pair_sharing_while_connecting(&pair).await;
        for events in [&mut pair.alice_events, &mut pair.bob_events] {
            loop {
                let (name, event) = with_timeout(events.recv()).await.expect("an event");
                assert_ne!(name, "webrtc_track", "media over the relay: {event}");
                if name == "webrtc_connected" {
                    break;
                }
            }
        }
        assert_eq!(pair.alice.connection_type("bob").await, Some(ConnectionType::Relay));

        let (at_bob, at_alice) = tokio::join!(
            next_named(&mut pair.bob_events, "webrtc_track", Duration::from_secs(3)),
            next_named(&mut pair.alice_events, "webrtc_track", Duration::from_secs(3)),
        );
        assert!(at_bob.is_none() && at_alice.is_none(), "media over the relay: {at_bob:?} {at_alice:?}");
        assert_eq!(local_media(&pair.alice, "bob").await, 0);
        assert_eq!(local_media(&pair.bob, "alice").await, 0);
        assert_eq!(pair.signaling.offers.load(Ordering::Acquire), 1, "nothing to announce");
        assert_settled(&pair.alice, "bob").await;
        assert_settled(&pair.bob, "alice").await;
        assert!(pair.alice.send("bob", "text".into()).await.unwrap());
        assert!(next_named(&mut pair.bob_events, "webrtc_data", Duration::from_secs(5)).await.is_some());
    }

    #[test]
    fn sdp_versions_mark_late_descriptions_as_stale() {
        let sdp = "v=0\r\no=- 42 987654321 IN IP4 0.0.0.0\r\ns=-\r\n";
        let mut sender = Negotiation::default();
        let first = sender.stamp(sdp);
        assert_eq!(first, "v=0\r\no=- 42 1 IN IP4 0.0.0.0\r\ns=-\r\n");
        let second = sender.stamp(sdp);

        let mut receiver = Negotiation::default();
        assert!(!receiver.is_stale(&first));
        receiver.applied_remote(&second);
        assert!(receiver.is_stale(&first) && receiver.is_stale(&second));
        assert!(!receiver.is_stale(&sender.stamp(sdp)));
        assert!(!receiver.is_stale("v=0\r\n"), "without a version nothing is assumed");
    }

    #[test]
    fn retire_claims_the_disconnect_only_once() {
        let conn = ConnState::new(false);
        assert!(conn.retire());
        assert!(!conn.retire());
        let replaced = ConnState::new(false);
        replaced.being_replaced.store(true, Ordering::Release);
        assert!(!replaced.retire(), "a replaced connection never reports");
    }
}
