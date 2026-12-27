# Network compatibility plan

**Goal:** peers can join and talk on as many real networks as possible: home
routers, mobile carrier-grade NAT (CGNAT), guest and corporate Wi-Fi, and
flaky links. The P2P-first model stays. Every server-based fallback is
optional, and the app always tries the direct path first.

**How progress is measured:** the NAT lab (`scripts/netlab/`, CI workflow
`netlab.yml`). Each step below names the lab rows it adds or flips from
`fail` to `pass`. A step is done when its rows pass in CI and the matching
`docs/TODO.md` items are checked.

## Where we are (lab baseline, PR #25)

| Scenario | Today | Why |
|---|---|---|
| Same LAN (mDNS) | ✅ | Direct LAN signaling + host candidates |
| Cone NAT ↔ cone NAT, host port forwarded or UPnP | ✅ ~0.7 s | srflx hole punching |
| Same, 3% loss / 250 ms 512 kbit | ✅ ~9 s / ~12.6 s | |
| Any NAT, **no** port forward | ❌ at signaling | The invite has only direct endpoints; no fallback route for the offer and answer |
| Symmetric NAT (CGNAT) on either side, STUN only | ❌ | Needs a relay |
| TURN, relay-only, symmetric ↔ symmetric | ✅ ~2.1 s | Proves the relay path works |
| TURN, all candidate types, symmetric NAT | ✅ ~2.1 s (after 3b) | Was a lab artifact (3b). If the TURN server stops relaying, the offerer retries relay-only after 15 s (3a, ~17 s) |
| Cone ↔ cone at 3% loss / relay at 2% loss | ✅ cone 3% loss (399/400, 6a); ✅ relay 2% loss (20/20, 6a) | Patched in 6a: webrtc-ice sends lost STUN requests again; SCTP SACK desync and delayed ack. DTLS final-flight loss fixed in webrtc 0.17.5 |
| Voice at 2% loss / 150 ms one way, and at 512 kbit | ✅ (6b) | Loss ~2%, jitter ~10 ms, round trip ~300 ms; no audible silence. Screen share at 2% loss: every lost packet recovered, longest freeze ~0.5 s |
| Second router on one or both sides (double NAT, both port-preserving) | ✅ ~0.7 s / ~5.7 s via rendezvous (step 7) | Hole punching works through both NATs |
| Both sides have IPv6 | ✅ even with symmetric NAT on IPv4 and no TURN (step 7) | No NAT on IPv6: both use their own address. Joining without a rendezvous server also needs the host's router to let the IPv6 connection in |
| UDP blocked (corporate / guest Wi-Fi) | ✅ ~2.1 s (TURN over TCP), ~7 s via rendezvous with only TCP 443 (step 5) | TURN over TCP/TLS since webrtc 0.17.5. Needs a TURN server with a `turns:` URL on port 443 |

## Connection ladder after this plan

The app tries each rung in order and stops at the first one that works:

1. **LAN**: mDNS discovery, direct signaling (exists)
2. **Direct WAN**: invite endpoint reachable via UPnP, a port forward or public IPv6 (exists). Rungs 1 and 2 are dialed at the same time
3. **Manual code exchange**: offer/answer codes pasted by the users; no server (step 1b)
4. **Rendezvous signaling**: offer/answer via the rendezvous server (step 1)
5. **TURN relay**: relayed over UDP for symmetric NAT / CGNAT (steps 2–3); text, sync and image previews only (Relay policy)
6. **TURN over TLS on port 443** (`turns:`): last resort for UDP-blocked networks (step 5); same limits

Rungs 1–3 need no server. Rungs 4–6 need a rendezvous server and a TURN server.
We run a default instance of each (see [Default infrastructure](#default-infrastructure)),
and users can point the app at their own instead, or turn them off.

## Role of the rendezvous server

The rendezvous server is a **signaling mailbox**, not a middleman for chat. While
the app runs, it holds one idle WebSocket so peers can reach it. When a peer
wants to connect, the server forwards the addressed `signal_offer`,
`signal_answer` and `signal_ice` messages. From then on the peers talk
directly (or over TURN), and messages, sync, presence and typing never pass
through the rendezvous server. It also hosts optional directory features:
user search, public server listing, invite codes and TURN credentials.

Today's server goes beyond that role and has an auth hole. Step 1.0 fixes both
before any public deployment.

## Relay policy

Traffic over **our** relays (TURN over UDP, TCP or TLS) is limited
to lightweight data:

| Over the relay | Allowed? |
|---|---|
| Text messages, reactions, edits, deletes | ✅ |
| Presence, typing, heartbeats | ✅ (heartbeat at a slower interval, see 3c) |
| Sync (negentropy + pushes) | ✅ |
| Images | ✅ **as a downscaled preview only** (longest side ≈1280 px, WebP/JPEG, ≤≈150 KB) carrying the content hash of the original |
| Full-size images and other attachments | ❌ fetched later over a direct connection |
| Voice, video, screen share | ❌ |

- The UI says clearly when media is unavailable because the connection is
  relayed. For example, the voice channel shows "No direct connection to Alex:
  voice unavailable". It must never fail silently.
- **Upgrade to full resolution:** once the client has a direct or LAN
  connection to *any* peer holding the original (matched by content hash),
  it fetches the full-size file and replaces the preview. This builds on the
  planned content-addressed P2P attachments (phase 5b, spec 12). Chunk
  requests are only ever served over non-relay connections.
- A user's own relay (a TURN server they configured themselves) could lift
  these limits later. Out of scope for now.

## Steps

Recommended execution order: **2 → 3a → 3c → 1b → 1 → 6a → 4 → 5 → 6b → 7 → 8**.
- Steps 2, 3a and 3c make TURN usable, and cheap enough to offer by default.
- Step 1b needs no server.
- Step 1 starts with the server security fix (1.0), which blocks any public
  deployment.

### 1. Rendezvous signaling fallback for joins

*Fixes:* joins without a port forward, whenever both peers can reach a
rendezvous server.

**1.0 Server cleanup and auth fix (blocker for any public deployment):**

> **Done.** `/auth/verify` issues HMAC-SHA256 session tokens (`server/src/session.rs`,
> secret `HEXFIELD_SESSION_SECRET`, TTL `HEXFIELD_SESSION_TTL`) and binds each user
> ID to its first sign key. `/ws` rejects invalid tokens with 401 and takes the user
> ID from the token. Authenticated REST routes, including `/turn/credentials`, need
> `Authorization: Bearer <token>`. The server forwards only `signal_*` messages and
> answers `ping`, with `peer_unavailable` to the sender when `to` is offline. The
> client pings every 45 s, drops the socket after 90 s of silence, and reconnects
> through the existing backoff with a fresh token.
>
> **Follow-ups (0.2.15):**
> - Login challenges are stateless: HMAC-signed `{sub, nonce, exp}` under a
>   separate MAC context (never valid as a session token). The client echoes the
>   challenge back to `/auth/verify`. No per-user challenge map exists, so a third
>   party can no longer replace someone's pending challenge. Each challenge is
>   single-use (nonce recorded after the signature check).
> - The token goes in the `Authorization: Bearer` header of the `/ws` upgrade
>   (tokio-tungstenite sets custom headers), not in the query string, so proxies
>   do not log it. `?token=` is no longer accepted.
> - The server closes a socket when its token expires (`session_expired`, close
>   code 4001). The client sends a fresh token in-band (`{"type":"auth","token"}`,
>   answered `auth_ok`) at 80% of the lifetime; if that fails, the close triggers
>   the normal reconnect with a new token.
> - Compatibility: no released client (last release v0.2.6) uses the 1.0 protocol,
>   so the old forms (`/ws?token=`, verify without `challenge`) were dropped instead
>   of kept. Deploy the server before clients: a new client can log in to a
>   1.0-only server but its `/ws` upgrade (no query token) gets 401.

- **Auth hole:** `/auth/verify` checks the Ed25519 challenge but returns the
  user ID itself as the "token" (`server/src/auth.rs:100`), and `/ws` accepts
  any `token` as the user ID without verifying it (`server/src/ws.rs:26`).
  Anyone who knows a user ID (every invite contains one) can connect as that
  user and receive their signaling.
  - Fix: issue a short-lived signed session token (HMAC or Ed25519, containing
    the user ID and expiry); `/ws` rejects connections without a valid one.
  - Use the same token for the other authenticated routes.
- **Remove server-side broadcasts:**
  - The server announces `online`/`offline` to *every* connected user on
    connect and disconnect (`ws.rs:53,78`), and fans `presence_update`,
    `typing_start` and `typing_stop` out to everyone (`ws.rs:103-105`).
  - That leaks presence and typing to strangers, and traffic grows with the
    square of the user count.
  - Presence and typing already travel peer-to-peer, so the server should
    forward only messages addressed to a single recipient.
- **Keepalive:** there is currently no app-level ping on the rendezvous
  WebSocket, so NATs and proxies can silently drop an idle connection. Client
  sends `ping` about every 60 s (the server already answers `pong`); reconnect
  on a missed pong.
- **Unreachable replies go to the sender only:** an offer addressed to a user who
  isn't connected gets a `peer_unavailable` reply sent just to the sender. The
  joiner can then fall back (for example to manual codes, 1b) instead of
  waiting. Nobody learns who is online without addressing them directly.

**1.1 Join fallback:**
- Invite gains an optional `rendezvous` URL field. Keep `v: 2`: old clients
  ignore unknown fields (architecture rule), whereas bumping to v3 would make
  `JoinView` show "outdated invite" on older builds.
- `JoinView.vue`: if no endpoint connects, call `connectToRendezvous(url)` and
  then `connectToPeer`. `signal_send` already falls back to the rendezvous
  WebSocket. The host must be online and connected to the same server.
- Move the rendezvous WebSocket actor out of the `signal_connect` Tauri command
  into a module that emits through `EventSink` (same pattern as `lan.rs`), so
  the probe can use it.
- Probe: `--rendezvous <url>` mode. It authenticates with an Ed25519 key
  (`ed25519-dalek` is already a dependency) through `/auth/challenge` and
  `/auth/verify`.
- Lab: run `hexfield-server` in `hf-pub`. New rows: `cone-nofwd-rdv` (pass),
  `symA-symB-nofwd-rdv-turn` (pass after step 3).

> **Done (code and lab).** The actor lives in `src-tauri/src/rendezvous.rs` and
> emits through `EventSink`. When the joiner is connected to a different server
> than the invite names, `connectRendezvousForJoin` opens an *extra* connection
> (`signal_connect_extra`) with its own session token. Signals to the inviter go
> through it, and every peer whose signal arrives through it is routed back the
> same way (`signal_send`: LAN → extra → primary). Its state comes as
> `signal_extra_state`, so it never triggers the primary reconnect. It is not
> reconnected when it drops (TODO). The probe signs in with a fresh Ed25519 key,
> dials the invite endpoint first and falls back after `--dial-timeout-secs`
> (5 s). netlab case column 10 `signal` = `lan|rdv|manual`. Results (WSL, full
> matrix 17/17 as expected; new rows 5/5 each on repeat): `cone-nofwd-rdv` pass,
> srflx↔srflx, connect ≈ 5.7 s (5 s dial timeout + 0.7 s);
> `symA-symB-nofwd-rdv-turn` pass, relay. A two-instance test is still open.

### 1b. Manual code exchange (serverless)

*Fixes:* joins without a port forward and without any server, when both
sides are behind cone NATs (most home routers).

- `WebRTCManager`: non-trickle mode. `create_offer_code(peer)` waits for ICE
  gathering to complete and returns the SDP with all candidates.
  `accept_offer_code` returns a complete answer. `apply_answer_code` finishes
  the handshake. It reuses the existing `PeerEntry` and data-channel wiring.
- Code format: `hexfield-offer:` / `hexfield-answer:` followed by base64url of a
  compact JSON `{ v, from, sdp-essentials, exp }`: ICE ufrag/pwd, DTLS
  fingerprint, candidates. That is a few hundred bytes, which fits in a QR code
  or a chat message. Signed with the sender's Ed25519 identity key in
  `cryptoService`. Single use, expires after about 10 minutes.
- UI:
  - `InviteModal`: a "Direct connect (no server)" option shows the offer code
    (text + QR) and a field to paste the reply code.
  - `JoinModal`: accepts an offer code and shows the reply code.
  - The host must keep the modal open until the reply is pasted.
  - After the data channel opens, the existing `JoinView` flow
    (manifest → `joinFromManifest` → `resyncPeer`) runs unchanged.
- Camera QR scanning is out of scope. `JoinModal`'s "scan a QR code" text
  currently has no scanner behind it; fix the wording or track scanning as a
  separate item.
- Probe: `--offer-out <file>` / `--answer-in <file>` (and the reverse) so the
  lab can pass codes between namespaces through files.
- Lab: row `cone-nofwd-manual` (pass). `sym*-nofwd-manual` stays `fail`, because
  a manual exchange cannot get through symmetric NAT without TURN.

> **Done (probe and lab).** The probe passes the raw non-trickle SDP from
> `create_offer_code`/`accept_offer_code` as JSON files (`{"v":1,"from","sdp"}`,
> written atomically). The signed, compressed code wrapper is frontend code
> (`directConnectService.ts`) and has its own unit tests. Results: `cone-nofwd-manual`
> pass (5/5, srflx↔srflx, connect ≈ 0.6 s after the answer);
> `symA-symB-nofwd-manual` fails at the `ice` stage as expected. A two-instance
> test of the Direct Connect modal is still open.

### 2. Wire the frontend ICE config into Rust

*Fixes:* TURN servers configured in the app are ignored today. The Rust peer
connection uses one hardcoded STUN server.

- New command `webrtc_set_ice_servers(servers: [{ urls, username, credential }])`
  → `WebRTCManager::set_ice_servers()`. Call it whenever `buildICEConfig()`
  changes: startup, rendezvous connect (TURN credentials from
  `/turn/credentials`, refreshed before their TTL expires), and changes to
  Settings > Voice custom TURN.
- `server/src/routes/turn.rs`: add a Cloudflare TURN backend. It mints
  short-lived credentials through Cloudflare's API with a server-side key, and
  only for authenticated sessions (1.0). Keep the coturn HMAC backend for
  self-hosters. Pick the backend in config.
- Remove the no-op `setICEConfigBuilder()` stub in `webrtcService.ts`.
- Keep Google STUN as the default when nothing is configured. Add a second
  STUN server so there is no single point of failure.
- Tests: `networkStore` unit test that the invoke receives the built config.
  The probe already covers the Rust side (`--ice`).

### 3. Symmetric NAT with TURN

*Fixes:* lab rows `symA-symB-fwd-turn` and `symA-coneB-fwd-turn`.

- **3a: relay-only retry.** ✅ Done. The retry lives in `WebRTCManager` (`schedule_relay_retry`), so the probe and lab exercise the app's own logic. Lab: `symA-symB-fwd-turn-noroute` passes at ~17 s through the retry, and the `cone-fwd-turn` guard stays direct (no retry). Since 3b, the other `sym*-turn` rows connect without the retry.
  - If a peer's first connection attempt ends in `Failed` (or isn't connected
    after about 15 s) and TURN is configured, re-offer that peer with
    `relay_only`.
  - Needs a per-peer policy, not the current global `set_relay_only`: pass the
    policy into `build_pc` per offer. Carry a `relayOnly: true` flag in
    `signal_offer` so the answerer restricts its own candidates too. Unknown
    fields are ignored by older peers, which then just use all candidates.
  - Flip the `sym*-turn` rows to `pass` and record the connect time, which is
    expected to be about 15 s plus 2 s on first contact.
- **3b: root cause.** ✅ Done. It was **not** a webrtc-rs bug. It was a fault
  in the lab's TURN server.
  - **Cause:** the lab's "internet" namespace (`hf-pub`, which runs coturn) had
    no default route. The peers signal their host candidates (10.0.x.x) next to
    their relay candidates. Each peer's relay candidate therefore checks the
    other peer's host address too. coturn's first send to 10.0.x.x failed at
    once with `udp send: Network is unreachable`. After that, coturn did not
    forward anything more for that allocation. This killed the relay candidate
    for every pair, including relay↔relay. Relay-only ICE never signals host
    candidates, so it never hit the fault.
  - **Evidence** (probe `--no-relay-retry --trace-deps`, `PCAP=1`, coturn
    `--verbose`; symmetric ↔ symmetric, `turn`):

    | Run | coturn `udp send` errors | Result |
    |---|---|---|
    | Mixed candidates, no route (old lab) | 2 (one per allocation) | ❌ all 16 pairs fail, incl. relay↔relay |
    | Relay-only, no route | 0 | ✅ 2.1 s |
    | Mixed candidates, default route | 0 | ✅ 2.2 s, no retry |
    | Mixed candidates, no route, coturn `--denied-peer-ip=10.0.0.0-10.255.255.255` | 0 (403 on CreatePermission) | ✅ 2.2 s, no retry |
    | Mixed candidates, default route + the same deny rule | 0 (403) | ✅ 2.2 s, no retry |

    The packet capture shows valid ChannelData on bound channels
    (`0x4000`–`0x4003`, correct length) from both TURN clients. coturn answered
    every CreatePermission and ChannelBind, but forwarded no ChannelData
    (`peer usage … sp=4`: only the first Send indication to each peer).
    The webrtc-rs client behaved correctly.
  - **Fix:** `netlab.sh` now gives `hf-pub` a default route into a dummy
    interface, as a real server has. `symA-symB-fwd-turn` and
    `symA-coneB-fwd-turn` connect in ~2.1 s with `relay_retry: false`. The
    selected pair is usually one peer's host or srflx candidate to the other
    peer's relay.
  - **The 3a retry stays,** as a deliberate choice. A self-hosted coturn with no
    route to private ranges has the same fault, and the retry costs nothing
    when it does not fire. The new row `symA-symB-fwd-turn-noroute` (optional
    9th column `noroute`) keeps the old server so that the retry is still tested
    (~17 s, `relay_retry: true`).
  - **Advice for TURN operators:** deny private peer addresses, for example
    coturn `denied-peer-ip=10.0.0.0-10.255.255.255` (and the other RFC 1918,
    loopback and link-local ranges). This also stops the TURN server from being
    used to reach internal networks. The lab shows that ICE then connects
    directly without the retry, with or without a route.
  - **Upstream:** no webrtc-rs issue is needed. The coturn behaviour (one
    failed send stops relaying for the whole allocation) could be reported to
    coturn. The lab ran Coturn-4.6.1.
  - **New probe and lab tools:** `hexfield-netprobe --no-relay-retry` shows the
    raw ICE outcome, and `--trace-deps` logs every ICE check. `netlab.sh` takes
    `PROBE_ARGS=`, `PCAP=1` (capture on the "internet" bridge) and keeps
    `<case>.coturn.log` per case.
- **3c: enforce the relay policy and keep relays cheap.** ✅ Done, except image
  previews, which moved to 3d. Media gating lives in `WebRTCManager`
  (`ConnectionType`, `media_allowed`). Attachment gating is in
  `networkStore` (`isRelayed`).
  - Expose each peer's connection type to the frontend: `connectionType: 'lan' | 'direct' | 'relay'`,
    from `selected_candidate_types()`, emitted on connect
    (`webrtc_connected`) and when the path of an open connection changes, for
    example after an ICE restart (`webrtc_connection_type`). Media stops when the
    path becomes a relay, and the tracks are added again when it is direct again.
  - Gate voice, video and screen share per peer: no media tracks are added for
    relayed peers, and the UI shows the reason.
  - Image previews: when sending an image, always produce a preview (≤≈150 KB)
    plus a content hash. Send the preview to relayed peers and the original
    to direct peers. Receivers upgrade from preview to original over a direct
    connection (see Relay policy). This replaces today's inline data URLs of up
    to 40 KB for relayed peers.
  - Refuse attachment chunk requests over relayed connections.
  - Cut keepalive traffic for relayed peers, which is the dominant relay cost:
    heartbeat 10 s → 30 s, and a longer ICE keepalive/consent interval where
    webrtc-rs allows it.
  - Lab: a relayed row asserts `connectionType: relay` and that a media request
    is refused. The probe gains a `--media` attempt flag for this.

- **3d: image previews for relayed peers.** ✅ Done with option (a), the inline preview.
  Details: ≤18 KB WebP (JPEG fallback), 640→480→320 px, ≤27 K chars per message,
  and an allowlist check (`isValidPreviewDataUrl`) before anything is rendered.
  (0.2.12 used 24 KB / 36 K. 0.2.14 encrypts attachment metadata, and base64 of
  the ciphertext adds a third, so the budget went down to keep one frame < 60 KB.
  See spec 08 §4.1.)
  Measured in Chromium: a 3000×2000, 3.2 MB photo becomes a 640×427 21 KB preview
  in ~130 ms. Background on the choice: Images above the inline cap already
  travel as BLAKE3-addressed attachments (`attachment_want/have/chunk_request/chunk`,
  16 KB chunks), and 3c blocks those over relays. So a relayed receiver currently
  sees no image until a direct connection exists. There are two ways to carry a
  preview:
  - **(a) Inline preview:** a small preview (≈480–640 px WebP, ≤≈32 KB) embedded
    in the message's attachment metadata. Simple, works for history sync, and
    fits the existing ~40 KB inline / SCTP-safe budget. Lower quality than the
    ≈150 KB this plan originally proposed.
  - **(b) Preview attachment:** a separate ≤≈150 KB preview stored as its own
    attachment (own hash) and marked as a preview, so relay gating lets it
    through. Better quality, but more moving parts: a preview flag on the
    wire, gating by hash, and more chunk traffic over the relay.
  - In both cases the full original downloads automatically when any direct
    peer has it (the existing want/have flow), replacing the preview.

### 4. Recovery after network changes

*Fixes:* switching from Wi-Fi to a hotspot, a NAT changing its port mapping,
laptop sleep, the host restarting.

- ICE restart when the connection state goes to `disconnected` or `failed` on an
  established peer (renegotiate with ice-restart).
- After a heartbeat timeout (25 s), reconnect with backoff through whichever
  signaling path is available (LAN → rendezvous → peer relay), instead of only
  dropping the peer.
- Probe: `--duration <s>` long-run mode with periodic pings, reporting
  reconnect count and downtime.
- Lab rows:
  - `flap`: `ip link set eth0 down` for 5 s in a peer namespace.
  - `rebind`: `conntrack -F` in a NAT namespace mid-session.
  - `host-restart`: kill and relaunch the host probe.

**Done** (`feat/net-reconnect`):

- **ICE restart** (`webrtc_manager.rs`, `spawn_ice_restart`). When an
  established PC goes `disconnected`, the side that made the PC's first offer
  waits 2 s, then re-offers on the same PC with `ice_restart`, up to four times
  (4/8/16/16 s apart) while the PC stays `disconnected`. Only the original
  offerer restarts, so the sides never send restart offers at once. Local
  candidates are held until the restart offer is emitted (webrtc-rs gathers
  inside `create_offer`), and remote candidates are queued until the answer is
  applied. `failed` still ends the PC; the reconnect below takes over.
  - `handle_offer` reuses the existing PC for any offer with the same DTLS
    fingerprint while the PC is not `Closed` (a restart arrives while ICE is
    down). `handle_answer` re-offers on a fresh PC when the answer's
    fingerprint differs from the applied remote description: the remote
    restarted and answered from a new PC.
- **Dead data channel**: the data channel's `on_close` (remote closed it, or
  its SCTP association ended) removes the entry, emits `webrtc_disconnected`
  and closes the PC, unless the connection was being replaced. Each connection
  reports its end at most once (`ConnState::retire`). In the lab a 5 s link
  flap ends the SCTP association (`sending payload data in non-Established
  state`), so the flap row recovers through this path and a reconnect.
- **Reconnect with backoff** (`src/utils/peerReconnect.ts`, wired in
  `networkStore.ts`). After `webrtc_disconnected`, or a heartbeat timeout on a
  peer that still looks connected, the side with the lower user ID (the mDNS
  rule) re-offers after 2, 4, 8, … 60 s (±20 % jitter, 8 attempts). It skips
  peers it no longer shares a server with (kicked, banned) and stops on
  `disconnect()`. The offer goes out through `signal_send` (LAN route, then
  rendezvous); peer relay is out of scope (see below).
- **Probe** `--duration <s>` (and `--reconnect-after-secs`, default 25):
  pings every second, reconnects like the app (re-dials the signal server when
  its route is gone), and reports `reconnects`, `ice_restarts`,
  `reconnect_attempts`, `downtime_ms`, `max_gap_ms` and `recovered`.
- **Lab rows** (event column in `netlab.sh`). `rebind` starves natA's UDP
  mappings (1 s timeout, UDP dropped before conntrack for 3 s) instead of
  `conntrack -F`: that needs the conntrack tool and also flushes the TCP
  signal connection.

Lab, 5 runs per row (one full matrix, 17/17 as expected, plus 4 runs of
the event rows); every run recovered:

| Row | Recovered | Downtime | How |
|---|---|---|---|
| `cone-fwd-stun-flap` | 5/5 | ~6.7 s | SCTP ends during the outage → data channel `on_close` → reconnect (2nd attempt, the 1st falls inside the outage) |
| `symA-coneB-fwd-turn-rebind` | 5/5 | 9–15 s | one ICE restart, same PC and data channel (the rest is SCTP retransmit backoff) |
| `symA-symB-fwd-relay-rebind` | 5/5 | ~26 s | relay-only ICE only reports `disconnected` after 25 s, so the heartbeat timeout (25 s) reconnects first |
| `cone-fwd-stun-host-restart` | 5/5 | ~5 s | signal route lost → re-dial (refused while the host is down) → fresh offer |

Open: a two-instance manual test (Wi-Fi ↔ hotspot, sleep/wake, restart one
instance); answers are not correlated with offers (a late answer to a
replaced offer can hit the newer PC; the fingerprint check in `handle_answer`
turns it into one extra re-offer); relay-only PCs detect a dead path only
after 25 s (`RELAY_ICE_DISCONNECTED`); no peer-relay signaling path.

### 5. UDP-blocked networks

*Fixes:* corporate and guest networks that allow only TCP 80/443.

> **Done with TURN over TCP/TLS, no WebSocket relay.** webrtc 0.17.4 added it
> (webrtc-rs#976); the app is on 0.17.5.
> - `sanitize_ice_servers` accepts `turn:…?transport=tcp` and `turns:` (TCP). It
>   drops `turns:…?transport=udp` (DTLS, not implemented).
> - `turns:` certificates are checked against the OS trust store
>   (`turn_tls_config` in `webrtc_manager.rs`), so a company CA on the machine
>   works. An untrusted certificate is refused (checked in the lab).
> - `hexfield-server` already hands out Cloudflare's `turns:` URL on 443. For
>   coturn, `HEXFIELD_TURN_URL` now takes several URLs separated by commas.
> - webrtc-ice ranks TCP and TLS relay candidates below UDP ones, so UDP is used
>   where it works.
> - Lab (3/3 each): `udpblock-fwd-turn` fails (UDP TURN only),
>   `udpblock-fwd-turn-tcp`, `web-only-rdv-turns` and `web-only-both-rdv-turns`
>   (only TCP 443 and the rendezvous port leave the network) pass as `relay`.
> - Not covered: networks that allow the web only through an explicit HTTP proxy,
>   and firewalls that block TLS that is not HTTP.

The options considered before 0.17.4:

- webrtc-rs 0.17.1 could not use TURN over TCP or TLS. Options:
  - (a) A WebSocket relay over `wss://…:443` through the
    rendezvous server as a last-resort transport for data-channel payloads.
    Messages are already end-to-end encrypted (spec 08), so the server relays
    ciphertext. Same limits as TURN (see Relay policy): text, presence, sync
    and image previews only.
  - (b) Contribute TURN-over-TCP/TLS to webrtc-rs.
  - (c) Use the WebView's native WebRTC on platforms that have it
    (WebView2 / WKWebView), which supports TURN over TLS.

### 6. Behaviour under impairment

**6a. Data-channel reliability under loss (high priority).** Chat, sync and
signaling all ride on the data channel, and it stalls at 2–3% loss today.

> **Done** (upstream PRs not posted yet). webrtc-sctp is patched (vendored, `[patch.crates-io]`)
> for two bugs: the SACK desync (clears the stall when it is triggered on
> purpose) and a delayed-ack timer that stopped sending delayed SACKs (the
> spurious T3-rtx timeouts). `symA-symB-fwd-relay-loss` is now `pass`.
> `cone-fwd-stun-lossy` is `pass` too: its failures were connect-stage, caused
> by webrtc-ice (one STUN Binding request, no retransmit; patched) and, more
> rarely, by DTLS (fixed by the bump to 0.17.5). Details below.

- **Root cause (confirmed by reading `webrtc-sctp` 0.17.1 source and by a
  controlled lab trigger):** `AssociationInternal::process_selective_ack` in
  `association_internal.rs` pops each TSN in `cumulative_tsn_ack_point + 1 ..=
  d.cumulative_tsn_ack` off `inflight_queue`, then walks the gap ack blocks.
  Three errors can return after chunks were already popped: `Invalid
  SystemTime` (the wall clock stepped back between send and SACK, so the RTT
  sample fails), `ErrTsnRequestNotExist` (a gap block names a TSN that is not in
  flight, including gap offset 0) and `ErrInflightQueueTsnPop`.
  `handle_sack` advances `cumulative_tsn_ack_point` only on success, and
  `handle_inbound` logs the error and continues. The popped TSNs are gone but
  the ack point is stale, so every later SACK fails at the first missing TSN,
  forever: queued outbound bytes never drain and the data channel is dead
  while ICE and DTLS report healthy. Same signature as
  [pion/webrtc#1270](https://github.com/pion/webrtc/issues/1270) (same SCTP
  lineage, not fixed there either).
  - `webrtc-rs` 0.17.1 doesn't expose SCTP RTO/retransmit tuning through
    `SettingEngine`: `RTO_INITIAL` (3000 ms), `RTO_MIN`, `RTO_MAX` and
    `MAX_INIT_RETRANS` are `pub(crate)` constants in
    `webrtc-sctp/src/timer/rtx_timer.rs`.
- **Fix: patched webrtc-sctp** (`src-tauri/patches/webrtc-sctp/`, see its
  `PATCHES.md`; `cargo tree -i webrtc-sctp` must show the path). The first
  commit vendors 0.17.1 unmodified; the second splits
  `process_selective_ack` into a validate phase (no state change: cumulative
  TSN below `my_next_tsn`, every TSN up to it at the queue front, gap blocks
  ordered and in flight) and an apply phase that cannot fail (a clock step
  skips the RTT sample; gap offset 0 is skipped). An invalid SACK is ignored
  and the next valid one applies. Six unit tests in the vendored crate; five
  of them fail on the unpatched code. Upstream issue and PR text are drafted in
  [`upstream/webrtc-sctp-sack.md`](upstream/webrtc-sctp-sack.md), not posted.
- **Watchdog (kept as a safety net, `webrtc_manager.rs`):** each open data
  channel's `buffered_amount()` is polled every
  `DATA_CHANNEL_STALL_CHECK_INTERVAL` (10 s); if it stops draining for
  `DATA_CHANNEL_STALL_TRIGGER_POLLS` (8) polls, the peer connection gets a full
  reconnect through `start_offer()`. ~80 s must clear `RTO_MAX` (60 s): an
  earlier ~8 s version force-reconnected a passing `cone-fwd-stun-slow` run.
- **Probe:** `--ping-interval-ms` spreads the echo stage over time,
  `--ping-timeout-secs` (default 5) allows a longer wait per echo, and the
  result reports `reconnects` during the echo stage. `netlab.sh` passes
  `JOINER_ENV` to the joiner only (used with libfaketime, see
  `scripts/netlab/README.md`). Matrix defaults are unchanged.
- **Lab results (this batch, WSL2).** "Before" is the unmodified crates.io
  code, "after" the patch; runs were interleaved.
  - Matrix settings (20 pings, 5 s per echo), N=20 each:
    `symA-symB-fwd-relay-loss` **20/20 before, 20/20 after**;
    `cone-fwd-stun-lossy` **17/20 before, 17/20 after**. Every lossy failure
    was at stage `ice` or `sctp` (the data channel never opened within 30 s),
    none at `echo`. The same unpatched code gave 14/20 and 7/10 on the relay
    row in earlier batches, so the spontaneous stall rate depends on the
    environment (not isolated; earlier batches ran several builds in
    parallel on the same machine).
  - Stress (200 pings, `--verbose`), N=10 each: relay-loss **10/10 and 10/10**;
    lossy **8/10 before** (1 `ice`, 1 `sctp`) and **9/10 after** (1 `ice`).
    No `inflight queue TSN`, `Invalid SystemTime` or other SACK error in any
    run's log, so the SACK bug did not fire spontaneously in 20 unpatched
    stress runs.
  - Controlled trigger: libfaketime steps the joiner's wall clock back 1 s
    every 0.3 s (monotonic clock untouched), 60 pings 500 ms apart.
    `delay 100ms` row: **0/10 before** (every run: one `Invalid SystemTime`,
    then `inflight queue TSN` on every SACK; echo stalls at 41/60; the
    watchdog fires but does not recover inside the 5 s echo window) and
    **10/10 after**. Relay row with 2% loss (`symA-symB-fwd-relay-loss` settings plus
    the clock steps): **0/10 before** (pongs 1–41 of 60; 9 of 10 runs show
    the `inflight queue TSN` loop) and **10/10 after**.
  - Watchdog recovery (unpatched build, clock steps stop after ~53 s, then
    `--ping-timeout-secs 150`): **3/3 runs recovered**: the watchdog
    reconnected once (`reconnects: 1`) and 59 of 60 echoes arrived; the ping
    in flight at the stall was lost. So without the patch a real session
    recovers after ~80 s but drops the messages queued on the dead
    association (sync repairs chat history).
  - `cone-fwd-stun-lossy` echo-stage misses (single pings > 5 s during a
    retransmit): none in either binary this batch (N=30 each), so there is no
    evidence either way that the patch changes them.
- **Spurious T3-rtx timeouts (root cause found, patched).** With
  `--trace-deps` on a `delay 100ms` link (RTT ≈400 ms, no loss) the joiner
  logged 14 T3-rtx timeouts in 30 pings and only 2 RTT samples. Cause:
  `AckTimer::start` (`webrtc-sctp/src/timer/ack_timer.rs`) is a no-op while
  `close_tx` is set, and only `stop()` cleared it; the task did not clear it
  when it fired. After the first delayed SACK the receiver armed no timer for
  the next single DATA packet, so that SACK waited for the next message (every
  second ping) and the sender's T3-rtx fired instead (`cwnd` to one MTU, a
  retransmission, no RTT sample by Karn's rule). Both timer tasks also called
  the observer for a timeout that went stale while they waited for the
  association lock (`stop()` + `start()` meanwhile). Fixed in the patch
  (`PATCHES.md`, "Second fix"); three timer unit tests fail on the old code.
  Lab, same link, 30 pings 500 ms apart, 5 runs per build: **before 14
  (joiner) / 13 (host) T3 timeouts and 2 RTT samples in every run; after 0 / 0
  and 28–29 samples in every run.** Upstream `v0.17.x` (0.17.5) still has the
  bug; PR text in [`upstream/webrtc-sctp-sack.md`](upstream/webrtc-sctp-sack.md).
- **`cone-fwd-stun-lossy` connect-stage failures (fixed).** Lab runs before the
  fix in private namespaces (README recipe), N=20 per
  build: **18/20** with this patch, **19/20** with an experimental build on
  webrtc 0.17.4 (same two sctp fixes re-applied). CI since the first patch:
  18/20. Every failure was at stage `ice`.
  - `ice`: webrtc-ice (0.17.1 to 0.17.5) `stun_request` sends **one** STUN
    Binding request per STUN server and waits 5 s, with no retransmission
    (RFC 8489 §6.2.1 asks for 7 tries). At 3% loss each way about 6% of
    gathers lose the request or the reply. That peer then has only its private
    host candidate, and the cone NATs (they drop unsolicited inbound packets)
    leave no working pair.
    In the 40 runs above, all 3 failures had exactly one `could not get server
    reflexive address … deadline has elapsed` (2 on the joiner, 1 on the
    host), and no passing run had one. The app lists two STUN servers by
    default (`networkStore.ts`), which makes this much rarer in real use; the
    lab row has one. **Fixed here:** the vendored webrtc-ice
    (`src-tauri/patches/webrtc-ice/`, see its `PATCHES.md`) sends the request
    again after 500 ms, 1 s and 2 s, within the same 5 s. Lab, 300 runs per
    build side by side: **262/300 before** (34 of the 38 failures at `ice`),
    **299/300 after** (the one failure was a lab fault: too many parallel labs,
    see the README). Alone, 399/400: one ping took more than 5 s. Upstream draft in
    [`upstream/webrtc-ice-stun-retransmit.md`](upstream/webrtc-ice-stun-retransmit.md).
  - `sctp` (rarer; 1 in 4 runs of one earlier batch): the joiner reached
    `Connected` and the host stayed `Connecting` — the DTLS side that sent the
    final flight finished, and when that flight was lost the peer's
    retransmissions were ignored. This is webrtc-rs#921, fixed in `dtls`
    0.17.3. **Fixed here:** the app is on webrtc 0.17.5, with the sctp patch
    re-applied (`PATCHES.md`). Lab, `cone-fwd-stun-lossy`, 40 runs per build side by
    side: 0.17.5 34/40, 0.17.1 33/40. All 6 failures on 0.17.5 were at `ice`
    with one srflx gather timeout. `symA-symB-fwd-relay-loss` 10/10 on 0.17.5.
- **Relay row flipped to `pass`.** `symA-symB-fwd-relay-loss`: CI 20/20 in
  every NAT-matrix run since the SACK patch merged (20 runs, 2026-09-27 to
  2026-12-14); lab with this patch 20/20 (private namespaces) and 9/9 (shared
  lab); SACK-patch-only build 20/20 in the same interleaved batch.
- Lab note: the shared lab's `down` kills every `turnserver.*netlab` process,
  also those of a lab in other namespaces. Runs made in parallel with another
  lab user lost their STUN/TURN server mid-case (failures at `ice` and ICE
  `Disconnected`); those runs are excluded above. Use the README's private
  instance recipe (another coturn realm) for parallel runs.
- `cone-fwd-stun-lossy` passes and is switched from `any` back to `pass`.

**6b. Media. Done (voice).**
- `--media-secs` on the joiner adds an Opus track after the echo stage, through
  the same `add_audio_track_to_all` renegotiation as joining a voice channel;
  the host answers with its own track. Loss, jitter (RFC 3550) and the longest
  gap are measured where the audio arrives (`rtp_stats.rs`); the round trip
  comes from RTCP.
- Rows and limits (loss / jitter / RTT), measured over 30 s in both directions:

  | Row | Link, one way | Limits | Measured |
  |---|---|---|---|
  | `cone-fwd-voice` | clean | 0.5% / 10 ms / 50 ms | 0% / 0.5 ms / <1 ms |
  | `cone-fwd-voice-lossy` | ~2% loss, 150 ms | 5% / 30 ms / 400 ms | 1.4–2.3% / 6–10 ms / ~300 ms |
  | `cone-fwd-voice-slow` | 80 ms, 512 kbit | 1% / 15 ms / 250 ms | 0% / 0.4 ms / ~170 ms |

- The lossy row passed 40 of 40 (10 s of voice each; worst 3.4% loss, 16.6 ms
  jitter). Worse links fail it at stage `media`: 10% loss, 70 ms delay
  variation, 480 ms round trip, and a 60 kbit link each failed 2 of 2.
- Found: the app never read RTCP, so webrtc-rs ignored the receiver reports.
  Fixed for audio.
- Hiding the loss (0.2.19):
  - Voice: a jitter buffer that adapts its delay (`voice_playout.rs`). A lost
    frame is rebuilt from the low-bitrate copy in the next packet (Opus in-band
    FEC), else concealed. The rows also limit silence after playing started
    (100 ms in total); 20 lossy runs had none.
  - Screen share: packets are put back in order and a gap waits 600 ms for the
    retransmit (`video_receive.rs`). After that the viewer skips to a keyframe,
    which it asks for (RTCP PLI). The sender now reads RTCP, which makes
    webrtc-rs answer NACKs. The SRTP replay window had to grow from 64 to 4096
    packets, or retransmits were dropped as replays.
  - Row `cone-fwd-screen-lossy` (voice limits plus: longest freeze 1 s, 90% of
    frames shown), 20 s of 640x360 at 1.5 Mbit/s:

    | Build | Frames shown of ~584 | Longest freeze |
    |---|---|---|
    | no retransmits | 184–253 (3 runs) | 1.4–3.7 s |
    | retransmits, replay window 64 | 431–440 (3 runs) | 0.8–1.4 s |
    | both | 554–565 (10 runs) | 0.4–0.6 s |

    The frames still missing are from the start: packets sent before the viewer
    knows the track are lost, so it asks for a keyframe once.
- Left open (TODO 6b): skipped renegotiations are not retried; keyframes of a
  static screen.
- Original scope, for reference:
- Probe: send a synthetic Opus audio track (and optionally video) and report
  loss, jitter and round-trip time from RTCP stats.
- Lab rows for voice at 2% loss / 150 ms, and at 512 kbit. Set quality
  thresholds so regressions show up as failures.

### 7. IPv6, double NAT, UPnP edges

✅ Done.

- **IPv6 in invites and join capsules:** `lan_get_local_addrs` adds the public
  IPv6 address as a `direct` endpoint (Teredo and 6to4 tunnels are left out),
  and the signal server listens on IPv4 and IPv6 with one socket.
- **All addresses are dialed at once** (`lan.rs` `dial_first`) and the first to
  answer is used, with an 8 s limit. Before, each address was tried in turn, and
  one that never answers cost 20 s or more.
- **UPnP behind a second NAT:** nothing changed. The mapped port usually cannot
  be reached then, but it can when the outer router forwards everything to the
  inner one (DMZ), so the invite still offers it. A dead address costs little
  now that all are dialed at once.
- **Signal server:** it keeps listening after an accept error (before, one error
  stopped it until restart), and drops clients that do not say who they are
  within 10 s.
- **Lab rows** (`pass`): `double-fwd-stun`, `double-both-nofwd-rdv`,
  `v6-symA-symB-nofwd-rdv`, `v6-symA-symB-invite`, `v6-joiner-only-fwd-stun`;
  20/20 each. The build before this step fails `v6-symA-symB-invite`.
- **Limit:** most home routers block incoming IPv6 connections by default. The
  IPv6 invite address then does not work, but a call set up through the
  rendezvous server still goes directly over IPv6.
- **Not done:** opening the router's firewall for IPv6 (PCP, or UPnP
  `AddPinhole`), which would remove that limit for routers that support it; an
  IPv6-only / NAT64 lab row.

### 8. Real-world validation

**Status:** the deployment files are ready in
[`server/deploy/`](../server/deploy/README.md) (GCP VM, Caddy, Cloudflare TURN,
hourly usage check with alerts at 80%). They were tested in a local Debian 12
container with systemd: install, second install, login, signal relay over
`wss://`, rate limit and alerts. Not done: the deployment itself, the Cloudflare
usage query against a real account, and the manual matrix.

- Deploy the default infrastructure (below): `hexfield-server` on a GCP e2-micro
  behind Caddy (TLS), with Cloudflare TURN. Requires 1.0.
- Add monitoring: server egress per day, Cloudflare TURN GB per month, and
  concurrent WebSocket count, alerting at 80% of the free allowances.
- Manual matrix on real networks: home ↔ home, home ↔ phone hotspot (CGNAT),
  guest / café Wi-Fi, a corporate network if one is available. Record the
  results here and compare with the lab predictions.

## Default infrastructure

**Decision: option A.**
- **Rendezvous:** `hexfield-server` on a GCP free-tier **e2-micro** (us-west1,
  us-central1 or us-east1), behind Caddy for TLS (`wss://`).
- **TURN:** **Cloudflare's managed TURN service**, with credentials minted by our
  server (step 2).
- Both stay user-configurable: users can point at their own server or TURN, or
  disable them.
- **Privacy note to add to Settings > Privacy:** the default server sees who
  tries to connect to whom, and when. It never sees message contents, and it
  no longer sees presence or typing (1.0).

*Checked on 2026-12-27; sources in
[`server/deploy/README.md`](../server/deploy/README.md#costs).*

| Service | Free allowance | Beyond free |
|---|---|---|
| GCP e2-micro | 1 instance; 200 GiB/month egress on the Standard network tier (1 GiB on Premium) | $0.085/GiB egress |
| GCP IPv4 address | Possibly none: Google's pages are unclear | ~$3.60/month |
| Cloudflare TURN | 1,000 GB/month | $0.05/GB |

### Capacity estimate (after 1.0 and 3c)

Rough figures, easily off by a factor of three either way.

**Rendezvous server:**
- **Per active user per month:** a ping/pong keepalive every 60 s (~0.2 MB/day
  while online) plus ~5 KB per connection setup. That comes to **~5–15 MB/month**,
  depending on hours online.
- **Free egress:** 200 GiB covers roughly **13,000–40,000 active users**, more
  than the hardware does.
- **Beyond that:** about **$1 per month per 1,000 users**, because signaling is
  tiny. Server traffic now grows with the number of connections, not with the
  square of users.
- **Hardware ceiling:** e2-micro (1 GB RAM) holds roughly **5,000–10,000
  concurrent WebSocket connections**. Next size up is e2-small, about $12/month.

**TURN (Cloudflare), with the relay policy:**
- **Per relayed user per month:**
  - keepalives: ~0.5–1 GB after 3c tuning (~1–1.5 GB before)
  - chat: ~0.1 GB
  - image previews: ~0.1–0.2 GB
- **Free allowance:** covers roughly **1,000–1,500 relayed users** after tuning
  (~500 before).
- **As total users:** about 10–20% of users need a relay (more on mobile), so
  that's roughly **5,000–15,000 monthly active users** within the free
  allowance. Beyond it, about $0.03–0.05 per relayed user per month.

**Overall:**
- Free, except perhaps ~$3.60/month for the IPv4 address, until the e2-micro's
  connection ceiling (~5–10k concurrent online).
- TURN stays free until roughly 5–15k monthly active users.

## Decisions

1. ✅ **Default server:** yes. Option A (GCP e2-micro rendezvous + Cloudflare
   TURN); see Default infrastructure.
2. ✅ **Relay bandwidth:** no voice or video over our relays. Text, presence,
   sync and image previews only, with full resolution fetched over direct
   connections; see Relay policy.
3. ⏳ **Manual exchange UX:** a first-class "Direct connect" option in the invite
   flow, or a hidden advanced fallback shown only after other methods fail?

## Out of scope here

- Peer-relay tier (spec 06, relay-capable peers forwarding signaling). It helps
  once a group already exists, but doesn't solve first contact. Revisit after
  step 1.
- Matrix provider (stretch).
