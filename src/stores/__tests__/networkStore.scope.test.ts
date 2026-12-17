/**
 * Receive-side scoping in networkStore:
 *  - typing indicators count only from members of the channel's server
 *  - attachments are offered and served only to peers who share a server
 *    where the file is in use (spec 12); malformed hashes are ignored
 *  - inbound chunks are written only for a download we started
 *  - live edits are opened from their envelopes before authorization (spec 08 §4.2)
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const HASH_HEX = 'cd'.repeat(32)
const HASH     = `blake3:${HASH_HEX}`
const AVATAR   = 'ef'.repeat(32)

const invokeMock = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core',  () => ({ invoke: invokeMock }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }))

vi.mock('@/services/signalingService', () => ({
  signalingService: { init: vi.fn().mockResolvedValue(undefined), connect: vi.fn(), disconnect: vi.fn(), send: vi.fn() },
}))

vi.mock('@/services/webrtcService', () => ({
  WebRTCService: { isAvailable: vi.fn().mockReturnValue(true) },
  webrtcService: {
    init:           vi.fn(),
    destroyAll:     vi.fn(),
    destroyPeer:    vi.fn(),
    setIceServers:  vi.fn().mockResolvedValue(undefined),
    sendToPeer:     vi.fn().mockReturnValue(true),
    broadcast:      vi.fn(),
    broadcastWhere: vi.fn(),
  },
}))

vi.mock('@/services/syncService', () => ({
  startSync:         vi.fn().mockResolvedValue(undefined),
  handleSyncMessage: vi.fn(),
  setSendFn:         vi.fn(),
}))

const attachmentMock = vi.hoisted(() => ({
  setRequestChunksFn:  vi.fn(),
  addSeeder:           vi.fn(),
  readChunkForSeeding: vi.fn(),
  receiveChunk:        vi.fn(),
  isDownloading:       vi.fn(),
}))
vi.mock('@/services/attachmentService', () => attachmentMock)

vi.mock('@/utils/natDetection', () => ({
  detectNATType: vi.fn().mockResolvedValue('open'),
  querySTUN:     vi.fn().mockResolvedValue(null),
}))

// srv-1: alice (us) + bob. srv-2 is not joined by us; mallory is only there.
const serversMock = vi.hoisted(() => ({
  joinedServerIds: ['srv-1'],
  members: {
    'srv-1': { 'user-alice': {}, 'user-bob': {} },
    'srv-2': { 'user-mallory': {} },
  } as Record<string, Record<string, unknown>>,
  servers: {},
  isServerMember: async (serverId: string, userId: string) => Boolean(serversMock.members[serverId]?.[userId]),
  ensureMembers:  async (serverId: string) => serversMock.members[serverId] ?? {},
  fetchMembers:   vi.fn(),
  updateMemberStatus: vi.fn(),
}))
vi.mock('@/stores/serversStore', () => ({ useServersStore: () => serversMock }))

vi.mock('@/stores/channelsStore', () => ({
  useChannelsStore: () => ({ channels: { 'srv-1': [{ id: 'ch-1' }], 'srv-2': [{ id: 'ch-2' }] } }),
}))

vi.mock('@/stores/identityStore', () => ({
  useIdentityStore: () => ({ userId: 'user-alice', avatarHash: AVATAR, bannerHash: null }),
}))

const messagesMock = vi.hoisted(() => ({
  openEditMutation: vi.fn(),
  applyMutation:    vi.fn(),
}))
vi.mock('@/stores/messagesStore', () => ({ useMessagesStore: () => messagesMock }))

const authMock = vi.hoisted(() => ({
  authorizeMutation:        vi.fn(),
  wireToUnverifiedMutation: vi.fn((raw: Record<string, unknown>) => raw),
}))
vi.mock('@/services/mutationAuth', () => authMock)

type OnData = (userId: string, data: unknown) => void

async function setup() {
  const { useNetworkStore } = await import('@/stores/networkStore')
  const store = useNetworkStore()
  await store.init('user-alice')
  const { webrtcService } = await import('@/services/webrtcService')
  const onData = vi.mocked(webrtcService.init).mock.calls[0][1] as OnData
  const onConnected = vi.mocked(webrtcService.init).mock.calls[0][2] as (u: string, t: string) => void
  onConnected('user-bob', 'direct')
  onConnected('user-mallory', 'direct')
  await flush()
  vi.mocked(webrtcService.sendToPeer).mockClear()
  return { store, webrtcService, onData }
}

const flush = () => new Promise(r => setTimeout(r, 30))

function sentOfType(webrtcService: { sendToPeer: unknown }, type: string) {
  return vi.mocked(webrtcService.sendToPeer as (to: string, msg: unknown) => boolean).mock.calls
    .filter(([, msg]) => (msg as { type?: string })?.type === type)
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  invokeMock.mockImplementation(async (cmd: string, args?: { contentHash?: string }) => {
    if (cmd === 'attachment_server_ids') return args?.contentHash === HASH_HEX ? ['srv-1'] : []
    if (cmd === 'has_attachment') return true
    return undefined
  })
  attachmentMock.readChunkForSeeding.mockResolvedValue([1, 2, 3])
  attachmentMock.isDownloading.mockReturnValue(true)
})

describe('typing indicators', () => {
  it('counts typing from a member of the channel\'s server', async () => {
    const { store, onData } = await setup()
    onData('user-bob', { type: 'typing_start', channelId: 'ch-1' })
    await flush()
    expect(store.getTypingUsers('ch-1')).toEqual(['user-bob'])
  })

  it('drops typing from a peer outside the channel\'s server', async () => {
    const { store, onData } = await setup()
    onData('user-mallory', { type: 'typing_start', channelId: 'ch-1' })
    await flush()
    expect(store.getTypingUsers('ch-1')).toEqual([])
  })

  it('drops typing for a channel of a server we did not join, or an unknown channel', async () => {
    const { store, onData } = await setup()
    onData('user-mallory', { type: 'typing_start', channelId: 'ch-2' })
    onData('user-bob', { type: 'typing_start', channelId: 'ch-unknown' })
    await flush()
    expect(store.getTypingUsers('ch-2')).toEqual([])
    expect(store.getTypingUsers('ch-unknown')).toEqual([])
  })
})

describe('attachment seeding scope', () => {
  it('offers a file to a peer who shares a server where it is posted', async () => {
    const { webrtcService, onData } = await setup()
    onData('user-bob', { type: 'attachment_want', contentHash: HASH, messageId: 'm1' })
    await flush()
    expect(sentOfType(webrtcService, 'attachment_have')).toEqual([['user-bob', { type: 'attachment_have', contentHash: HASH }]])
  })

  it('does not offer a file to a peer who shares no server where it is in use', async () => {
    const { webrtcService, onData } = await setup()
    onData('user-mallory', { type: 'attachment_want', contentHash: HASH, messageId: 'm1' })
    await flush()
    expect(sentOfType(webrtcService, 'attachment_have')).toHaveLength(0)
  })

  it('does not offer a file that no server uses, even to a fellow member', async () => {
    const { webrtcService, onData } = await setup()
    onData('user-bob', { type: 'attachment_want', contentHash: 'blake3:' + '12'.repeat(32), messageId: '' })
    await flush()
    expect(sentOfType(webrtcService, 'attachment_have')).toHaveLength(0)
  })

  it('offers our own avatar to a member of any server we joined', async () => {
    const { webrtcService, onData } = await setup()
    onData('user-bob', { type: 'attachment_want', contentHash: AVATAR, messageId: '' })
    onData('user-mallory', { type: 'attachment_want', contentHash: AVATAR, messageId: '' })
    await flush()
    expect(sentOfType(webrtcService, 'attachment_have').map(([to]) => to)).toEqual(['user-bob'])
  })

  it('serves chunks to a peer in scope and skips invalid indices', async () => {
    const { webrtcService, onData } = await setup()
    onData('user-bob', { type: 'attachment_chunk_request', contentHash: HASH, chunkIndices: [0, -1, 1.5, 2] })
    await flush()
    expect(sentOfType(webrtcService, 'attachment_chunk').map(([, m]) => (m as { chunkIndex: number }).chunkIndex)).toEqual([0, 2])
  })

  it('refuses chunks to a peer out of scope', async () => {
    const { webrtcService, onData } = await setup()
    onData('user-mallory', { type: 'attachment_chunk_request', contentHash: HASH, chunkIndices: [0] })
    await flush()
    expect(sentOfType(webrtcService, 'attachment_chunk')).toHaveLength(0)
    expect(attachmentMock.readChunkForSeeding).not.toHaveBeenCalled()
  })

  it('ignores malformed hashes without touching the disk', async () => {
    const { webrtcService, onData } = await setup()
    for (const contentHash of ['blake3:../../etc/passwd', 'blake3:' + 'CD'.repeat(32), 'abc', 42]) {
      onData('user-bob', { type: 'attachment_want', contentHash, messageId: '' })
      onData('user-bob', { type: 'attachment_chunk_request', contentHash, chunkIndices: [0] })
      onData('user-bob', { type: 'attachment_have', contentHash })
      onData('user-bob', { type: 'attachment_chunk', contentHash, chunkIndex: 0, data: [1] })
    }
    await flush()
    expect(invokeMock).not.toHaveBeenCalledWith('has_attachment', expect.anything())
    expect(invokeMock).not.toHaveBeenCalledWith('attachment_server_ids', expect.anything())
    expect(attachmentMock.addSeeder).not.toHaveBeenCalled()
    expect(attachmentMock.receiveChunk).not.toHaveBeenCalled()
    expect(sentOfType(webrtcService, 'attachment_chunk')).toHaveLength(0)
  })
})

describe('inbound chunks', () => {
  it('writes a chunk of a download we started', async () => {
    const { onData } = await setup()
    onData('user-bob', { type: 'attachment_chunk', contentHash: HASH, chunkIndex: 0, data: [1, 2] })
    await flush()
    expect(attachmentMock.receiveChunk).toHaveBeenCalledWith(HASH_HEX, 0, [1, 2], 0)
  })

  it('drops an unsolicited chunk', async () => {
    attachmentMock.isDownloading.mockReturnValue(false)
    const { onData } = await setup()
    onData('user-bob', { type: 'attachment_chunk', contentHash: HASH, chunkIndex: 0, data: [1, 2] })
    await flush()
    expect(attachmentMock.receiveChunk).not.toHaveBeenCalled()
  })
})

describe('encrypted edits', () => {
  const raw = {
    id: 'mut-e', type: 'edit', targetId: 'msg-1', channelId: 'ch-1', authorId: 'user-bob',
    logicalTs: '1-000000', createdAt: '2026-01-01T00:00:00Z',
  }

  it('opens the envelope, then authorizes and applies the restored mutation', async () => {
    const opened = { ...raw, newContent: 'hidden', sig: 'sig' }
    messagesMock.openEditMutation.mockResolvedValue(opened)
    authMock.authorizeMutation.mockResolvedValue({ ok: true, mutation: { ...opened, verified: true } })
    const { onData } = await setup()
    onData('user-bob', { type: 'mutation', serverId: 'srv-1', mutation: raw, envelopes: ['env'] })
    await flush()
    expect(messagesMock.openEditMutation).toHaveBeenCalledWith('srv-1', raw, ['env'])
    expect(authMock.authorizeMutation).toHaveBeenCalledWith(opened, { senderId: 'user-bob', serverId: 'srv-1' })
    expect(messagesMock.applyMutation).toHaveBeenCalledWith({ ...opened, verified: true })
  })

  it('drops an edit whose envelope does not open', async () => {
    messagesMock.openEditMutation.mockResolvedValue(null)
    const { onData } = await setup()
    onData('user-bob', { type: 'mutation', serverId: 'srv-1', mutation: { ...raw, newContent: 'plain', sig: 'x' } })
    await flush()
    expect(authMock.authorizeMutation).not.toHaveBeenCalled()
    expect(messagesMock.applyMutation).not.toHaveBeenCalled()
  })

  it('non-edit mutations skip the envelope step', async () => {
    authMock.authorizeMutation.mockResolvedValue({ ok: false, reason: 'test' })
    const { onData } = await setup()
    onData('user-bob', { type: 'mutation', serverId: 'srv-1', mutation: { ...raw, type: 'delete' } })
    await flush()
    expect(messagesMock.openEditMutation).not.toHaveBeenCalled()
    expect(authMock.authorizeMutation).toHaveBeenCalled()
  })
})
