// @vitest-environment node
/**
 * Unit tests for syncService.ts
 *
 * The service owns the P2P negentropy sync protocol — initiator and responder
 * sides, push/want content exchange. It relies on Tauri `invoke` for Rust-side
 * negentropy computation; all invoke calls are mocked here.
 *
 * Sync is scoped to servers that both we and the peer are members of: a peer
 * that shares no server with us gets nothing and can push nothing.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest'
import type { MutationRow } from '@/types/core'

// ── Mocks ──────────────────────────────────────────────────────────────────────

const mockInvoke = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({ invoke: mockInvoke }))

const mockLoadMessages           = vi.fn().mockResolvedValue(undefined)
const mockLoadMutationsForChannel = vi.fn().mockResolvedValue(undefined)
vi.mock('@/stores/messagesStore', () => ({
  useMessagesStore: () => ({
    loadMessages:               mockLoadMessages,
    loadMutationsForChannel:    mockLoadMutationsForChannel,
  }),
}))

const MY_ID = 'user-me'
vi.mock('@/stores/identityStore', () => ({
  useIdentityStore: () => ({ userId: MY_ID }),
}))

// Servers we have joined, and `${serverId}:${userId}` membership pairs
const mockServers: Record<string, unknown> = {}
const membership = new Set<string>()
const mockMembers: Record<string, Record<string, unknown>> = {}
const mockUpdateMemberProfile = vi.fn()
const mockIsServerMember = vi.fn(async (serverId: string, userId: string) =>
  Boolean(mockServers[serverId]) && membership.has(`${serverId}:${userId}`))
vi.mock('@/stores/serversStore', () => ({
  useServersStore: () => ({
    servers:             mockServers,
    members:             mockMembers,
    updateMemberProfile: mockUpdateMemberProfile,
    isServerMember:      mockIsServerMember,
    fetchMembers:        vi.fn().mockResolvedValue(undefined),
  }),
}))

vi.mock('@/stores/identityStore', () => ({
  useIdentityStore: () => ({ userId: 'user-me', publicSignKey: 'pub-me' }),
}))

// By default every pushed mutation is authorized, so the hydration tests stay
// focused. The "mutation authorization" block swaps in the real helper.
const acceptAll = async (m: Record<string, unknown>) => ({ ok: true, mutation: { ...m, verified: true } })
const mockAuthorize = vi.hoisted(() => vi.fn())
vi.mock('@/services/mutationAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/mutationAuth')>()
  return { ...actual, authorizeMutation: mockAuthorize }
})
mockAuthorize.mockImplementation(acceptAll)

const mockApplyChannelMutation = vi.fn()
vi.mock('@/stores/channelsStore', () => ({
  useChannelsStore: () => ({
    channels:             {},
    applyChannelMutation: mockApplyChannelMutation,
  }),
}))

const mockApplyEmojiAdd    = vi.fn()
const mockApplyEmojiRemove = vi.fn()
vi.mock('@/stores/emojiStore', () => ({
  useEmojiStore: () => ({
    applyEmojiAddMutation:    mockApplyEmojiAdd,
    applyEmojiRemoveMutation: mockApplyEmojiRemove,
  }),
}))

const mockApplyGovernanceMutation = vi.fn().mockResolvedValue(undefined)
const mockHasMotion               = vi.fn().mockReturnValue(false)
vi.mock('@/stores/governanceStore', () => ({
  useGovernanceStore: () => ({
    applyGovernanceMutation: mockApplyGovernanceMutation,
    hasMotion:               mockHasMotion,
  }),
}))

// ── Helpers ────────────────────────────────────────────────────────────────────

/** We join `serverId`; the listed users are members of it too. */
function share(serverId: string, ...userIds: string[]) {
  mockServers[serverId] = { id: serverId }
  membership.add(`${serverId}:${MY_ID}`)
  for (const u of userIds) membership.add(`${serverId}:${u}`)
}

function resetMembership() {
  for (const k of Object.keys(mockServers)) delete mockServers[k]
  membership.clear()
  // srv-1 is shared with the usual test peers; peer-eve shares nothing
  share('srv-1', 'peer-alice', 'peer-bob', 'peer-a')
}

type InvokeArgs = Record<string, unknown> | undefined

/**
 * invoke mock: the Rust `sync_scope_*` gate passes rows through unchanged
 * (the Rust side is covered by its own tests); `handler` answers the rest.
 */
function invokeWith(handler: (cmd: string, args: InvokeArgs) => unknown = () => undefined) {
  return async (cmd: string, args: InvokeArgs) => {
    if (cmd === 'sync_scope_messages')  return args?.messages
    if (cmd === 'sync_scope_mutations') return args?.mutations
    return handler(cmd, args)
  }
}

function invokedCommands(): string[] {
  return mockInvoke.mock.calls.map((c) => c[0] as string)
}

function makeMessageRow(id: string, channelId = 'chan-1', serverId = 'srv-1') {
  return {
    id,
    channel_id:      channelId,
    server_id:       serverId,
    author_id:       'user-a',
    content:         'hello',
    content_type:    'text',
    reply_to_id:     null,
    created_at:      '2025-01-01T00:00:00Z',
    logical_ts:      '1000000-000001',
    verified:        true,
    raw_attachments: null,
  }
}

function makeMutationRow(id: string) {
  return {
    id,
    type:         'reaction_add',
    target_id:    'msg-1',
    channel_id:   'chan-1',
    author_id:    'user-a',
    new_content:  null,
    emoji_id:     '👍',
    created_at:   '2025-01-01T00:00:00Z',
    logical_ts:   '1000000-000002',
    verified:     true,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetMembership()
})

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('syncService.startSync', () => {
  it('sends sync_neg_init for server-level mutations plus each shared channel × table', async () => {
    mockInvoke.mockImplementation(invokeWith((cmd) => {
      if (cmd === 'sync_list_channels') {
        return [
          { channel_id: 'chan-1', server_id: 'srv-1' },
          { channel_id: 'chan-2', server_id: 'srv-1' },
        ]
      }
      if (cmd === 'sync_initiate') return 'base64-neg-msg'
      return null
    }))

    const { setSendFn, startSync } = await import('@/services/syncService')
    const sendFn = vi.fn()
    setSendFn(sendFn)

    await startSync('peer-bob')

    expect(mockInvoke).toHaveBeenCalledWith('sync_list_channels', { serverIds: ['srv-1'] })
    expect(mockInvoke).toHaveBeenCalledWith('sync_initiate', { serverId: 'srv-1', channelId: '__server__', table: 'mutations' })

    // 1 server-level mutations + 2 channels × 2 tables = 5 sessions
    const negInits = sendFn.mock.calls.filter((c) => c[1]?.type === 'sync_neg_init')
    expect(negInits).toHaveLength(5)
    expect(negInits[0][0]).toBe('peer-bob')
    // Server-level mutations come FIRST
    expect(negInits[0][1]).toMatchObject({ type: 'sync_neg_init', serverId: 'srv-1', channelId: '__server__', table: 'mutations' })
    expect(negInits[1][1]).toMatchObject({ type: 'sync_neg_init', serverId: 'srv-1', channelId: 'chan-1', table: 'messages' })
    expect(negInits[2][1]).toMatchObject({ type: 'sync_neg_init', serverId: 'srv-1', channelId: 'chan-1', table: 'mutations' })
    expect(negInits[3][1]).toMatchObject({ type: 'sync_neg_init', serverId: 'srv-1', channelId: 'chan-2', table: 'messages' })
    expect(negInits[4][1]).toMatchObject({ type: 'sync_neg_init', serverId: 'srv-1', channelId: 'chan-2', table: 'mutations' })
  })

  it('only offers servers the peer is a member of', async () => {
    share('srv-2', 'peer-carol') // we are in srv-2, peer-bob is not
    mockInvoke.mockImplementation(invokeWith((cmd) => {
      if (cmd === 'sync_list_channels') return []
      if (cmd === 'sync_initiate') return 'neg'
      return null
    }))

    const { setSendFn, startSync } = await import('@/services/syncService')
    const sendFn = vi.fn()
    setSendFn(sendFn)

    await startSync('peer-bob')

    expect(mockInvoke).toHaveBeenCalledWith('sync_list_channels', { serverIds: ['srv-1'] })
    const serverIds = sendFn.mock.calls.map((c) => c[1]?.serverId)
    expect(serverIds).not.toContain('srv-2')
  })

  it('does not offer a server the peer is in but we are not', async () => {
    mockServers['srv-3'] = { id: 'srv-3' }
    membership.add('srv-3:peer-bob') // no `srv-3:${MY_ID}`
    mockInvoke.mockImplementation(invokeWith((cmd) => (cmd === 'sync_list_channels' ? [] : 'neg')))

    const { setSendFn, startSync } = await import('@/services/syncService')
    setSendFn(vi.fn())

    await startSync('peer-bob')

    expect(mockInvoke).toHaveBeenCalledWith('sync_list_channels', { serverIds: ['srv-1'] })
  })

  it('a peer that shares no server gets nothing', async () => {
    mockInvoke.mockImplementation(invokeWith(() => 'neg'))

    const { setSendFn, startSync } = await import('@/services/syncService')
    const sendFn = vi.fn()
    setSendFn(sendFn)

    await startSync('peer-eve')

    expect(sendFn).not.toHaveBeenCalled()
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it('does not throw when sync_list_channels returns empty list', async () => {
    mockInvoke.mockImplementation(invokeWith((cmd) => (cmd === 'sync_list_channels' ? [] : null)))

    const { setSendFn, startSync } = await import('@/services/syncService')
    setSendFn(vi.fn())
    await expect(startSync('peer-bob')).resolves.not.toThrow()
  })

  it('does not throw when invoke rejects', async () => {
    mockInvoke.mockRejectedValue(new Error('Tauri error'))

    const { setSendFn, startSync } = await import('@/services/syncService')
    setSendFn(vi.fn())
    await expect(startSync('peer-bob')).resolves.not.toThrow()
  })
})

// ── Responder path ─────────────────────────────────────────────────────────────

describe('syncService.handleSyncMessage — sync_neg_init (responder)', () => {
  it('calls sync_respond and sends sync_neg_reply back', async () => {
    mockInvoke.mockResolvedValue('reply-base64')

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    const sendFn = vi.fn()
    setSendFn(sendFn)

    await handleSyncMessage('peer-alice', {
      type:      'sync_neg_init',
      sessionId: 'sess-1',
      serverId:  'srv-1',
      channelId: 'chan-1',
      table:     'messages',
      msg:       'init-base64',
    })

    expect(mockInvoke).toHaveBeenCalledWith('sync_respond', {
      serverId:  'srv-1',
      channelId: 'chan-1',
      table:     'messages',
      msg:       'init-base64',
    })
    expect(sendFn).toHaveBeenCalledWith(
      'peer-alice',
      expect.objectContaining({ type: 'sync_neg_reply', sessionId: 'sess-1', msg: 'reply-base64' }),
    )
  })

  it('ignores a neg_init from a peer that is not a member of the server', async () => {
    mockInvoke.mockResolvedValue('reply-base64')

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    const sendFn = vi.fn()
    setSendFn(sendFn)

    await handleSyncMessage('peer-eve', {
      type: 'sync_neg_init', sessionId: 's', serverId: 'srv-1', channelId: 'chan-1', table: 'messages', msg: 'm',
    })

    expect(mockInvoke).not.toHaveBeenCalled()
    expect(sendFn).not.toHaveBeenCalled()
  })

  it('ignores a neg_init for another server of ours that the peer is not in', async () => {
    share('srv-2', 'peer-carol')
    mockInvoke.mockResolvedValue('reply-base64')

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    const sendFn = vi.fn()
    setSendFn(sendFn)

    await handleSyncMessage('peer-alice', {
      type: 'sync_neg_init', sessionId: 's', serverId: 'srv-2', channelId: 'chan-9', table: 'messages', msg: 'm',
    })

    expect(mockInvoke).not.toHaveBeenCalled()
    expect(sendFn).not.toHaveBeenCalled()
  })

  it('does not throw when sync_respond rejects', async () => {
    mockInvoke.mockRejectedValue(new Error('backend unavailable'))

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())

    await expect(
      handleSyncMessage('peer-alice', {
        type: 'sync_neg_init', sessionId: 's', serverId: 'srv-1', channelId: 'c', table: 'messages', msg: 'm',
      }),
    ).resolves.not.toThrow()
  })
})

// ── Initiator path: handle reply ───────────────────────────────────────────────

describe('syncService.handleSyncMessage — sync_neg_reply (initiator)', () => {
  async function startAndGetSessionId(peerId: string) {
    mockInvoke.mockImplementation(invokeWith((cmd) => {
      if (cmd === 'sync_list_channels') return [{ channel_id: 'chan-1', server_id: 'srv-1' }]
      if (cmd === 'sync_initiate')      return 'neg-msg'
      return null
    }))
    const { setSendFn, startSync } = await import('@/services/syncService')
    const sendFn = vi.fn()
    setSendFn(sendFn)
    await startSync(peerId)
    // The chan-1/messages init (not __server__/mutations which comes first)
    const initCall = sendFn.mock.calls.find(
      (c) => c[1]?.type === 'sync_neg_init' && c[1]?.channelId === 'chan-1' && c[1]?.table === 'messages',
    )
    expect(initCall).toBeDefined()
    return { sendFn, sessionId: initCall![1].sessionId as string }
  }

  it('pushes items the peer needs and requests items we need', async () => {
    const { sendFn, sessionId } = await startAndGetSessionId('peer-bob')

    sendFn.mockClear()
    mockInvoke.mockClear()
    mockInvoke.mockImplementation(invokeWith((cmd) => {
      if (cmd === 'sync_process_response') return { have_ids: ['msg-a'], need_ids: ['msg-b'] }
      if (cmd === 'sync_get_messages')     return [makeMessageRow('msg-a')]
      return null
    }))

    const { handleSyncMessage } = await import('@/services/syncService')
    await handleSyncMessage('peer-bob', {
      type:      'sync_neg_reply',
      sessionId,
      msg:       'reply-msg',
    })

    expect(mockInvoke).toHaveBeenCalledWith('sync_get_messages', { serverId: 'srv-1', channelId: 'chan-1', ids: ['msg-a'] })

    // Should push content (sync_push with messages for msg-a)
    const pushCall = sendFn.mock.calls.find((c) => c[1]?.type === 'sync_push')
    expect(pushCall).toBeDefined()
    expect(pushCall![1]).toMatchObject({ type: 'sync_push', table: 'messages', serverId: 'srv-1', channelId: 'chan-1' })

    // Should send a want request for msg-b
    const wantCall = sendFn.mock.calls.find((c) => c[1]?.type === 'sync_want')
    expect(wantCall).toBeDefined()
    expect(wantCall![1]).toMatchObject({ type: 'sync_want', serverId: 'srv-1', ids: ['msg-b'] })
  })

  it('ignores a reply to another peer\'s session', async () => {
    const { sendFn, sessionId } = await startAndGetSessionId('peer-bob')
    sendFn.mockClear()
    mockInvoke.mockClear()

    const { handleSyncMessage } = await import('@/services/syncService')
    await handleSyncMessage('peer-alice', { type: 'sync_neg_reply', sessionId, msg: 'reply-msg' })

    expect(mockInvoke).not.toHaveBeenCalled()
    expect(sendFn).not.toHaveBeenCalled()
  })

  it('ignores sync_neg_reply for unknown sessionId without throwing', async () => {
    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())

    await expect(
      handleSyncMessage('peer-bob', { type: 'sync_neg_reply', sessionId: 'unknown-session', msg: 'm' }),
    ).resolves.not.toThrow()
    expect(mockInvoke).not.toHaveBeenCalled()
  })
})

// ── Push path (receive content from peer) ──────────────────────────────────────

describe('syncService.handleSyncMessage — sync_push', () => {
  it('saves received messages and triggers loadMessages', async () => {
    mockInvoke.mockImplementation(invokeWith())

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())

    const messages = [makeMessageRow('msg-x')]
    await handleSyncMessage('peer-alice', {
      type:      'sync_push',
      sessionId: 'sess-3',
      table:     'messages',
      serverId:  'srv-1',
      channelId: 'chan-1',
      messages,
    })

    expect(mockInvoke).toHaveBeenCalledWith('sync_scope_messages', { serverId: 'srv-1', channelId: 'chan-1', messages })
    expect(mockInvoke).toHaveBeenCalledWith('sync_save_messages', { messages })
    expect(mockLoadMessages).toHaveBeenCalledWith('chan-1')
  })

  it('saves received mutations and triggers loadMutationsForChannel', async () => {
    mockInvoke.mockImplementation(invokeWith())

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())

    const mutations = [makeMutationRow('mut-x')]
    await handleSyncMessage('peer-alice', {
      type:      'sync_push',
      sessionId: 'sess-4',
      table:     'mutations',
      serverId:  'srv-1',
      channelId: 'chan-1',
      mutations,
    })

    expect(mockInvoke).toHaveBeenCalledWith('sync_scope_mutations', { serverId: 'srv-1', channelId: 'chan-1', mutations })
    expect(mockAuthorize).toHaveBeenCalledTimes(1)
    expect(mockInvoke).toHaveBeenCalledWith('sync_save_mutations', {
      mutations: [expect.objectContaining({ id: 'mut-x', verified: true })],
    })
    expect(mockLoadMutationsForChannel).toHaveBeenCalledWith('chan-1')
  })

  it('does NOT call loadMutationsForChannel for server-level mutations', async () => {
    mockInvoke.mockImplementation(invokeWith())

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())

    await handleSyncMessage('peer-alice', {
      type:      'sync_push',
      sessionId: 'sess-5',
      table:     'mutations',
      serverId:  'srv-1',
      channelId: '__server__',
      mutations: [makeMutationRow('mut-s')],
    })

    expect(mockLoadMutationsForChannel).not.toHaveBeenCalled()
  })

  it('does not call invoke when messages list is empty', async () => {
    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())

    await handleSyncMessage('peer-alice', {
      type: 'sync_push', sessionId: 's', table: 'messages', serverId: 'srv-1', channelId: 'c', messages: [],
    })

    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it('drops a push from a peer that is not a member of the server', async () => {
    mockInvoke.mockImplementation(invokeWith())

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())

    await handleSyncMessage('peer-eve', {
      type: 'sync_push', sessionId: 's', table: 'messages', serverId: 'srv-1', channelId: 'chan-1',
      messages: [makeMessageRow('msg-evil')],
    })
    await handleSyncMessage('peer-eve', {
      type: 'sync_push', sessionId: 's', table: 'mutations', serverId: 'srv-1', channelId: '__server__',
      mutations: [makeMutationRow('mut-evil')],
    })

    expect(mockInvoke).not.toHaveBeenCalled()
    expect(mockLoadMessages).not.toHaveBeenCalled()
    expect(mockApplyChannelMutation).not.toHaveBeenCalled()
  })

  it('drops a push for a server we are not in', async () => {
    mockInvoke.mockImplementation(invokeWith())

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())

    await handleSyncMessage('peer-alice', {
      type: 'sync_push', sessionId: 's', table: 'messages', serverId: 'srv-foreign', channelId: 'chan-f',
      messages: [makeMessageRow('msg-f', 'chan-f', 'srv-foreign')],
    })

    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it('saves only the rows the scope gate keeps', async () => {
    // Rust drops the row whose channel/server does not match the frame
    mockInvoke.mockImplementation(async (cmd: string, args: InvokeArgs) => {
      if (cmd === 'sync_scope_messages') {
        return (args?.messages as Array<{ channel_id: string }>).filter((m) => m.channel_id === 'chan-1')
      }
      return undefined
    })

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())

    const good = makeMessageRow('msg-good')
    const foreign = makeMessageRow('msg-foreign', 'chan-other', 'srv-other')
    await handleSyncMessage('peer-alice', {
      type: 'sync_push', sessionId: 's', table: 'messages', serverId: 'srv-1', channelId: 'chan-1',
      messages: [good, foreign],
    })

    expect(mockInvoke).toHaveBeenCalledWith('sync_save_messages', { messages: [good] })
  })

  it('saves nothing when the scope gate keeps no rows', async () => {
    mockInvoke.mockImplementation(async (cmd: string) => (cmd.startsWith('sync_scope_') ? [] : undefined))

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())

    await handleSyncMessage('peer-alice', {
      type: 'sync_push', sessionId: 's', table: 'mutations', serverId: 'srv-1', channelId: '__server__',
      mutations: [makeMutationRow('mut-foreign')],
    })

    expect(invokedCommands()).toEqual(['sync_scope_mutations'])
    expect(mockApplyChannelMutation).not.toHaveBeenCalled()
  })
})

// ── Want path (peer requests content we have) ──────────────────────────────────

describe('syncService.handleSyncMessage — sync_want', () => {
  it('fetches requested messages and sends sync_push', async () => {
    const messages = [makeMessageRow('msg-y')]
    mockInvoke.mockImplementation(invokeWith((cmd) => (cmd === 'sync_get_messages' ? messages : null)))

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    const sendFn = vi.fn()
    setSendFn(sendFn)

    await handleSyncMessage('peer-alice', {
      type:      'sync_want',
      sessionId: 'sess-6',
      table:     'messages',
      serverId:  'srv-1',
      channelId: 'chan-1',
      ids:       ['msg-y'],
    })

    expect(mockInvoke).toHaveBeenCalledWith('sync_get_messages', { serverId: 'srv-1', channelId: 'chan-1', ids: ['msg-y'] })
    expect(sendFn).toHaveBeenCalledWith(
      'peer-alice',
      expect.objectContaining({ type: 'sync_push', table: 'messages', serverId: 'srv-1', channelId: 'chan-1', messages }),
    )
  })

  it('fetches requested mutations and sends sync_push', async () => {
    const mutations = [makeMutationRow('mut-y')]
    mockInvoke.mockImplementation(invokeWith((cmd) => (cmd === 'sync_get_mutations' ? mutations : null)))

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    const sendFn = vi.fn()
    setSendFn(sendFn)

    await handleSyncMessage('peer-alice', {
      type:      'sync_want',
      sessionId: 'sess-7',
      table:     'mutations',
      serverId:  'srv-1',
      channelId: 'chan-1',
      ids:       ['mut-y'],
    })

    expect(mockInvoke).toHaveBeenCalledWith('sync_get_mutations', { serverId: 'srv-1', channelId: 'chan-1', ids: ['mut-y'] })
    expect(sendFn).toHaveBeenCalledWith(
      'peer-alice',
      expect.objectContaining({ type: 'sync_push', table: 'mutations', serverId: 'srv-1', channelId: 'chan-1', mutations }),
    )
  })

  it('serves nothing to a peer that is not a member of the server', async () => {
    mockInvoke.mockImplementation(invokeWith(() => [makeMessageRow('msg-secret')]))

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    const sendFn = vi.fn()
    setSendFn(sendFn)

    await handleSyncMessage('peer-eve', {
      type: 'sync_want', sessionId: 's', table: 'messages', serverId: 'srv-1', channelId: 'chan-1', ids: ['msg-secret'],
    })

    expect(mockInvoke).not.toHaveBeenCalled()
    expect(sendFn).not.toHaveBeenCalled()
  })

  it('serves nothing from our other server that the peer is not in', async () => {
    share('srv-2', 'peer-carol')
    mockInvoke.mockImplementation(invokeWith(() => [makeMessageRow('msg-secret', 'chan-9', 'srv-2')]))

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    const sendFn = vi.fn()
    setSendFn(sendFn)

    await handleSyncMessage('peer-alice', {
      type: 'sync_want', sessionId: 's', table: 'messages', serverId: 'srv-2', channelId: 'chan-9', ids: ['msg-secret'],
    })

    expect(mockInvoke).not.toHaveBeenCalled()
    expect(sendFn).not.toHaveBeenCalled()
  })
})

// ── SCTP size enforcement ──────────────────────────────────────────────────────

// The sync_push wire frame has a fixed ~200-byte envelope overhead on top of
// the serialised items.  _pushItems must account for this so the full JSON
// string passed to webrtcService.sendToPeer never exceeds SCTP_SAFE_BYTES.

const SCTP_SAFE_BYTES = 60_000   // must match the constant in syncService.ts
const SESSION_ID      = '01234567-89ab-cdef-0123-456789abcdef'
const CHANNEL_ID      = '01234567-89ab-cdef-0123-456789abcdef'
const SERVER_ID       = 'srv-1'

/** Returns the byte length of the full sync_push frame for a single message row. */
function envelopeLen(row: ReturnType<typeof makeMessageRow>): number {
  return JSON.stringify({
    type: 'sync_push', sessionId: SESSION_ID, table: 'messages', serverId: SERVER_ID, channelId: CHANNEL_ID,
    messages: [row],
  }).length
}

describe('syncService SCTP envelope size enforcement', () => {
  it('strips inlineData from raw_attachments when item exceeds SCTP budget', async () => {
    // A message with a 100 KB image (~133 KB base64).
    // Without stripping the full envelope would be ~133 KB — well above the 65 KB SCTP limit.
    const inlineData = 'A'.repeat(133_000)
    const row = {
      ...makeMessageRow('img-msg', CHANNEL_ID),
      raw_attachments: JSON.stringify([
        { id: 'att-1', name: 'photo.jpg', size: 100_000, mimeType: 'image/jpeg',
          inlineData, transferState: 'inline' },
      ]),
    }

    mockInvoke.mockImplementation(invokeWith((cmd) => (cmd === 'sync_get_messages' ? [row] : null)))

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    const sends: unknown[] = []
    setSendFn((_peerId, data) => sends.push(data))

    await handleSyncMessage('peer-a', {
      type: 'sync_want', sessionId: SESSION_ID, table: 'messages',
      serverId: SERVER_ID, channelId: CHANNEL_ID, ids: ['img-msg'],
    })

    // After stripping, one frame should have been sent.
    expect(sends).toHaveLength(1)
    const wireLen = JSON.stringify(sends[0]).length
    // The full wire payload must fit within SCTP_SAFE_BYTES.
    expect(wireLen).toBeLessThanOrEqual(SCTP_SAFE_BYTES)
    // The large inlineData must not appear in the wire frame.
    expect(JSON.stringify(sends[0])).not.toContain(inlineData.slice(0, 100))
  })

  it('full sync_push envelope fits within SCTP_SAFE_BYTES for items near the threshold', async () => {
    // Build a message row whose serialised form is just under SCTP_SAFE_BYTES
    // (so it is NOT stripped by the strip check), but whose full envelope—including
    // the sync_push wrapper—exceeds SCTP_SAFE_BYTES.
    // This demonstrates the envelope-overhead accounting gap.
    const base = makeMessageRow('padded-msg', CHANNEL_ID)
    const baseLen = JSON.stringify(base).length
    // 'hello' (5 chars) is already counted in baseLen; pad so total = SCTP_SAFE_BYTES - 1.
    const pad = 'P'.repeat(SCTP_SAFE_BYTES - 1 - baseLen + 'hello'.length)
    const row = { ...base, content: pad }

    // Confirm: item is just under the strip threshold…
    expect(JSON.stringify(row).length).toBeLessThan(SCTP_SAFE_BYTES)
    // …but its full envelope would exceed SCTP_SAFE_BYTES:
    expect(envelopeLen(row)).toBeGreaterThan(SCTP_SAFE_BYTES) // proves the bug exists pre-fix

    mockInvoke.mockImplementation(invokeWith((cmd) => (cmd === 'sync_get_messages' ? [row] : null)))

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    const sends: unknown[] = []
    setSendFn((_peerId, data) => sends.push(data))

    await handleSyncMessage('peer-a', {
      type: 'sync_want', sessionId: SESSION_ID, table: 'messages',
      serverId: SERVER_ID, channelId: CHANNEL_ID, ids: ['padded-msg'],
    })

    // Every payload sent must be within the SCTP budget.
    for (const payload of sends) {
      expect(JSON.stringify(payload).length).toBeLessThanOrEqual(SCTP_SAFE_BYTES)
    }
  })
})

// ── member_join persistence ────────────────────────────────────────────────────

// When B receives a member_join mutation from A via negentropy (because C joined
// while connected to A but not B), _onPush must persist C into the SQLite members
// table via db_upsert_member — not just update the in-memory serversStore.members
// map.  Without this, any fetchMembers call (startup, server switch) clears C from
// B's view and C's messages display as raw userId.

describe('syncService._onPush — member_join persistence', () => {
  beforeEach(() => {
    // Reset the shared members map between tests
    for (const key of Object.keys(mockMembers)) delete mockMembers[key]
  })

  it('calls db_upsert_member when a member_join mutation arrives via sync_push', async () => {
    mockInvoke.mockImplementation(invokeWith())

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())

    const payload = {
      userId:        'user-c',
      serverId:      'srv-1',
      displayName:   'Charlie',
      publicSignKey: 'sign-key-charlie',
      publicDHKey:   'dh-key-charlie',
      roles:         ['member'],
      joinedAt:      '2025-06-01T00:00:00.000Z',
    }

    await handleSyncMessage('peer-a', {
      type:      'sync_push',
      sessionId: 'sess-member',
      table:     'mutations',
      serverId:  'srv-1',
      channelId: '__server__',
      mutations: [{
        id:          'mut-join-c',
        type:        'member_join',
        target_id:   'user-c',
        channel_id:  '__server__',
        author_id:   'user-c',
        new_content: JSON.stringify(payload),
        emoji_id:    null,
        created_at:  '2025-06-01T00:00:00.000Z',
        logical_ts:  '1750000000000-000001',
        verified:    true,
      }],
    })

    // The member MUST be persisted to the SQLite members table so that
    // fetchMembers (on startup or server switch) can reload C.
    expect(mockInvoke).toHaveBeenCalledWith('db_upsert_member', {
      member: expect.objectContaining({
        user_id:      'user-c',
        server_id:    'srv-1',
        display_name: 'Charlie',
        public_sign_key: 'sign-key-charlie',
        public_dh_key:   'dh-key-charlie',
      }),
    })
  })
})


// -- Governance mutation routing via negentropy ---------------------------------

describe('syncService._onPush — governance mutation routing', () => {
  it('routes governance_motion_update mutations via applyGovernanceMutation', async () => {
    mockInvoke.mockImplementation(invokeWith())

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())

    const motionPayload = { id: 'motion-1', server_id: 'srv-1', state: 'discussion' }

    await handleSyncMessage('peer-a', {
      type:      'sync_push',
      sessionId: 'sess-gov',
      table:     'mutations',
      serverId:  'srv-1',
      channelId: '__server__',
      mutations: [{
        id:          'mut-gov-1',
        type:        'governance_motion_update',
        target_id:   'srv-1',
        channel_id:  '__server__',
        author_id:   'user-a',
        new_content: JSON.stringify(motionPayload),
        emoji_id:    null,
        created_at:  '2025-06-01T00:00:00.000Z',
        logical_ts:  '1750000000000-000001',
        verified:    true,
      }],
    })

    expect(mockApplyGovernanceMutation).toHaveBeenCalledWith(
      'srv-1',
      'mut-gov-1',
      'governance_motion_update',
      motionPayload,
    )
  })

  it('does not call applyGovernanceMutation for non-governance mutations', async () => {
    mockInvoke.mockImplementation(invokeWith())

    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())

    await handleSyncMessage('peer-a', {
      type:      'sync_push',
      sessionId: 'sess-nogov',
      table:     'mutations',
      serverId:  'srv-1',
      channelId: '__server__',
      mutations: [{
        id:          'mut-emoji-1',
        type:        'emoji_add',
        target_id:   'emoji-1',
        channel_id:  '__server__',
        author_id:   'user-a',
        new_content: JSON.stringify({ shortcode: 'smile', serverId: 'srv-1' }),
        emoji_id:    null,
        created_at:  '2025-06-01T00:00:00.000Z',
        logical_ts:  '1750000000000-000002',
        verified:    true,
      }],
    })

    expect(mockApplyGovernanceMutation).not.toHaveBeenCalled()
  })
})

// ── sync_push authorization (real mutationAuth + real crypto) ──────────────────

describe('syncService._onPush — mutation authorization', () => {
  interface User { signSecret: string; dhSecret: string; pub: string }
  let alice: User
  let bob: User
  let mallory: User
  let cryptoService: typeof import('@/services/cryptoService').cryptoService
  let signMutation: typeof import('@/services/mutationAuth').signMutation
  let signAdmission: typeof import('@/services/mutationAuth').signAdmission
  let mutationToRow: typeof import('@/services/mutationAuth').mutationToRow

  async function makeUser(): Promise<User> {
    const { signSecret, dhSecret } = await cryptoService.generateKeys()
    return { signSecret, dhSecret, pub: cryptoService.getPublicSignKey() }
  }
  async function signedRow(user: User, m: Parameters<typeof signMutation>[0]) {
    await cryptoService.loadKeys(user.signSecret, user.dhSecret)
    return mutationToRow(signMutation(m))
  }
  let seq = 0
  function edit(authorId: string) {
    seq++
    return {
      id: `mut-${authorId}-${seq}`, type: 'edit' as const, targetId: 'msg-1', channelId: 'chan-1',
      authorId, newContent: 'edited', logicalTs: '1750000000000-000002', createdAt: '2025-06-01T00:00:00.000Z',
    }
  }
  async function push(channelId: string, mutations: MutationRow[]) {
    const { setSendFn, handleSyncMessage } = await import('@/services/syncService')
    setSendFn(vi.fn())
    await handleSyncMessage('peer-a', { type: 'sync_push', sessionId: 's-auth', table: 'mutations', serverId: 'srv-1', channelId, mutations })
  }
  const savedIds = () => mockInvoke.mock.calls
    .filter(c => c[0] === 'sync_save_mutations')
    .flatMap(c => (c[1] as { mutations: Array<{ id: string }> }).mutations.map(m => m.id))

  beforeAll(async () => {
    ;({ cryptoService } = await import('@/services/cryptoService'))
    ;({ signMutation, signAdmission, mutationToRow } = await vi.importActual<typeof import('@/services/mutationAuth')>('@/services/mutationAuth'))
    await cryptoService.init()
    alice   = await makeUser()
    bob     = await makeUser()
    mallory = await makeUser()
  })

  beforeEach(async () => {
    vi.clearAllMocks()
    for (const key of Object.keys(mockMembers)) delete mockMembers[key]
    // srv-1 is owned by alice; bob is a member
    mockServers['srv-1'] = { id: 'srv-1', ownerId: 'user-alice' }
    mockMembers['srv-1'] = {
      'user-alice': { userId: 'user-alice', roles: ['owner', 'admin'], publicSignKey: alice.pub },
      'user-bob':   { userId: 'user-bob',   roles: ['member'],         publicSignKey: bob.pub },
    }
    const actual = await vi.importActual<typeof import('@/services/mutationAuth')>('@/services/mutationAuth')
    mockAuthorize.mockImplementation(actual.authorizeMutation)
    const keys: Record<string, string[]> = { 'user-alice': [alice.pub], 'user-bob': [bob.pub] }
    mockInvoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'sync_scope_mutations') return args.mutations
      if (cmd === 'db_get_channel_server') return 'srv-1'
      if (cmd === 'db_get_member_sign_keys') return keys[args.userId as string] ?? []
      if (cmd === 'sync_get_messages') {
        // Scoped like the Rust command: the target is only found within its own server + channel
        return (args.ids as string[])[0] === 'msg-1' && args.serverId === 'srv-1' && args.channelId === 'chan-1'
          ? [{ author_id: 'user-bob', channel_id: 'chan-1', server_id: 'srv-1' }]
          : []
      }
      return undefined
    })
  })

  afterEach(() => {
    mockAuthorize.mockImplementation(acceptAll)
    mockInvoke.mockReset()
  })

  it('stores a validly signed own edit, with its signature', async () => {
    const row = await signedRow(bob, edit('user-bob'))
    await push('chan-1', [row])
    expect(mockInvoke).toHaveBeenCalledWith('sync_save_mutations', {
      mutations: [expect.objectContaining({ id: row.id, sig: row.sig, verified: true })],
    })
    expect(mockLoadMutationsForChannel).toHaveBeenCalledWith('chan-1')
  })

  it('drops an unsigned mutation', async () => {
    const row = { ...(await signedRow(bob, edit('user-bob'))), sig: null }
    await push('chan-1', [row])
    expect(savedIds()).toEqual([])
    expect(mockLoadMutationsForChannel).not.toHaveBeenCalled()
  })

  it('drops a mutation with a bad signature', async () => {
    const row = await signedRow(mallory, edit('user-bob'))
    await push('chan-1', [row])
    expect(savedIds()).toEqual([])
  })

  it('drops an edit of another user\'s message and keeps the valid rows of the batch', async () => {
    const forged = await signedRow(alice, edit('user-alice'))
    const valid  = await signedRow(bob, edit('user-bob'))
    await push('chan-1', [forged, valid])
    expect(savedIds()).toEqual([valid.id])
  })

  it('drops a row whose channel is not the pushed channel', async () => {
    const row = await signedRow(bob, edit('user-bob'))
    await push('chan-2', [row])
    expect(savedIds()).toEqual([])
  })

  it('does not store or hydrate a forged server-level mutation', async () => {
    const row = await signedRow(mallory, {
      id: 'mut-chan-x', type: 'channel_create', targetId: 'c-9', channelId: '__server__',
      authorId: 'user-alice', newContent: '{}', logicalTs: '1', createdAt: '2025-06-01T00:00:00.000Z',
    })
    await push('__server__', [row])
    expect(mockApplyChannelMutation).not.toHaveBeenCalled()
    expect(savedIds()).toEqual([])
  })

  /** A member_join for `userId`, admitted by `admitter` (named `admitterId`). */
  async function admittedJoin(user: User, userId: string, admitter: User, admitterId: string) {
    await cryptoService.loadKeys(admitter.signSecret, admitter.dhSecret)
    const admission = signAdmission({
      serverId: 'srv-1', userId, publicSignKey: user.pub, publicDHKey: 'dh',
      admittedBy: admitterId, issuedAt: '2025-06-01T00:00:00.000Z',
    })
    return signedRow(user, {
      id: `mut-${userId}-join`, type: 'member_join', targetId: userId, channelId: '__server__', authorId: userId,
      newContent: JSON.stringify({ userId, serverId: 'srv-1', publicSignKey: user.pub, publicDHKey: 'dh', roles: ['member'], admission }),
      logicalTs: '1750000000000-000001', createdAt: '2025-06-01T00:00:00.000Z',
    })
  }

  it('drops a member_join without an admission', async () => {
    const carol = await makeUser()
    const join = await signedRow(carol, {
      id: 'mut-carol-join', type: 'member_join', targetId: 'user-carol', channelId: '__server__',
      authorId: 'user-carol',
      newContent: JSON.stringify({ userId: 'user-carol', serverId: 'srv-1', publicSignKey: carol.pub, publicDHKey: 'dh', roles: ['member'] }),
      logicalTs: '1750000000000-000001', createdAt: '2025-06-01T00:00:00.000Z',
    })
    await push('__server__', [join])
    expect(savedIds()).toEqual([])
  })

  it('accepts a join whose admitter joins later in the same batch', async () => {
    const carol = await makeUser()
    const dave  = await makeUser()
    // carol was admitted by dave, dave by bob; carol's join comes first on the wire
    const carolJoin = await admittedJoin(carol, 'user-carol', dave, 'user-dave')
    const daveJoin  = await admittedJoin(dave, 'user-dave', bob, 'user-bob')
    await push('__server__', [carolJoin, daveJoin])
    expect(savedIds()).toEqual(['mut-user-dave-join', 'mut-user-carol-join'])
  })

  it('drops a channel_delete by a plain member, stores the owner\'s', async () => {
    const del = (user: User, authorId: string) => signedRow(user, {
      id: `mut-del-${authorId}`, type: 'channel_delete', targetId: 'chan-1', channelId: '__server__',
      authorId, newContent: JSON.stringify({ serverId: 'srv-1' }),
      logicalTs: '1750000000000-000004', createdAt: '2025-06-01T00:00:00.000Z',
    })
    await push('__server__', [await del(bob, 'user-bob'), await del(alice, 'user-alice')])
    expect(savedIds()).toEqual(['mut-del-user-alice'])
    expect(mockApplyChannelMutation).toHaveBeenCalledTimes(1)
  })

  it('applies member_join before later rows of the same batch that need its key', async () => {
    const carol = await makeUser()
    const profile = await signedRow(carol, {
      id: 'mut-carol-profile', type: 'member_profile_update', targetId: 'user-carol', channelId: '__server__',
      authorId: 'user-carol', newContent: JSON.stringify({ serverId: 'srv-1', bio: 'hi' }),
      logicalTs: '1750000000000-000003', createdAt: '2025-06-01T00:00:00.000Z',
    })
    const join = await admittedJoin(carol, 'user-carol', bob, 'user-bob')
    // The profile update is first on the wire; the join must still be applied first.
    await push('__server__', [profile, join])
    expect(savedIds()).toEqual(['mut-user-carol-join', 'mut-carol-profile'])
    expect(mockUpdateMemberProfile).toHaveBeenCalledWith('srv-1', 'user-carol', expect.objectContaining({ bio: 'hi' }))
  })
})
