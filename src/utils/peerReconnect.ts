/**
 * Peer reconnect with backoff (docs/network-compatibility-plan.md, step 4).
 *
 * When a peer's connection is lost (`webrtc_disconnected`) or goes silent
 * (heartbeat timeout), one side makes a fresh offer, then retries with
 * exponential backoff until the peer is back or the attempts run out. The
 * offer goes out through whichever signaling path is available (`signal_send`
 * tries the LAN route first, then the rendezvous server).
 *
 * Only the side with the lower user ID reconnects — the same rule as mDNS
 * auto-connect — so the two sides never send competing offers. ICE restarts
 * on a live PC are handled separately, in Rust (`webrtc_manager.rs`).
 */

export const RECONNECT_BASE_MS = 2_000
export const RECONNECT_MAX_MS = 60_000
/** 2 + 4 + 8 + 16 + 32 + 60 + 60 + 60 s ≈ 4 min of trying. */
export const RECONNECT_MAX_ATTEMPTS = 8

/** Delay before attempt `n` (1-based), with ±20 % jitter so peers don't sync up. */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(RECONNECT_BASE_MS * 2 ** (attempt - 1), RECONNECT_MAX_MS)
  return Math.round(base * (0.8 + 0.4 * random()))
}

/** True when this side, not the peer, makes the reconnect offer. */
export function isReconnectInitiator(localUserId: string, peerId: string): boolean {
  return localUserId < peerId
}

export interface PeerReconnectDeps {
  localUserId: () => string | null
  /** The peer is connected and its heartbeat is fresh. */
  isHealthy: (peerId: string) => boolean
  /** We still want this peer: it shares a server with us (not kicked or banned). */
  shouldReconnect: (peerId: string) => Promise<boolean>
  /** Make a fresh offer to the peer. */
  connect: (peerId: string) => Promise<void>
  log?: (message: string) => void
  random?: () => number
}

interface PendingReconnect {
  attempt: number
  timer: ReturnType<typeof setTimeout>
}

export class PeerReconnector {
  private readonly pending = new Map<string, PendingReconnect>()
  /** Peers whose attempts ran out; cleared when they connect again. */
  private readonly exhausted = new Set<string>()
  private enabled = true

  constructor(private readonly deps: PeerReconnectDeps) {}

  /** Start reconnecting to `peerId` unless that is already under way or not ours to do. */
  schedule(peerId: string, reason: string): void {
    if (!this.enabled || this.pending.has(peerId) || this.exhausted.has(peerId)) return
    const localId = this.deps.localUserId()
    if (!localId || !isReconnectInitiator(localId, peerId)) return
    this.deps.log?.(`reconnect to ${peerId} (${reason})`)
    this.arm(peerId, 1)
  }

  /** The peer connected: stop trying and forget earlier give-ups. */
  connected(peerId: string): void {
    this.cancel(peerId)
    this.exhausted.delete(peerId)
  }

  cancel(peerId: string): void {
    const p = this.pending.get(peerId)
    if (p) clearTimeout(p.timer)
    this.pending.delete(peerId)
  }

  /** Stop everything (network torn down); `resume()` re-enables scheduling. */
  stop(): void {
    this.enabled = false
    for (const p of this.pending.values()) clearTimeout(p.timer)
    this.pending.clear()
    this.exhausted.clear()
  }

  resume(): void {
    this.enabled = true
  }

  isPending(peerId: string): boolean {
    return this.pending.has(peerId)
  }

  attemptOf(peerId: string): number {
    return this.pending.get(peerId)?.attempt ?? 0
  }

  private arm(peerId: string, attempt: number): void {
    const timer = setTimeout(() => {
      this.fire(peerId, attempt).catch(e => this.deps.log?.(`reconnect to ${peerId} failed: ${String(e)}`))
    }, reconnectDelay(attempt, this.deps.random))
    this.pending.set(peerId, { attempt, timer })
  }

  private async fire(peerId: string, attempt: number): Promise<void> {
    if (this.pending.get(peerId)?.attempt !== attempt) return // cancelled or superseded
    if (this.deps.isHealthy(peerId)) {
      this.connected(peerId)
      return
    }
    if (!(await this.deps.shouldReconnect(peerId))) {
      this.cancel(peerId)
      return
    }
    // Arm the next attempt first, so a hung or failed offer still retries.
    if (attempt < RECONNECT_MAX_ATTEMPTS) {
      this.arm(peerId, attempt + 1)
    } else {
      this.pending.delete(peerId)
      this.exhausted.add(peerId)
      this.deps.log?.(`gave up reconnecting to ${peerId} after ${attempt} attempts`)
    }
    this.deps.log?.(`reconnect attempt ${attempt} to ${peerId}`)
    await this.deps.connect(peerId)
  }
}
