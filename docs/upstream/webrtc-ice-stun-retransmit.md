# Upstream draft: webrtc-ice sends one STUN Binding request when it gathers srflx

Draft for webrtc-rs/webrtc (crate `webrtc-ice`, path `ice/`). Not posted.
Local patch with tests: `src-tauri/patches/webrtc-ice` (see its `PATCHES.md`);
lab numbers are in `docs/network-compatibility-plan.md`
step 6a. The maintainer accepts bug-fix PRs on `v0.17.x` (see #914). Before
posting, check `master` (sans-IO rewrite) and search for existing issues
("server reflexive", "stun_request", "retransmit").

---

## Issue

**Title:** ice: server-reflexive gathering sends a single Binding request with no retransmission

**Body:**

`gather_candidates_srflx` (`ice/src/agent/agent_gather.rs`) calls
`get_xormapped_addr(&conn, server_addr, STUN_GATHER_TIMEOUT)`, and
`stun_request` (`ice/src/util/mod.rs`) sends the Binding request once and
then waits up to 5 s for a reply. If the request or the reply is lost, the
agent gets no srflx candidate from that server and logs
`could not get server reflexive address udp4 stun:…: deadline has elapsed`.
RFC 8489 §6.2.1 asks a UDP client to retransmit (RTO 500 ms, doubling, 7
tries). Present in 0.17.1 through 0.17.5.

With one STUN server and two peers behind NATs that drop unsolicited
inbound packets, the peer without a srflx candidate has only a private host
candidate, and ICE cannot form a working pair: the connection fails.

**Reproduce:** two webrtc-rs peers in a network-namespace lab, each behind a
cone NAT, one STUN server, `netem delay 80ms 20ms loss 3%` on the path. 40
runs: 3 failed in ICE; each of them had exactly one srflx gather timeout
(2 on one peer, 1 on the other), and no passing run had one.

**Suggested fix:** retransmit the request in `stun_request` (same
transaction ID) at 500 ms, 1 s, 2 s, … until a reply with that transaction
ID arrives or the deadline passes. In the same lab, 200 runs per build: 174
connected without the change and 200 with it. Today the reply's transaction ID is not
checked; with retransmits it should be, and other packets skipped.

**Workaround in the meantime:** list more than one STUN server (each is a
separate gather), or list the same server twice (untested: the URLs may be
deduplicated).
