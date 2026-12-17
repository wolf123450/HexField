import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  PeerReconnector,
  reconnectDelay,
  isReconnectInitiator,
  RECONNECT_BASE_MS,
  RECONNECT_MAX_MS,
  RECONNECT_MAX_ATTEMPTS,
  type PeerReconnectDeps,
} from '@/utils/peerReconnect'

function makeDeps(overrides: Partial<PeerReconnectDeps> = {}) {
  const healthy = new Set<string>()
  const deps = {
    localUserId: () => 'alice',
    isHealthy: (peerId: string) => healthy.has(peerId),
    shouldReconnect: vi.fn(async (_peerId: string) => true),
    connect: vi.fn(async (_peerId: string) => {}),
    random: () => 0.5, // no jitter
    ...overrides,
  }
  return { deps, healthy }
}

/** Total wait before attempt `n` fires, without jitter. */
const untilAttempt = (n: number) => {
  let t = 0
  for (let i = 1; i <= n; i++) t += reconnectDelay(i, () => 0.5)
  return t
}

describe('reconnectDelay', () => {
  it('doubles from the base and caps at the max', () => {
    const mid = () => 0.5
    expect(reconnectDelay(1, mid)).toBe(RECONNECT_BASE_MS)
    expect(reconnectDelay(2, mid)).toBe(RECONNECT_BASE_MS * 2)
    expect(reconnectDelay(5, mid)).toBe(RECONNECT_BASE_MS * 16)
    expect(reconnectDelay(10, mid)).toBe(RECONNECT_MAX_MS)
  })

  it('jitters by at most 20 %', () => {
    expect(reconnectDelay(1, () => 0)).toBe(RECONNECT_BASE_MS * 0.8)
    expect(reconnectDelay(1, () => 1)).toBe(RECONNECT_BASE_MS * 1.2)
  })
})

describe('isReconnectInitiator', () => {
  it('lets only the lower user ID reconnect', () => {
    expect(isReconnectInitiator('alice', 'bob')).toBe(true)
    expect(isReconnectInitiator('bob', 'alice')).toBe(false)
  })
})

describe('PeerReconnector', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('re-offers after the first delay', async () => {
    const { deps } = makeDeps()
    const r = new PeerReconnector(deps)
    r.schedule('bob', 'disconnected')
    expect(r.isPending('bob')).toBe(true)
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_MS - 1)
    expect(deps.connect).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(deps.connect).toHaveBeenCalledWith('bob')
  })

  it('does nothing when the peer has the lower ID', async () => {
    const { deps } = makeDeps({ localUserId: () => 'zed' })
    const r = new PeerReconnector(deps)
    r.schedule('bob', 'disconnected')
    expect(r.isPending('bob')).toBe(false)
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_MS * 10)
    expect(deps.connect).not.toHaveBeenCalled()
  })

  it('does nothing before the local identity is known', () => {
    const { deps } = makeDeps({ localUserId: () => null })
    const r = new PeerReconnector(deps)
    r.schedule('bob', 'disconnected')
    expect(r.isPending('bob')).toBe(false)
  })

  it('ignores a second schedule while one is pending', async () => {
    const { deps } = makeDeps()
    const r = new PeerReconnector(deps)
    r.schedule('bob', 'disconnected')
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_MS / 2)
    r.schedule('bob', 'heartbeat timeout')
    await vi.advanceTimersByTimeAsync(RECONNECT_BASE_MS / 2)
    expect(deps.connect).toHaveBeenCalledTimes(1)
  })

  it('backs off between attempts and gives up after the last one', async () => {
    const { deps } = makeDeps()
    const r = new PeerReconnector(deps)
    r.schedule('bob', 'disconnected')
    await vi.advanceTimersByTimeAsync(untilAttempt(2))
    expect(deps.connect).toHaveBeenCalledTimes(2)
    expect(r.attemptOf('bob')).toBe(3)

    await vi.advanceTimersByTimeAsync(untilAttempt(RECONNECT_MAX_ATTEMPTS))
    expect(deps.connect).toHaveBeenCalledTimes(RECONNECT_MAX_ATTEMPTS)
    expect(r.isPending('bob')).toBe(false)

    // Gave up: further triggers are ignored until the peer connects again.
    r.schedule('bob', 'heartbeat timeout')
    expect(r.isPending('bob')).toBe(false)
    r.connected('bob')
    r.schedule('bob', 'disconnected')
    expect(r.isPending('bob')).toBe(true)
  })

  it('stops once the peer is connected', async () => {
    const { deps } = makeDeps()
    const r = new PeerReconnector(deps)
    r.schedule('bob', 'disconnected')
    await vi.advanceTimersByTimeAsync(untilAttempt(1))
    r.connected('bob')
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_MS * 10)
    expect(deps.connect).toHaveBeenCalledTimes(1)
  })

  it('skips the offer when the peer is healthy again by the time it fires', async () => {
    const { deps, healthy } = makeDeps()
    const r = new PeerReconnector(deps)
    r.schedule('bob', 'heartbeat timeout')
    healthy.add('bob')
    await vi.advanceTimersByTimeAsync(untilAttempt(1))
    expect(deps.connect).not.toHaveBeenCalled()
    expect(r.isPending('bob')).toBe(false)
  })

  it('drops a peer we no longer share a server with (kicked, banned, left)', async () => {
    const { deps } = makeDeps({ shouldReconnect: vi.fn(async () => false) })
    const r = new PeerReconnector(deps)
    r.schedule('bob', 'disconnected')
    await vi.advanceTimersByTimeAsync(untilAttempt(3))
    expect(deps.connect).not.toHaveBeenCalled()
    expect(r.isPending('bob')).toBe(false)
  })

  it('keeps retrying when an offer fails', async () => {
    const { deps } = makeDeps({ connect: vi.fn(async () => { throw new Error('no signaling route') }) })
    const r = new PeerReconnector(deps)
    r.schedule('bob', 'disconnected')
    await vi.advanceTimersByTimeAsync(untilAttempt(3))
    expect(deps.connect).toHaveBeenCalledTimes(3)
    expect(r.isPending('bob')).toBe(true)
  })

  it('stop() cancels everything until resume()', async () => {
    const { deps } = makeDeps()
    const r = new PeerReconnector(deps)
    r.schedule('bob', 'disconnected')
    r.stop()
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_MS * 10)
    expect(deps.connect).not.toHaveBeenCalled()
    r.schedule('bob', 'disconnected')
    expect(r.isPending('bob')).toBe(false)
    r.resume()
    r.schedule('bob', 'disconnected')
    expect(r.isPending('bob')).toBe(true)
  })
})
