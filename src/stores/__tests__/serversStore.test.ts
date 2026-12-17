import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { Server, ServerMember } from '@/types/core'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

// Mutations are signed at creation (spec 08 §5) — stub the signer.
vi.mock('@/services/cryptoService', () => ({
  cryptoService: {
    signJson: vi.fn((p: Record<string, unknown>) => ({ ...p, __sig: 'test-sig', __pub: 'test-pub' })),
    // Accepts exactly the stub signature, for the key the caller trusts
    verifyJsonSignature: vi.fn((m: Record<string, unknown>) => (m.__sig === 'test-sig' ? m.__pub : null)),
  },
}))

// createMemberJoinMutation (joinFromManifest) applies and broadcasts the join
const mockApplyMutation = vi.fn().mockResolvedValue(undefined)
vi.mock('@/stores/messagesStore', () => ({
  useMessagesStore: () => ({ applyMutation: mockApplyMutation }),
}))
const mockBroadcast = vi.fn()
vi.mock('@/stores/networkStore', () => ({
  useNetworkStore: () => ({ broadcast: mockBroadcast, sendToPeer: vi.fn() }),
}))

// identityStore is dynamically imported inside createServer — stub it out
vi.mock('@/stores/identityStore', () => ({
  useIdentityStore: () => ({
    userId:       'user-alice',
    displayName:  'Alice',
    publicSignKey: 'sign-alice',
    publicDHKey:   'dh-alice',
    avatarDataUrl: null,
  }),
}))

// channelsStore is dynamically imported inside leaveServer
vi.mock('@/stores/channelsStore', () => ({
  useChannelsStore: () => ({ channels: {}, loadChannels: vi.fn().mockResolvedValue(undefined) }),
}))

// ── Helpers ────────────────────────────────────────────────────────────────────

function makeServer(id = 's-1'): Server {
  return {
    id,
    name:        'Test Server',
    ownerId:     'user-alice',
    memberCount: 1,
    createdAt:   '2025-01-01T00:00:00.000Z',
    customEmoji: [],
  }
}

function makeMemberPayload(overrides: Partial<ServerMember & { avatarHash?: string }> = {}) {
  return {
    userId:        'user-bob',
    serverId:      's-1',
    displayName:   'Bob',
    publicSignKey: 'sign-pub-bob',
    publicDHKey:   'dh-pub-bob',
    roles:         ['member'] as string[],
    joinedAt:      '2025-01-01T00:00:00.000Z',
    onlineStatus:  'online' as const,
    ...overrides,
  }
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('serversStore.upsertMember', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('silently rejects upsert for an unknown serverId', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()

    // No server seeded — the guard should prevent any action
    await store.upsertMember(makeMemberPayload())

    expect(invoke).not.toHaveBeenCalled()
    expect(store.members['s-1']).toBeUndefined()
  })

  it('adds member to reactive state after DB upsert', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()

    // Seed the server so the guard passes
    store.servers['s-1'] = makeServer()
    vi.mocked(invoke).mockResolvedValue(undefined)

    await store.upsertMember(makeMemberPayload({ displayName: 'Bob' }))

    expect(invoke).toHaveBeenCalledWith('db_upsert_member', expect.anything())
    expect(store.members['s-1']?.['user-bob']).toMatchObject({
      userId:      'user-bob',
      displayName: 'Bob',
    })
  })

  it('applies incoming avatarHash to the reactive entry', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()

    store.servers['s-1'] = makeServer()
    vi.mocked(invoke).mockResolvedValue(undefined)

    await store.upsertMember(makeMemberPayload({ avatarHash: 'abc123' }))

    expect(store.members['s-1']?.['user-bob']?.avatarHash).toBe('abc123')
  })

  it('preserves existing avatarHash when caller omits it', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()

    store.servers['s-1'] = makeServer()
    vi.mocked(invoke).mockResolvedValue(undefined)

    // First upsert sets the avatar hash
    await store.upsertMember(makeMemberPayload({ avatarHash: 'hash-original' }))
    expect(store.members['s-1']?.['user-bob']?.avatarHash).toBe('hash-original')

    // Second upsert (e.g. name change) does not supply avatarHash
    await store.upsertMember(makeMemberPayload({ displayName: 'Bobby' }))

    // Hash must be preserved
    expect(store.members['s-1']?.['user-bob']?.avatarHash).toBe('hash-original')
    expect(store.members['s-1']?.['user-bob']?.displayName).toBe('Bobby')
  })

  it('a newer upsert can overwrite avatarHash with a new value', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()

    store.servers['s-1'] = makeServer()
    vi.mocked(invoke).mockResolvedValue(undefined)

    await store.upsertMember(makeMemberPayload({ avatarHash: 'hash-old' }))
    await store.upsertMember(makeMemberPayload({ avatarHash: 'hash-new' }))

    expect(store.members['s-1']?.['user-bob']?.avatarHash).toBe('hash-new')
  })
})

// ── createServer ───────────────────────────────────────────────────────────────

describe('serversStore.createServer', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('writes to DB and populates reactive servers map', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()
    vi.mocked(invoke).mockResolvedValue(undefined)

    const server = await store.createServer('My Test Server')

    // DB commands were called
    expect(invoke).toHaveBeenCalledWith('db_save_server', expect.objectContaining({
      server: expect.objectContaining({ name: 'My Test Server' }),
    }))
    expect(invoke).toHaveBeenCalledWith('db_upsert_member', expect.anything())

    // Reactive state updated
    expect(store.servers[server.id]).toBeDefined()
    expect(store.servers[server.id].name).toBe('My Test Server')
    expect(store.joinedServerIds).toContain(server.id)
  })

  it('sets ownerId from identityStore.userId', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()
    vi.mocked(invoke).mockResolvedValue(undefined)

    const server = await store.createServer('Alice\'s Server')

    expect(server.ownerId).toBe('user-alice')
  })

  it('adds creator as admin member in reactive members map', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()
    vi.mocked(invoke).mockResolvedValue(undefined)

    const server = await store.createServer('Guild')

    const self = store.members[server.id]?.['user-alice']
    expect(self).toBeDefined()
    expect(self?.roles).toContain('admin')
  })

  it('returns a Server object with a non-empty id and inviteCode', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()
    vi.mocked(invoke).mockResolvedValue(undefined)

    const server = await store.createServer('Arena')

    expect(typeof server.id).toBe('string')
    expect(server.id.length).toBeGreaterThan(0)
    expect(typeof server.inviteCode).toBe('string')
    expect((server.inviteCode ?? '').length).toBeGreaterThan(0)
  })
})

// ── governance feature flag ────────────────────────────────────────────────────

describe('Server.governanceMotionPipelineEnabled', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('defaults to undefined (falsy) when not set on a new server', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()
    vi.mocked(invoke).mockResolvedValue(undefined)

    const server = await store.createServer('Test')

    expect(store.servers[server.id].governanceMotionPipelineEnabled).toBeFalsy()
  })

  it('preserves governanceMotionPipelineEnabled=true when loaded from raw_json', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()

    const srv: Server = { ...makeServer('s-gov'), governanceMotionPipelineEnabled: true }
    vi.mocked(invoke).mockResolvedValue([{ raw_json: JSON.stringify(srv) }])

    await store.loadServers()

    expect(store.servers['s-gov']?.governanceMotionPipelineEnabled).toBe(true)
  })
})

// ── leaveServer (non-governance fallback) ──────────────────────────────────────

describe('serversStore.leaveServer', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('removes server from reactive state and joinedServerIds', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()

    store.servers['s-1'] = makeServer('s-1')
    store.joinedServerIds.push('s-1')
    vi.mocked(invoke).mockResolvedValue(undefined)

    await store.leaveServer('s-1')

    expect(store.servers['s-1']).toBeUndefined()
    expect(store.joinedServerIds).not.toContain('s-1')
  })

  it('clears activeServerId when leaving the active server', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()

    store.servers['s-1'] = makeServer('s-1')
    store.joinedServerIds.push('s-1')
    store.activeServerId = 's-1'
    vi.mocked(invoke).mockResolvedValue(undefined)

    await store.leaveServer('s-1')

    expect(store.activeServerId).toBeNull()
  })

  it('calls db_delete_server with the correct serverId', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()

    store.servers['s-1'] = makeServer('s-1')
    store.joinedServerIds.push('s-1')
    vi.mocked(invoke).mockResolvedValue(undefined)

    await store.leaveServer('s-1')

    expect(invoke).toHaveBeenCalledWith('db_delete_server', { serverId: 's-1' })
  })

  it('is a no-op for an unknown serverId', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()
    vi.mocked(invoke).mockResolvedValue(undefined)

    await store.leaveServer('ghost-server')

    expect(invoke).not.toHaveBeenCalled()
  })
})

describe('serversStore.isServerMember', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  function memberRow(userId: string, serverId = 's-1') {
    return {
      user_id: userId, server_id: serverId, display_name: userId, roles: '["member"]',
      joined_at: '2025-01-01T00:00:00.000Z', public_sign_key: 'k', public_dh_key: 'k',
    }
  }

  it('is false for a server we have not joined, without touching the DB', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()

    expect(await store.isServerMember('s-unknown', 'user-bob')).toBe(false)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('loads members on first use and answers from them', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()
    store.servers['s-1'] = makeServer()
    vi.mocked(invoke).mockResolvedValue([memberRow('user-alice'), memberRow('user-bob')])

    expect(await store.isServerMember('s-1', 'user-bob')).toBe(true)
    expect(invoke).toHaveBeenCalledWith('db_load_members', { serverId: 's-1' })
    expect(await store.isServerMember('s-1', 'user-eve')).toBe(false)
  })

  it('reloads a partial in-memory map before answering no', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const { invoke } = await import('@tauri-apps/api/core')
    const store = useServersStore()
    store.servers['s-1'] = makeServer()
    // Gossip put a single member in memory; bob is only in the DB
    store.members['s-1'] = { 'user-carol': makeMemberPayload({ userId: 'user-carol' }) }
    vi.mocked(invoke).mockResolvedValue([memberRow('user-bob'), memberRow('user-carol')])

    expect(await store.isServerMember('s-1', 'user-bob')).toBe(true)
  })

  it('is false for empty IDs', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const store = useServersStore()
    store.servers['s-1'] = makeServer()

    expect(await store.isServerMember('s-1', '')).toBe(false)
    expect(await store.isServerMember('', 'user-bob')).toBe(false)
  })
})

// ── Join admission (spec 11 §4.1) ──────────────────────────────────────────────

type InvokeHandler = (cmd: string, args?: Record<string, unknown>) => unknown

async function setupInvoke(handler: InvokeHandler = () => undefined) {
  const { invoke } = await import('@tauri-apps/api/core')
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    const r = handler(cmd, args as Record<string, unknown> | undefined)
    if (r !== undefined) return r
    if (cmd === 'db_load_members' || cmd === 'db_get_member_sign_keys') return []
    if (cmd === 'db_is_banned') return false
    return undefined
  })
  return vi.mocked(invoke)
}

const JOINER = {
  userId: 'user-bob', serverId: 's-1', displayName: 'Bob', publicSignKey: 'sign-pub-bob', publicDHKey: 'dh-pub-bob',
}

describe('serversStore.admitMember', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('admits a new user as member and signs an admission naming the user, keys and admitter', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const invoke = await setupInvoke()
    const store = useServersStore()
    store.servers['s-1'] = makeServer()

    const res = await store.admitMember(JOINER)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.admission).toMatchObject({
      v: 1, serverId: 's-1', userId: 'user-bob', publicSignKey: 'sign-pub-bob', publicDHKey: 'dh-pub-bob',
      admittedBy: 'user-alice', sig: 'test-sig',
    })
    expect(store.members['s-1']['user-bob'].roles).toEqual(['member'])
    expect(invoke).toHaveBeenCalledWith('db_upsert_member', expect.anything())
  })

  it('rejects a sign-key change for a known user ID and does not upsert', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const invoke = await setupInvoke(cmd => (cmd === 'db_get_member_sign_keys' ? ['sign-other'] : undefined))
    const store = useServersStore()
    store.servers['s-1'] = makeServer()

    expect(await store.admitMember(JOINER)).toEqual({ ok: false, reason: 'key_conflict' })
    expect(invoke).not.toHaveBeenCalledWith('db_upsert_member', expect.anything())
  })

  it('rejects a DH-key change for a known member', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    await setupInvoke()
    const store = useServersStore()
    store.servers['s-1'] = makeServer()
    store.servers['s-2'] = makeServer('s-2')
    store.members['s-1'] = {}
    store.members['s-2'] = { 'user-bob': { ...makeMemberPayload({ serverId: 's-2', publicDHKey: 'dh-old' }) } }

    expect(await store.admitMember(JOINER)).toEqual({ ok: false, reason: 'key_conflict' })
  })

  it('rejects our own user ID, banned users, missing keys and unknown servers', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    await setupInvoke(cmd => (cmd === 'db_is_banned' ? true : undefined))
    const store = useServersStore()
    store.servers['s-1'] = makeServer()

    expect(await store.admitMember({ ...JOINER, userId: 'user-alice' })).toEqual({ ok: false, reason: 'key_conflict' })
    expect(await store.admitMember(JOINER)).toEqual({ ok: false, reason: 'banned' })
    expect(await store.admitMember({ ...JOINER, publicDHKey: '' })).toEqual({ ok: false, reason: 'missing_keys' })
    expect(await store.admitMember({ ...JOINER, serverId: 's-x' })).toEqual({ ok: false, reason: 'not_found' })
  })

  it('a known member re-joining with the same keys keeps its roles', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    await setupInvoke(cmd => (cmd === 'db_get_member_sign_keys' ? ['sign-pub-bob'] : undefined))
    const store = useServersStore()
    store.servers['s-1'] = makeServer()
    store.members['s-1'] = { 'user-bob': { ...makeMemberPayload({ roles: ['moderator'] }) } }

    const res = await store.admitMember(JOINER)
    expect(res.ok).toBe(true)
    expect(store.members['s-1']['user-bob'].roles).toEqual(['moderator'])
  })
})

describe('serversStore.joinFromManifest', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  // We are user-alice joining s-9, owned by user-owner; user-host answered the join.
  const server: Server = { ...makeServer('s-9'), ownerId: 'user-owner' }
  const host = { userId: 'user-host', displayName: 'Host', publicSignKey: 'sign-host', publicDHKey: 'dh-host' }
  const admission = {
    v: 1 as const, serverId: 's-9', userId: 'user-alice', publicSignKey: 'sign-alice', publicDHKey: 'dh-alice',
    admittedBy: 'user-host', issuedAt: '2025-01-01T00:00:00.000Z', sig: 'test-sig',
  }
  const manifest = (over: Record<string, unknown> = {}) => ({ v: 1 as const, server, channels: [], owner: host, admission, ...over })

  it('puts the admission in our member_join and stores a non-owner host as a plain member', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const invoke = await setupInvoke()
    await useServersStore().joinFromManifest(manifest())

    const join = mockApplyMutation.mock.calls[0][0]
    expect(join.type).toBe('member_join')
    expect(JSON.parse(join.newContent).admission).toEqual(admission)
    const hostRow = invoke.mock.calls.find(c => c[0] === 'db_upsert_member' &&
      (c[1] as { member: { user_id: string } }).member.user_id === 'user-host')
    expect(JSON.parse((hostRow![1] as { member: { roles: string } }).member.roles)).toEqual(['member'])
  })

  it('refuses a manifest without a valid admission and stores nothing', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    const invoke = await setupInvoke()
    const store = useServersStore()
    const bad = [
      manifest({ admission: undefined }),
      manifest({ admission: { ...admission, userId: 'user-mallory' } }),
      manifest({ admission: { ...admission, publicDHKey: 'dh-other' } }),
      manifest({ admission: { ...admission, admittedBy: 'user-other' } }),
      manifest({ admission: { ...admission, sig: 'forged' } }),
    ]
    for (const m of bad) {
      await expect(store.joinFromManifest(m)).rejects.toThrow('valid join admission')
    }
    expect(invoke).not.toHaveBeenCalledWith('db_save_server', expect.anything())
    expect(mockApplyMutation).not.toHaveBeenCalled()
  })

  it('refuses a host whose key differs from the one known for its user ID', async () => {
    const { useServersStore } = await import('@/stores/serversStore')
    await setupInvoke(cmd => (cmd === 'db_get_member_sign_keys' ? ['sign-host-old'] : undefined))
    await expect(useServersStore().joinFromManifest(manifest())).rejects.toThrow('identity key')
  })
})
