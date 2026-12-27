# Local patch to webrtc-ice

This directory is the crates.io release of `webrtc-ice` **0.17.5**
(webrtc-rs/webrtc commit `ab3e6def610d04fbc5bfb1b8c8b9112af3ecb752`, path
`ice/`), with one fix applied. It is wired in by `[patch.crates-io]` in
`src-tauri/Cargo.toml`. The commit "vendor webrtc-ice 0.17.5 unmodified" holds
the upstream copy, so `git diff <that commit> -- src-tauri/patches/webrtc-ice`
shows the whole patch.

## The bug

`stun_request` (`src/util/mod.rs`) sends one Binding request per STUN server and
waits 5 s for the answer. If UDP loses the request or the answer, the agent gets
no server-reflexive (srflx) candidate from that server. A peer behind NAT then
offers only its private address, and the connection can fail at stage `ice`.

## The fix

- The same request (same transaction ID) is sent again after 500 ms, then after
  another 1 s, 2 s and so on, at most 7 requests in all (RFC 8489 section 6.2.1). The caller's
  5 s limit does not change, so there are 4 requests in practice.
- A receive error does not end the wait while more requests are due. Windows
  reports an ICMP "port unreachable" as one.
- Packets that are not an answer to this request are skipped. Before, any packet
  ended the wait.

NAT lab, `cone-fwd-stun-lossy` (3% loss per link), 300 runs per build side by
side: 262 passed without the patch and 299 with it (plan step 6a).

Unit tests (all four fail on the original code): `test_stun_request_*` in
`src/util/util_test.rs`. Run them from a copy of this directory, with the
`Cargo.lock` of the crates.io package and a target directory of its own:
`cargo test --lib`.

## Dropping the patch

When an upstream release sends lost requests again (0.17.5 does not), delete the
`webrtc-ice` line in `src-tauri/Cargo.toml` and this directory, bump `webrtc`,
and run `cone-fwd-stun-lossy` again.

If `webrtc` is bumped while the patch is kept, vendor the matching version and
apply the fix again. `[patch]` applies only when the versions match: check with
`cargo tree -i webrtc-ice` (the path must point here).

Draft upstream issue: `docs/upstream/webrtc-ice-stun-retransmit.md`.
