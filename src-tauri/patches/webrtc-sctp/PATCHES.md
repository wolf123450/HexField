# Local patch to webrtc-sctp

This directory is the crates.io release of `webrtc-sctp` **0.17.5**
(webrtc-rs/webrtc commit `ab3e6def610d04fbc5bfb1b8c8b9112af3ecb752`,
path `sctp/`), with two fixes applied. It is wired in by `[patch.crates-io]` in
`src-tauri/Cargo.toml`. The commit "bump webrtc 0.17.1 -> 0.17.5, vendor
webrtc-sctp 0.17.5 unmodified" holds the unmodified upstream copy, so
`git diff <that commit> -- src-tauri/patches/webrtc-sctp` shows the whole patch.

## The bug

`AssociationInternal::process_selective_ack` (`src/association/association_internal.rs`)
pops each chunk in `cumulative_tsn_ack_point + 1 ..= sack.cumulative_tsn_ack`
off the in-flight queue, then walks the gap ack blocks. Three early returns
can happen after chunks were already popped:

- `ErrInflightQueueTsnPop`: a TSN in the range is not at the front of the queue;
- `ErrTsnRequestNotExist`: a gap ack block names a TSN that is not in flight;
- `ErrInvalidSystemTime`: the wall clock stepped back between sending a chunk
  and its SACK, so the RTT sample fails.

`handle_sack` advances `cumulative_tsn_ack_point` only when
`process_selective_ack` returns `Ok`. After an early return the popped chunks
are gone but the ack point is stale, so every later SACK starts at a TSN that
is no longer in the queue and fails with `ErrInflightQueueTsnPop`. The
association never acknowledges data again: outbound bytes never drain and the
data channel is dead while ICE and DTLS stay up. The logs show one
`Invalid SystemTime` (or other error) and then `unable to be popped from
inflight queue TSN` on every SACK. The NAT lab reproduces it by stepping one
peer's wall clock back with libfaketime (`scripts/netlab/README.md`): the
unpatched crate stalls in 10/10 runs, this copy passes 10/10 (plan step 6a).

## The fix

`process_selective_ack` is split into two phases:

1. **Validate, no state change.** Reject the SACK (return the existing error,
   which `handle_inbound` logs and ignores) if:
   - the cumulative TSN ack is at or past `my_next_tsn` (acks data never sent);
   - a TSN in `ack point + 1 ..= cumulative TSN ack` is not in the in-flight
     queue, or the queue front is not `ack point + 1` (`pop` is front-only);
   - a gap ack block has `start > end`, or names a TSN that is not in the
     in-flight queue.
2. **Apply, cannot fail.** Pop and mark chunks as before. When the clock
   stepped back, the RTT sample for that chunk is skipped (logged at debug)
   instead of returning `ErrInvalidSystemTime`. This is the one behaviour
   change beyond "validate first".

Gap ack block offset 0 names the cumulative TSN ack itself, which RFC 4960
§3.3.4 rules out (a gap starts after the cumulative TSN). The upstream code
fails on it after popping; the patch skips offset 0 in both phases instead of
rejecting the whole SACK, so a peer that sends it does not stall us.

Reviewed and left unchanged: `process_fast_retransmission` can also return
`ErrTsnRequestNotExist` after changing `miss_indicator`s, but it does not pop
and runs after the ack point has been advanced, so it cannot desync the queue.
`inflight_queue.pop` has no other caller.

Unit tests for the bad-SACK cases are at the end of
`src/association/association_internal/association_internal_test.rs`.
Run them from this directory, with a target dir of its own:
`cargo test --lib association_internal`. The directory has no `Cargo.lock`; if
cargo picks dependencies that need a newer rustc, copy the `Cargo.lock` of the
crates.io package here for the run and delete it after. A plain `cargo test --lib` also shows
two failures in `fuzz_artifact_test`. They exist upstream too: those tests read
a `fuzz/artifacts` directory that the crates.io package does not ship.

## Second fix: delayed SACK never sent (spurious T3-rtx timeouts)

### The bug

`AckTimer::start` (`src/timer/ack_timer.rs`) does nothing while `close_tx` is
`Some`. Only `stop()` clears it; the timer task does not clear it when it
fires. The receiver delays a SACK (`AckState::Delay`, 200 ms `ACK_INTERVAL`)
for a single DATA packet and starts this timer. After the first delayed SACK
the timer stays "running", so the next `start()` returns `false` and no timer
is armed. That SACK is only sent when another DATA chunk arrives (the second
packet triggers an immediate SACK, which calls `stop()`). With one message at
a time (chat, pings) every second message is not acknowledged: the sender's
T3-rtx timer fires (RTO >= 1 s), cuts `cwnd` to one MTU, retransmits, and the
retransmission is acknowledged. Karn's rule then skips the RTT sample, so the
RTO is computed from very few samples.

NAT lab, `delay 100ms` (RTT about 400 ms, no loss), 30 pings 500 ms apart,
`--trace-deps`: the unpatched crate logs 14 T3-rtx timeouts on the joiner and
13 on the host, with 2 RTT samples; this copy logs 0 and 0, with 29 samples
(plan step 6a has the full numbers).

A second, rarer race is in both timers: the task can fire, then wait for the
observer (association) lock while the lock holder calls `stop()` and
`start()` (R3 restart of T3-rtx on a SACK). The stale task then still calls
the observer: a spurious retransmission timeout. In `RtxTimer` the failure
branch can also clear the new timer's `close_tx`.

### The fix

- `AckTimer::close_tx` is an `Arc<std::sync::Mutex<Option<Sender>>>` shared
  with the timer task. When the timer fires, the task clears it, so the next
  `start()` arms a new timer.
- Both timer tasks check, after they get the observer lock, whether their
  close channel is disconnected (`try_recv()` returns `Disconnected` after
  `stop()`). If so, the timeout is stale and the observer is not called.

Unit tests (all three fail on the unpatched code): `test_ack_timer_restarts_after_timeout`,
`test_ack_timer_stop_while_waiting_for_observer` and
`test_rtx_timer_stale_timeout_after_restart` in `src/timer/timer_test.rs`.

## Dropping the patch

When an upstream `webrtc-sctp` release contains equivalent fixes for both bugs
(0.17.5, the last release checked, contains neither):

1. Delete the `[patch.crates-io]` block from `src-tauri/Cargo.toml`.
2. Delete `src-tauri/patches/webrtc-sctp/`.
3. Bump `webrtc` (and so `webrtc-sctp`) and run `cargo update -p webrtc-sctp`.
4. Re-run the NAT lab loss rows (`scripts/netlab/`, plan step 6a).

If `webrtc` is bumped while the patch is kept, re-vendor the matching
`webrtc-sctp` version and re-apply the fix: `[patch]` only applies when the
versions match, and cargo prints `Patch webrtc-sctp ... was not used` otherwise.
Check with `cargo tree -i webrtc-sctp` (the path must point here).

To re-vendor: save `git diff <vendor commit> HEAD -- src-tauri/patches/webrtc-sctp`,
replace the directory with the new release, commit that, then apply the diff.
For 0.17.5 only the bad-SACK tests needed a manual append (upstream added tests
at the same place) and `mtu: 0,` in their `Config`. Result: 154 tests pass, plus
the same 2 `fuzz_artifact_test` failures.

Draft upstream issue and PR text: `docs/upstream/webrtc-sctp-sack.md`.
