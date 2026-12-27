/**
 * Relay policy in networkStore (docs/network-compatibility-plan.md, step 3c):
 *  - the connection type from `webrtc_connected` is tracked per peer
 *  - full attachments never travel over a relayed connection
 *    (no `attachment_have` to, no seeding from, no chunks served to relayed peers)
 *  - relayed peers get a slower heartbeat
 *  - a path change on an open connection updates the type and restores media
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

// The attachment is in use in srv-1, which both peers share (seeding scope, spec 12).
vi.mock('@tauri-apps/api/core',  () => ({
  invoke: vi.fn(async (cmd: string) => (cmd === 'attachment_server_ids' ? ['srv-1'] : true)),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }))

vi.mock('@/services/signalingService', () => ({
  signalingService: { init: vi.fn().mockResolvedValue(undefined), connect: vi.fn(), disconnect: vi.fn(), disconnectExtra: vi.fn().mockResolvedValue(undefined), send: vi.fn() },
}))

vi.mock('@/services/webrtcService', () => ({
  WebRTCService: { isAvailable: vi.fn().mockReturnValue(true) },
  webrtcService: {
    init:          vi.fn(),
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
  readChunkForSeeding: vi.fn().mockResolvedValue([1, 2, 3]),
  receiveChunk:        vi.fn(),
}))

vi.mock('@/stores/identityStore', () => ({
  useIdentityStore: () => ({
    userId: 'user-alice', displayName: 'Alice', publicSignKey: 'pk-sign', publicDHKey: 'pk-dh',
    avatarDataUrl: null, bio: null, bannerColor: null, bannerDataUrl: null,
  }),
}))

vi.mock('@/stores/serversStore', () => ({
  useServersStore: () => ({
    joinedServerIds: ['srv-1'],
    members:         {},
    servers:         {},
    isServerMember:  vi.fn().mockResolvedValue(true),
    ensureMembers:   vi.fn().mockResolvedValue({}),
    fetchMembers:    vi.fn(),
    updateMemberStatus: vi.fn(),
  }),
}))

const HASH = 'blake3:' + 'ab'.repeat(32)

vi.mock('@/utils/natDetection', () => ({
  detectNATType: vi.fn().mockResolvedValue('open'),
  querySTUN:     vi.fn().mockResolvedValue(null),
}))

type OnConnected = (userId: string, connectionType: 'lan' | 'direct' | 'relay' | null) => void
type OnData = (userId: string, data: unknown) => void

async function setup() {
  const { useNetworkStore } = await import('@/stores/networkStore')
  const store = useNetworkStore()
  await store.init('user-alice')
  const { webrtcService } = await import('@/services/webrtcService')
  const initCall = vi.mocked(webrtcService.init).mock.calls[0]
  const onData = initCall[1] as OnData
  const onConnected = initCall[2] as OnConnected
  return { store, webrtcService, onData, onConnected }
}

const flush = () => new Promise(r => setTimeout(r, 300))

describe('relay policy', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('tracks the connection type per peer', async () => {
    const { store, onConnected } = await setup()
    onConnected('peer-relay', 'relay')
    onConnected('peer-direct', 'direct')
    expect(store.isRelayed('peer-relay')).toBe(true)
    expect(store.isRelayed('peer-direct')).toBe(false)
    expect(store.peerConnectionTypes['peer-direct']).toBe('direct')
  })

  it('a reconnect with a direct path clears the relayed flag', async () => {
    const { store, onConnected } = await setup()
    onConnected('peer-x', 'relay')
    onConnected('peer-x', 'direct')
    expect(store.isRelayed('peer-x')).toBe(false)
  })

  it('does not serve attachment chunks to a relayed peer', async () => {
    const { webrtcService, onData, onConnected } = await setup()
    onConnected('peer-relay', 'relay')
    vi.mocked(webrtcService.sendToPeer).mockClear()
    onData('peer-relay', { type: 'attachment_chunk_request', contentHash: HASH, chunkIndices: [0] })
    await flush()
    const chunkSends = vi.mocked(webrtcService.sendToPeer).mock.calls
      .filter(([, msg]) => (msg as { type?: string })?.type === 'attachment_chunk')
    expect(chunkSends).toHaveLength(0)
  })

  it('serves attachment chunks to a direct peer', async () => {
    const { webrtcService, onData, onConnected } = await setup()
    onConnected('peer-direct', 'direct')
    vi.mocked(webrtcService.sendToPeer).mockClear()
    onData('peer-direct', { type: 'attachment_chunk_request', contentHash: HASH, chunkIndices: [0] })
    await flush()
    const chunkSends = vi.mocked(webrtcService.sendToPeer).mock.calls
      .filter(([, msg]) => (msg as { type?: string })?.type === 'attachment_chunk')
    expect(chunkSends).toHaveLength(1)
  })

  it('ignores attachment_have and attachment_want from a relayed peer', async () => {
    const { webrtcService, onData, onConnected } = await setup()
    const attachmentService = await import('@/services/attachmentService')
    onConnected('peer-relay', 'relay')
    vi.mocked(webrtcService.sendToPeer).mockClear()
    onData('peer-relay', { type: 'attachment_have', contentHash: HASH })
    onData('peer-relay', { type: 'attachment_want', contentHash: HASH, messageId: 'm1' })
    await flush()
    expect(attachmentService.addSeeder).not.toHaveBeenCalled()
    const haveSends = vi.mocked(webrtcService.sendToPeer).mock.calls
      .filter(([, msg]) => (msg as { type?: string })?.type === 'attachment_have')
    expect(haveSends).toHaveLength(0)
  })
})

describe('path change on an open connection', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  async function setupChange(inVoice: boolean) {
    const base = await setup()
    const { invoke } = await import('@tauri-apps/api/core')
    const { useVoiceStore } = await import('@/stores/voiceStore')
    if (inVoice) {
      useVoiceStore().session = { channelId: 'ch-1', serverId: 'srv-1' } as ReturnType<typeof useVoiceStore>['session']
    }
    const onChange = vi.mocked(base.webrtcService.init).mock.calls[0][4] as OnConnected
    const connect = async (type: 'direct' | 'relay') => {
      base.onConnected('peer-x', type)
      await flush()
      vi.mocked(invoke).mockClear()
      vi.mocked(base.webrtcService.sendToPeer).mockClear()
      vi.mocked((await import('@/services/syncService')).startSync).mockClear()
    }
    const ensured = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'webrtc_ensure_tracks')
    return { ...base, onChange, connect, ensured }
  }

  it('marks the peer as relayed, without the on-connect gossip and sync', async () => {
    const { store, webrtcService, onChange, connect, ensured } = await setupChange(true)
    await connect('direct')
    onChange('peer-x', 'relay')
    expect(store.isRelayed('peer-x')).toBe(true)
    await flush()
    expect(ensured()).toHaveLength(0)
    expect(webrtcService.sendToPeer).not.toHaveBeenCalled()
    expect((await import('@/services/syncService')).startSync).not.toHaveBeenCalled()
  })

  it('adds the local tracks again when the path is direct again', async () => {
    const { store, onChange, connect, ensured } = await setupChange(true)
    await connect('relay')
    onChange('peer-x', 'direct')
    expect(store.isRelayed('peer-x')).toBe(false)
    await flush()
    expect(ensured()).toEqual([['webrtc_ensure_tracks', { peerId: 'peer-x' }]])
  })

  it('adds no tracks outside a voice session', async () => {
    const { onChange, connect, ensured } = await setupChange(false)
    await connect('relay')
    onChange('peer-x', 'lan')
    await flush()
    expect(ensured()).toHaveLength(0)
  })

  it('ignores a change for a peer that is gone', async () => {
    const { store, onChange } = await setupChange(true)
    onChange('peer-gone', 'relay')
    expect(store.peerConnectionTypes['peer-gone']).toBeUndefined()
  })
})

describe('heartbeat for relayed peers', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.useFakeTimers()
  })
  afterEach(() => { vi.useRealTimers() })

  it('sends presence to relayed peers every third tick only', async () => {
    const { webrtcService, onConnected } = await setup()
    onConnected('peer-relay', 'relay')
    onConnected('peer-direct', 'direct')
    // Let the on-connect presence gossip settle before counting heartbeats.
    await vi.advanceTimersByTimeAsync(1)
    vi.mocked(webrtcService.sendToPeer).mockClear()

    await vi.advanceTimersByTimeAsync(30_000) // three heartbeat ticks

    const presenceTo = (peer: string) => vi.mocked(webrtcService.sendToPeer).mock.calls
      .filter(([to, msg]) => to === peer && (msg as { type?: string })?.type === 'presence_update').length
    expect(presenceTo('peer-direct')).toBe(3)
    expect(presenceTo('peer-relay')).toBe(1)
  })
})
