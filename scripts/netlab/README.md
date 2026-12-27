# NAT lab

Tests HexField peer connectivity across simulated NATs, packet loss, latency and
bandwidth limits. It runs in CI (`.github/workflows/netlab.yml`) and on any Linux
machine with root, including WSL2.

## Lab gotchas

- The routers drop unsolicited WAN input. Without this rule, an early
  hole-punch packet leaves a conntrack entry that forces a port rewrite, so a
  "cone" NAT behaves like a symmetric one.
- The "internet" is a single bridged subnet. coturn binds each relay socket to
  its relay IP's interface, so a routed internet with several interfaces cannot
  relay between the two sides.
- The "internet" namespace has a default route (into a dummy interface), like a
  real server. Without it, coturn's first send to a peer's private host
  candidate fails with `udp send: Network is unreachable`, and coturn then
  stops forwarding for that whole allocation. ICE with mixed candidate types
  then fails even for relay↔relay pairs (plan step 3b). The case column
  `noroute` recreates this server on purpose.

## Parts

- **`hexfield-netprobe`** (`src-tauri/src/bin/netprobe.rs`, built with
  `--features netprobe`): a headless command-line driver for the app's real
  `lan.rs` signaling, `rendezvous.rs` WebSocket client and `webrtc_manager.rs`
  WebRTC code. The networking layer sends its events through `EventSink`
  (`src-tauri/src/event_sink.rs`) instead of the Tauri `AppHandle`. The joiner prints one JSON line with the stage it
  reached, time to connect, the selected ICE candidate types (host, srflx or
  relay) and data-channel echo round-trip times.
- **`netlab.sh`**: builds five network namespaces (two peers, two NAT routers and
  a "public internet" namespace that runs coturn for STUN and TURN; `double`
  NAT adds a second router), sets the NAT
  type of each router, optionally adds a port forward and `tc netem` impairment,
  then runs a host probe and a joiner probe.
- **`hexfield-server`** (`server/`): started on the "internet" for cases with
  signal mode `rdv`. Both probes sign in to it with a fresh Ed25519 key; the
  joiner dials the invite endpoint first and falls back to the server after
  5 s, like `JoinView`.

Signal modes (10th case column, default `lan`):

| mode | joiner reaches the host through | plan step |
|---|---|---|
| `lan` | a direct dial to the invite endpoint | — |
| `rdv` | the direct dial, then `hexfield-server` | 1 |
| `manual` | offer/answer files in `$OUT/<case>.codes/` (no server) | 1b |

The `manual` files hold the raw non-trickle SDP (`{"v":1,"from","sdp"}`). The
app wraps the same SDP in a signed, compressed code (`directConnectService.ts`).

## Run locally (Linux or WSL2)

```bash
sudo apt-get install -y coturn iproute2 iptables jq openssl libsqlite3-dev
(cd src-tauri && cargo build --features netprobe --bin hexfield-netprobe)
(cd server && cargo build)   # for the `rdv` rows
sudo PROBE=$PWD/src-tauri/target/debug/hexfield-netprobe SERVER=$PWD/server/target/debug/hexfield-server \
  bash scripts/netlab/netlab.sh matrix
# One case (name natA natB forward ice netem expect [type] [route|noroute] [lan|rdv|manual] [event]):
sudo PROBE=… bash scripts/netlab/netlab.sh case mycase symmetric cone yes turn "delay 100ms loss 5%" pass
# Debug one case: raw ICE outcome, every ICE check, packet capture, coturn detail
sudo PROBE=… PCAP=1 COTURN_ARGS=--verbose PROBE_ARGS="--no-relay-retry --trace-deps" \
  bash scripts/netlab/netlab.sh case dbg symmetric symmetric yes turn - pass relay
```

Results are written to `/tmp/netlab/results.tsv`, with per-case logs next to it
(`<case>.host.err`, `<case>.joiner.err`, `<case>.coturn.log`, `<case>.server.log`
for `rdv` rows, and `<case>.pcap` with `PCAP=1`). Set `OUT=` to change the directory.

Only one lab run can use the namespaces at a time. Wrap runs in
`flock /tmp/netlab.lock …` when several people or agents share a machine. If
a run is killed mid-case, its `turnserver` can keep the lock's file
descriptor open, and the next `flock` waits until that `turnserver` is killed.

### Private instance (runs in parallel with the shared lab)

`unshare` gives a run its own network, mount and PID namespaces, so it has its
own `/run/netns`, `/tmp` (and lock) and process list. Kill the `unshare`
child to stop a run; its namespaces go away with it. One catch: `down` in
the shared lab runs `pkill -f "turnserver.*netlab"`, and the host PID
namespace sees the private `turnserver` too. Use a copy of the script with
another coturn realm, so that pattern does not match:

```bash
sed -e 's/--realm=netlab/--realm=hfisolab/' -e 's/turnserver\.\*netlab/turnserver.*hfisolab/' \
  scripts/netlab/netlab.sh > /root/lab.sh
sudo unshare --net --mount --pid --fork --mount-proc bash -c '
  mount --make-rprivate / && mkdir -p /run/netns && mount -t tmpfs tmpfs /run/netns &&
  mount -t tmpfs tmpfs /tmp && ip link set lo up &&
  PROBE=… OUT=/root/lab-out bash /root/lab.sh case mycase cone cone yes stun "delay 100ms" any direct'
```

Several private instances can run at once (each takes about one core). Give
each its own `OUT`: every case writes `$OUT/coturn.log`.

### Clock-step recipe (libfaketime)

Steps the joiner's wall clock back while it runs; the monotonic clock (tokio
timers, SCTP retransmit timers) is untouched. Needs `apt-get install libfaketime`.

```bash
echo +0 >/tmp/ft
( sleep 2; for k in $(seq 1 400); do echo "-$k" >/tmp/ft; sleep 0.3; done ) &
sudo PROBE=… PROBE_ARGS="--pings 60 --ping-interval-ms 500 --verbose"   JOINER_ENV="LD_PRELOAD=/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1 DONT_FAKE_MONOTONIC=1 FAKETIME_NO_CACHE=1 FAKETIME_TIMESTAMP_FILE=/tmp/ft"   bash scripts/netlab/netlab.sh case clockstep cone cone yes stun "delay 100ms" any direct
kill %1
```

For a longer echo window (for example to see the watchdog reconnect), add
`--ping-timeout-secs 150` to `PROBE_ARGS`; the result's `reconnects` counts
reconnects during the echo stage.

### Recovery rows (plan step 4)

The optional eleventh column is an event: `flap`, `rebind` or `host-restart`
(see the top of `netlab.sh`), with signal mode `lan` or `rdv` (`manual` cannot
reconnect and is rejected). An event row runs the joiner with
`--duration 60 --ping-interval-ms 1000` and injects the event 15 s after the
joiner starts (`RECOVERY_SECS`, `EVENT_AT`). The row passes when echoes flow
again at the end of the run (`recovered`). The result also reports
`reconnects` (new data channels), `ice_restarts` (restart offers on the same
PC), `reconnect_attempts`, `downtime_ms` and `max_gap_ms`.

```bash
sudo PROBE=… bash scripts/netlab/netlab.sh case rb symmetric cone yes turn - pass relay route lan rebind
```

### Voice rows (plan step 6b)

An event column of
`voice:<loss %>:<jitter ms>:<round trip ms>:<silence ms>[:<freeze ms>]` adds a voice
stage after the echoes: both sides send a synthetic Opus tone for `VOICE_SECS`
(default 30). The row fails at stage `media` when either direction exceeds a
limit, when the receiver saw less than 90% of the stream, or when RTCP gave no
round-trip time. The result has `media.up` (joiner to host) and `media.down`.
The voice also runs through the app's playout buffer: `silence` limits the holes
a listener would hear, and `playout` lists what was rebuilt or concealed.

With a fifth value the joiner also shares a synthetic screen (H.264, 640x360,
1.5 Mbit/s). The row fails when the host's picture stands still for longer, or
when it shows less than 90% of the frames sent since its first picture. The first
picture must arrive within 5 s (`start_ms`, approximate). Video starts while voice is
still negotiating, so the rows also test postponed and simultaneous offers. The
result is in `media.video`.

`netem` applies to each link, and a packet crosses two links each way, so
`delay 75ms loss 1%` means 150 ms and about 2% loss one way.

The round trip is the median of one sample per second. RTCP uses the wall clock,
and WSL2 can step it by almost a second, which shifts a single sample by as much.

```bash
sudo PROBE=… bash scripts/netlab/netlab.sh case v cone cone yes stun "delay 75ms 10ms loss 1%" pass direct route lan voice:5:30:400:100
```

## Reading the matrix

Each row has an expected outcome that matches what the code does **today**. The
job passes when every result matches its expectation, which makes it a
regression test. Rows with expectation `any` are known to be flaky: they are
recorded (⚠️ in the summary) but never fail the run. When a fix lands (for example TURN wired into the app, or a
rendezvous fallback for invites), flip the matching row from `fail` to `pass`.

| NAT type | Rule | Real-world equivalent |
|---|---|---|
| `cone` | `MASQUERADE` | Home router (port-preserving, stateful filtering) |
| `symmetric` | `MASQUERADE --random-fully` | Carrier-grade NAT (CGNAT), many corporate firewalls |
| `udpblock` | `cone`, all UDP from the LAN dropped | Guest or corporate Wi-Fi that blocks UDP |
| `webonly` | `cone`, only TCP 443 and the lab rendezvous port (7700, stands in for `wss://…:443`) get out | Strict corporate Wi-Fi |

The optional last column is the expected connection type (`lan`, `direct` or
`relay`). The probe fails a passing row with stage `type` if the type differs,
and reports `media_allowed` (false for relayed connections, per the relay
policy).

The `ice` column selects the ICE servers: `stun` means STUN only; `turn`
means STUN plus TURN with all candidate types, as the app would use them; `relay`
means STUN plus TURN restricted to relay candidates (`--relay-only`). `turn-tcp`
is `turn` plus TURN over TCP (3478), and `turns` is `turn` plus TURN over TLS (443).
coturn uses a self-signed certificate made per `OUT` directory; the probes trust it
through `SSL_CERT_FILE` (set `LAB_CERT_FILE` to another CA file to see it refused).

`forward=yes` forwards natA's TCP signal port to the host. This stands in for a
successful UPnP mapping or a manual port forward. Without it, the joiner has only
the host's LAN address, just like an invite created behind an unmapped NAT.

A NAT type ending in `+v6` or `+v6open` adds public IPv6 on that side, behind a
stateful firewall. When the host has it, the joiner also dials the host's IPv6
address; only `+v6open` lets that connection in.

## Findings so far

- Direct signaling plus srflx hole punching works across cone NATs, including
  with 3% loss (connects in about 9s) and on a 250ms, 512 kbit link (about 12.6s).
- **Data channels under packet loss (plan step 6a).** At 2–3% loss,
  webrtc-rs's SCTP layer sometimes fails to open the data channel (stage
  `sctp`) or delays messages by more than 5 s (stage `echo`).
  - A webrtc-sctp 0.17.1 bug could stall a data channel for good: one bad SACK
    (for example after the wall clock steps back, `Invalid SystemTime`) made
    `process_selective_ack` pop in-flight chunks without advancing the ack
    point, and every later SACK failed with `unable to be popped from inflight
    queue TSN`. The app now builds a patched copy
    (`src-tauri/patches/webrtc-sctp/PATCHES.md`). A `buffered_amount()`
    watchdog in `webrtc_manager.rs` (~80 s) stays as a safety net.
  - With a clock step injected (clock-step recipe above) the unpatched build stalls in
    10/10 runs and the patched build passes 10/10. At the matrix settings the
    stall did not reproduce (relay-loss 20/20 in both builds).
  - A second webrtc-sctp bug (also patched): the delayed-ack timer could not
    be restarted after it fired, so every second single message waited for a
    T3-rtx timeout instead of a SACK (14 spurious timeouts in 30 pings at
    400 ms RTT; 0 with the patch).
  - `symA-symB-fwd-relay-loss` is `pass` (CI 20/20 since the first patch, lab
    20/20).
- **Lost STUN packets (plan step 6a).** webrtc-ice sent one STUN Binding request
  per server, so a lost one left a peer without a srflx candidate, and
  `cone-fwd-stun-lossy` failed at stage `ice` in about 1 run in 8. The app builds
  a patched copy that sends the request again
  (`src-tauri/patches/webrtc-ice/PATCHES.md`), and the row is `pass`. To see
  whether a peer got no answer, run with `PROBE_ARGS=--verbose` (CI does) and look
  for `could not get server reflexive address` in `<case>.*.err`.
- **Too many labs in parallel fail in blocks.** All network namespaces share one
  kernel neighbour table (1024 entries by default). When it is full, whole runs
  fail with `No route to host` or no STUN answer, and `dmesg` shows `neighbor
  table overflow`. About 25 labs at once worked on one machine; 48 did not.

- Joins with no port forward fail at the signaling stage, before WebRTC starts.
- Symmetric NAT on either side fails with STUN only, as expected.
- TURN works with all candidate types across symmetric NATs: the `turn` rows
  connect in about 2.1 s without the relay-only retry. An earlier failure here
  was a lab fault, not a webrtc-rs bug (see the default-route gotcha above and
  plan step 3b).
- Recovery after network changes (plan step 4, event rows): a 5 s link flap
  ends the SCTP association, and the probe reconnects in ~7 s; a NAT rebind
  behind a mixed TURN connection is fixed by one ICE restart on the same PC
  (9–15 s); a relay-only connection only notices after 25 s and reconnects;
  a host restart reconnects in ~5 s. 5/5 runs each.
- If the TURN server stops relaying after a failed send (row
  `symA-symB-fwd-turn-noroute`), the offerer retries with relay-only ICE after
  15 s (`RELAY_RETRY_AFTER` in `webrtc_manager.rs`) and connects at about 17 s
  (`relay_retry: true`). A TURN server that denies private peer addresses
  (coturn `denied-peer-ip`) avoids the fault.

- UDP-blocked networks (plan step 5): with UDP TURN only, ICE fails. TURN over
  TCP connects in ~2.1 s. With only TCP 443 open on one or both sides, signaling
  through the rendezvous server plus `turns:` connects in ~7 s (5 s of that is the
  failed direct dial).

## Scope

The lab covers direct signaling plus ICE, DTLS and SCTP data channels. It does
not cover mDNS (multicast doesn't cross the routers, as on real networks),
rendezvous-server signaling, or voice and video tracks.
