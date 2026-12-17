/**
 * Peer reconnect wiring in networkStore (docs/network-compatibility-plan.md, step 4):
 *  - a disconnect, or a heartbeat timeout on a still-"connected" peer, makes
 *    the lower-ID side re-offer with backoff
 *  - the higher-ID side waits for the offer
 *  - peers we share no server with are not reconnected
 *  - disconnect() stops all reconnects
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { ServerMember } from '@/types/core'

vi.mock('@tauri-apps/api/core',  () => ({ invoke: vi.fn().mockResolvedValue([]) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }))

vi.mock('@/services/signalingService', () => ({
  signalingService: {
    init: vi.fn().mockResolvedValue(undefined), connect: vi.fn(), disconnect: vi.fn(), send: vi.fn(),
    disconnectExtra: vi.fn().mockResolvedValue(undefined),
  },
}))

vi.mock('@/services/webrtcService', () => ({
  WebRTCService: { isAvailable: vi.fn().mockReturnValue(true) },
  webrtcService: {
    init:          vi.fn(),
    createOffer:   vi.fn().mockResolvedValue(undefined),
    destroyAll:    vi.fn(),
    destroyPeer:   vi.fn(),
    setIceServers: vi.fn().mockResolvedValue(undefined),
    sendToPeer:    vi.fn().mockReturnValue(true),
    broadcast:     vi.fn(),
  },
}))

vi.mock('@/services/syncService', () => ({
  startSync:         vi.fn().mockResolvedValue(undefined),
  handleSyncMessage: vi.fn(),
  setSendFn:         vi.fn(),
}))

vi.mock('@/services/attachmentService', () => ({
  setRequestChunksFn:  vi.fn(),
  addSeeder:           vi.fn(),
  readChunkForSeeding: vi.fn(),
  receiveChunk:        vi.fn(),
}))

vi.mock('@/stores/identityStore', () => ({
  useIdentityStore: () => ({
    userId: 'user-bob', displayName: 'Bob', publicSignKey: 'pk-sign', publicDHKey: 'pk-dh',
    avatarDataUrl: null, bio: null, bannerColor: null, bannerDataUrl: null,
  }),
}))

vi.mock('@/utils/natDetection', () => ({
  detectNATType: vi.fn().mockResolvedValue('open'),
  querySTUN:     vi.fn().mockResolvedValue(null),
}))

type OnConnected = (userId: string, connectionType: 'lan' | 'direct' | 'relay' | null) => void
type OnDisconnected = (userId: string) => void

// 'user-bob' < 'user-zed': we initiate towards zed; 'user-amy' initiates towards us.
const HIGHER = 'user-zed'
const LOWER = 'user-amy'

async function setup() {
  const { useServersStore } = await import('@/stores/serversStore')
  const servers = useServersStore()
  servers.joinedServerIds = ['srv-1']
  servers.members = {
    'srv-1': {
      [HIGHER]: { userId: HIGHER } as ServerMember,
      [LOWER]: { userId: LOWER } as ServerMember,
    },
  }
  const { useNetworkStore } = await import('@/stores/networkStore')
  const store = useNetworkStore()
  await store.init('user-bob')
  const { webrtcService } = await import('@/services/webrtcService')
  const initCall = vi.mocked(webrtcService.init).mock.calls[0]
  const onConnected = initCall[2] as OnConnected
  const onDisconnected = initCall[3] as OnDisconnected
  return { store, servers, webrtcService, onConnected, onDisconnected }
}

const offersTo = async (peer: string) => {
  const { webrtcService } = await import('@/services/webrtcService')
  return vi.mocked(webrtcService.createOffer).mock.calls.filter(([to]) => to === peer).length
}

describe('peer reconnect', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.useFakeTimers()
  })
  afterEach(() => { vi.useRealTimers() })

  it('re-offers with backoff after a disconnect', async () => {
    const { onConnected, onDisconnected } = await setup()
    onConnected(HIGHER, 'direct')
    onDisconnected(HIGHER)
    await vi.advanceTimersByTimeAsync(2_500) // first attempt: ~2 s
    expect(await offersTo(HIGHER)).toBe(1)
    await vi.advanceTimersByTimeAsync(5_000) // second attempt: ~4 s later
    expect(await offersTo(HIGHER)).toBe(2)

    onConnected(HIGHER, 'direct')
    await vi.advanceTimersByTimeAsync(20_000) // within the heartbeat timeout of the new connection
    expect(await offersTo(HIGHER)).toBe(2)
  })

  it('leaves the reconnect to the lower-ID peer', async () => {
    const { onConnected, onDisconnected } = await setup()
    onConnected(LOWER, 'direct')
    onDisconnected(LOWER)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await offersTo(LOWER)).toBe(0)
  })

  it('re-offers when a connected peer goes silent past the heartbeat timeout', async () => {
    const { store, onConnected } = await setup()
    onConnected(HIGHER, 'direct')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await offersTo(HIGHER)).toBe(0) // heartbeat still fresh
    await vi.advanceTimersByTimeAsync(15_000) // 30 s tick > 25 s timeout, then ~2 s backoff
    expect(store.connectedPeers).toContain(HIGHER)
    expect(await offersTo(HIGHER)).toBe(1)
  })

  it('does not reconnect a peer we no longer share a server with', async () => {
    const { servers, onConnected, onDisconnected } = await setup()
    onConnected(HIGHER, 'direct')
    delete servers.members['srv-1'][HIGHER] // kicked
    onDisconnected(HIGHER)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await offersTo(HIGHER)).toBe(0)
  })

  it('stops reconnecting when the network is torn down', async () => {
    const { store, onConnected, onDisconnected } = await setup()
    onConnected(HIGHER, 'direct')
    onDisconnected(HIGHER)
    await store.disconnect()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await offersTo(HIGHER)).toBe(0)
  })
})
