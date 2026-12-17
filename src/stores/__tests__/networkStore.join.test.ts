/**
 * Host side of the open-mode join request (`server_join_request`): the joiner
 * is admitted through `serversStore.admitMember`, which refuses a key change
 * for a known user ID; the manifest carries the signed admission (spec 11 §4.1).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@tauri-apps/api/core',  () => ({ invoke: vi.fn().mockResolvedValue(true) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }))

vi.mock('@/services/signalingService', () => ({
  signalingService: { init: vi.fn().mockResolvedValue(undefined), connect: vi.fn(), disconnect: vi.fn(), send: vi.fn() },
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
  startSync: vi.fn().mockResolvedValue(undefined), handleSyncMessage: vi.fn(), setSendFn: vi.fn(),
}))

vi.mock('@/services/attachmentService', () => ({
  setRequestChunksFn: vi.fn(), addSeeder: vi.fn(), readChunkForSeeding: vi.fn(), receiveChunk: vi.fn(),
}))

vi.mock('@/stores/identityStore', () => ({
  useIdentityStore: () => ({
    userId: 'user-host', displayName: 'Host', publicSignKey: 'pk-host', publicDHKey: 'dh-host',
    avatarDataUrl: null, bio: null, bannerColor: null, bannerDataUrl: null,
  }),
}))

vi.mock('@/utils/natDetection', () => ({
  detectNATType: vi.fn().mockResolvedValue('open'),
  querySTUN:     vi.fn().mockResolvedValue(null),
}))

const ADMISSION = { v: 1, serverId: 'srv-1', userId: 'user-joiner', sig: 'sig' }
const serversMock = vi.hoisted(() => ({
  servers: {} as Record<string, unknown>,
  members: {} as Record<string, unknown>,
  joinedServerIds: [] as string[],
  validateInviteToken: vi.fn(),
  admitMember: vi.fn(),
  upsertMember: vi.fn(),
  queueJoinRequest: vi.fn(),
}))
vi.mock('@/stores/serversStore', () => ({ useServersStore: () => serversMock }))
vi.mock('@/stores/channelsStore', () => ({ useChannelsStore: () => ({ channels: { 'srv-1': [] } }) }))

type OnData = (userId: string, data: unknown) => void
// Wait for the host's reply to the joiner (manifest or denial) instead of a fixed
// sleep: under full-suite load the handler's dynamic imports can take > 10 ms.
const replied = (sendToPeer: ReturnType<typeof vi.fn>) =>
  vi.waitFor(() => expect(sendToPeer).toHaveBeenCalledWith('user-joiner', expect.anything()), { timeout: 5000 })

async function setup() {
  const { useNetworkStore } = await import('@/stores/networkStore')
  await useNetworkStore().init('user-host')
  const { webrtcService } = await import('@/services/webrtcService')
  const onData = vi.mocked(webrtcService.init).mock.calls[0][1] as OnData
  return { onData, sendToPeer: vi.mocked(webrtcService.sendToPeer) }
}

const request = {
  type: 'server_join_request', inviteToken: 'tok', serverId: 'srv-1',
  displayName: 'Joiner', publicSignKey: 'pk-joiner', publicDHKey: 'dh-joiner',
}

describe('server_join_request (open mode)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    serversMock.servers = { 'srv-1': { id: 'srv-1', name: 'S', ownerId: 'user-host', accessMode: 'open' } }
    serversMock.validateInviteToken.mockResolvedValue('ok')
    serversMock.admitMember.mockResolvedValue({ ok: true, admission: ADMISSION })
  })

  it('admits the joiner with the keys it sent and returns the admission in the manifest', async () => {
    const { onData, sendToPeer } = await setup()
    onData('user-joiner', request)
    await replied(sendToPeer)

    expect(serversMock.admitMember).toHaveBeenCalledWith({
      userId: 'user-joiner', serverId: 'srv-1', displayName: 'Joiner',
      publicSignKey: 'pk-joiner', publicDHKey: 'dh-joiner',
    })
    // never a raw upsert with whatever keys the joiner sent
    expect(serversMock.upsertMember).not.toHaveBeenCalled()
    expect(sendToPeer).toHaveBeenCalledWith('user-joiner', expect.objectContaining({
      type: 'server_manifest',
      manifest: expect.objectContaining({ admission: ADMISSION }),
    }))
  })

  it('denies a join whose keys conflict with the known keys of that user ID, and sends no manifest', async () => {
    serversMock.admitMember.mockResolvedValue({ ok: false, reason: 'key_conflict' })
    const { onData, sendToPeer } = await setup()
    onData('user-joiner', { ...request, publicSignKey: 'pk-impostor' })
    await replied(sendToPeer)

    expect(sendToPeer).toHaveBeenCalledWith('user-joiner', expect.objectContaining({
      type: 'server_join_denied', reason: 'key_conflict',
    }))
    expect(sendToPeer).not.toHaveBeenCalledWith('user-joiner', expect.objectContaining({ type: 'server_manifest' }))
  })

  it('an invalid invite token never reaches admitMember', async () => {
    serversMock.validateInviteToken.mockResolvedValue('not_found')
    const { onData, sendToPeer } = await setup()
    onData('user-joiner', request)
    await replied(sendToPeer)

    expect(serversMock.admitMember).not.toHaveBeenCalled()
    expect(sendToPeer).toHaveBeenCalledWith('user-joiner', expect.objectContaining({ type: 'server_join_denied', reason: 'not_found' }))
  })
})
