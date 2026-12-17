// @vitest-environment node
/**
 * mutationAuth — signing at creation and the shared receive-side checks used by
 * both the live mutation path and history sync (spec 08 §5).
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'
import type { Mutation } from '@/types/core'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

import { cryptoService } from '@/services/cryptoService'
import {
  signMutation,
  signAdmission,
  verifyAdmissionSignature,
  parseAdmission,
  verifyMutationSignature,
  authorizeMutation,
  mutationToRow,
  wireToUnverifiedMutation,
  serializeMutation,
} from '@/services/mutationAuth'
import type { MutationAuthDeps, TargetMessage } from '@/services/mutationAuth'

// The singleton holds one identity at a time; switch between generated users.
interface TestUser { id: string; signSecret: string; dhSecret: string; pub: string }
async function makeUser(id: string): Promise<TestUser> {
  const { signSecret, dhSecret } = await cryptoService.generateKeys()
  return { id, signSecret, dhSecret, pub: cryptoService.getPublicSignKey() }
}
async function as<T>(user: TestUser, fn: () => T): Promise<T> {
  await cryptoService.loadKeys(user.signSecret, user.dhSecret)
  return fn()
}

let alice: TestUser
let bob: TestUser
let mallory: TestUser
let moddy: TestUser

const MSG_BY_ALICE: TargetMessage = { authorId: 'alice', channelId: 'ch-1', serverId: 'srv-1' }

// srv-1 is owned by alice; bob and mallory are members, moddy is a moderator.
const MEMBERS: Record<string, Record<string, string[]>> = {
  'srv-1': { alice: ['owner', 'admin'], bob: ['member'], mallory: ['member'], moddy: ['moderator'] },
  'srv-2': { mallory: ['admin'] },
}

function deps(overrides: Partial<MutationAuthDeps> = {}): MutationAuthDeps {
  const keys: Record<string, string[]> = {
    alice: [alice.pub], bob: [bob.pub], mallory: [mallory.pub], moddy: [moddy.pub],
  }
  const channels: Record<string, string> = { 'ch-1': 'srv-1', 'ch-2': 'srv-1', 'ch-other': 'srv-2' }
  return {
    knownSignKeys:   async (userId) => keys[userId] ?? [],
    getMessage:      async (id) => (id === 'msg-1' ? MSG_BY_ALICE : null),
    channelServerId: async (channelId) => channels[channelId] ?? null,
    serverOwnerId:   async (serverId) => (serverId === 'srv-1' ? 'alice' : serverId === 'srv-2' ? 'mallory' : null),
    getMember:       async (serverId, userId) => {
      const roles = MEMBERS[serverId]?.[userId]
      return roles ? { userId, roles: [...roles] } : null
    },
    isBanned:        async () => false,
    emojiUploader:   async (serverId, emojiId) => (serverId === 'srv-1' && emojiId === 'emo-bob' ? 'bob' : null),
    ...overrides,
  }
}

function base(authorId: string, over: Partial<Mutation> = {}): Omit<Mutation, 'sig' | 'verified'> {
  return {
    id:        `mut-${authorId}-${over.type ?? 'edit'}`,
    type:      'edit',
    targetId:  'msg-1',
    channelId: 'ch-1',
    authorId,
    newContent: 'edited',
    logicalTs: '1750000000000-000001',
    createdAt: '2025-06-01T00:00:00.000Z',
    ...over,
  }
}

/** Simulate transit: wire JSON → receiver's unverified Mutation. */
function transit(m: Mutation): Mutation {
  return wireToUnverifiedMutation(JSON.parse(JSON.stringify(serializeMutation(m))))
}

beforeAll(async () => {
  await cryptoService.init()
  alice   = await makeUser('alice')
  bob     = await makeUser('bob')
  mallory = await makeUser('mallory')
  moddy   = await makeUser('moddy')
})

describe('signMutation / verifyMutationSignature', () => {
  it('sign → verify round-trip, including after wire transit and a DB row', async () => {
    const m = await as(alice, () => signMutation(base('alice')))
    expect(m.sig).toBeTruthy()
    expect(m.verified).toBe(true)
    expect(verifyMutationSignature(m, alice.pub)).toBe(true)
    expect(verifyMutationSignature(transit(m), alice.pub)).toBe(true)

    // A DB row carries nulls for absent optional fields; they sign the same.
    const row = mutationToRow(m)
    expect(row.emoji_id).toBeNull()
    expect(row.sig).toBe(m.sig)
  })

  it('rejects a signature under a different key', async () => {
    const m = await as(alice, () => signMutation(base('alice')))
    expect(verifyMutationSignature(m, bob.pub)).toBe(false)
  })

  it('rejects any change to a signed field', async () => {
    const m = await as(alice, () => signMutation(base('alice')))
    expect(verifyMutationSignature({ ...m, newContent: 'tampered' }, alice.pub)).toBe(false)
    expect(verifyMutationSignature({ ...m, channelId: 'ch-other' }, alice.pub)).toBe(false)
    expect(verifyMutationSignature({ ...m, emojiId: 'x' }, alice.pub)).toBe(false)
  })
})

describe('authorizeMutation', () => {
  it('accepts a valid own edit and marks it verified', async () => {
    const m = await as(alice, () => signMutation(base('alice')))
    const res = await authorizeMutation(transit(m), { senderId: 'alice', serverId: 'srv-1' }, deps())
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.mutation.verified).toBe(true)
  })

  it('never trusts the verified flag from the wire', async () => {
    const m = await as(alice, () => signMutation(base('alice')))
    const received = transit(m)
    expect(received.verified).toBe(false)
  })

  it('rejects an unsigned mutation', async () => {
    const res = await authorizeMutation({ ...base('alice'), verified: true }, {}, deps())
    expect(res).toEqual({ ok: false, reason: 'unsigned' })
  })

  it('rejects a bad signature (signed by someone else, claiming alice)', async () => {
    const forged = await as(mallory, () => signMutation(base('alice')))
    const res = await authorizeMutation(transit(forged), {}, deps())
    expect(res).toEqual({ ok: false, reason: 'bad signature' })
  })

  it('rejects a mutation from an author with no known key', async () => {
    const m = await as(mallory, () => signMutation(base('mallory')))
    const res = await authorizeMutation(transit(m), {}, deps({ knownSignKeys: async () => [] }))
    expect(res).toEqual({ ok: false, reason: 'unknown author key' })
  })

  it('rejects an edit of someone else\'s message (validly signed by the editor)', async () => {
    const m = await as(bob, () => signMutation(base('bob')))
    const res = await authorizeMutation(transit(m), { senderId: 'bob' }, deps())
    expect(res.ok).toBe(false)
  })

  it('rejects a delete of someone else\'s message by a non-admin', async () => {
    const m = await as(bob, () => signMutation(base('bob', { type: 'delete', newContent: undefined })))
    const res = await authorizeMutation(transit(m), {}, deps())
    expect(res.ok).toBe(false)
  })

  it('accepts a delete of someone else\'s message by a server admin', async () => {
    const target: TargetMessage = { authorId: 'bob', channelId: 'ch-1', serverId: 'srv-1' }
    const m = await as(alice, () => signMutation(base('alice', { type: 'delete', newContent: undefined })))
    const res = await authorizeMutation(transit(m), {}, deps({ getMessage: async () => target }))
    expect(res.ok).toBe(true)
  })

  it('drops an edit whose target message is unknown', async () => {
    const m = await as(alice, () => signMutation(base('alice', { targetId: 'msg-missing' })))
    const res = await authorizeMutation(transit(m), {}, deps())
    expect(res).toEqual({ ok: false, reason: 'unknown target message' })
  })

  it('rejects a mutation whose target message is in another channel', async () => {
    const m = await as(alice, () => signMutation(base('alice', { channelId: 'ch-2' })))
    const res = await authorizeMutation(transit(m), {}, deps())
    expect(res).toEqual({ ok: false, reason: 'target is in another channel' })
  })

  it('live path: rejects when the sending peer is not the author', async () => {
    const m = await as(alice, () => signMutation(base('alice')))
    const res = await authorizeMutation(transit(m), { senderId: 'mallory' }, deps())
    expect(res).toEqual({ ok: false, reason: 'sender is not the author' })
  })

  it('live path: drops a mutation whose channel is not in the stated server', async () => {
    const m = await as(alice, () => signMutation(base('alice')))
    const res = await authorizeMutation(transit(m), { serverId: 'srv-2' }, deps())
    expect(res).toEqual({ ok: false, reason: 'channel does not belong to server' })
  })

  it('reactions: accepted from the reacting user, rejected when claimed for another', async () => {
    const own = await as(bob, () => signMutation(base('bob', { type: 'reaction_add', newContent: undefined, emojiId: '👍' })))
    expect((await authorizeMutation(transit(own), { senderId: 'bob' }, deps())).ok).toBe(true)

    const asAlice = await as(bob, () => signMutation(base('alice', { type: 'reaction_add', newContent: undefined, emojiId: '👍' })))
    expect(await authorizeMutation(transit(asAlice), {}, deps())).toEqual({ ok: false, reason: 'bad signature' })
  })

  it('member_profile_update must be about the author', async () => {
    const m = await as(bob, () => signMutation(base('bob', { type: 'member_profile_update', targetId: 'alice', channelId: '__server__', newContent: '{}' })))
    expect((await authorizeMutation(transit(m), {}, deps())).ok).toBe(false)
  })

  it('server-level mutations require a valid signature', async () => {
    const good = await as(alice, () => signMutation(base('alice', { type: 'server_update', targetId: 'srv-1', channelId: '__server__', newContent: '{"name":"X"}' })))
    expect((await authorizeMutation(transit(good), { serverId: 'srv-1' }, deps())).ok).toBe(true)
    expect((await authorizeMutation({ ...transit(good), sig: undefined }, {}, deps())).ok).toBe(false)
  })

  describe('member_join', () => {
    interface JoinOpts { roles?: string[]; dh?: string; admission?: unknown; serverId?: string }
    function join(userId: string, pub: string, opts: JoinOpts = {}) {
      return base(userId, {
        type: 'member_join', targetId: userId, channelId: '__server__',
        newContent: JSON.stringify({
          userId, serverId: opts.serverId ?? 'srv-1', publicSignKey: pub, publicDHKey: opts.dh ?? 'dh',
          roles: opts.roles ?? ['member'], ...(opts.admission !== undefined ? { admission: opts.admission } : {}),
        }),
      })
    }
    /** Admission for `user` signed by `admitter` (the identity loaded when called). */
    function admit(admitter: TestUser, userId: string, pub: string, over: Record<string, unknown> = {}) {
      return { ...signAdmission({
        serverId: 'srv-1', userId, publicSignKey: pub, publicDHKey: 'dh',
        admittedBy: admitter.id, issuedAt: '2025-06-01T00:00:00.000Z',
      }), ...over }
    }
    const carolDeps = () => deps({ knownSignKeys: async (u) => (u === 'carol' ? [] : ({ alice: [alice.pub], bob: [bob.pub] } as Record<string, string[]>)[u] ?? []) })

    it('accepts a self-join from a new user with an admission by a member', async () => {
      const carol = await makeUser('carol')
      const admission = await as(bob, () => admit(bob, 'carol', carol.pub))
      const m = await as(carol, () => signMutation(join('carol', carol.pub, { admission })))
      expect((await authorizeMutation(transit(m), { senderId: 'carol', serverId: 'srv-1' }, carolDeps())).ok).toBe(true)
    })

    it('rejects a self-join with no admission', async () => {
      const carol = await makeUser('carol')
      const m = signMutation(join('carol', carol.pub))
      expect(await authorizeMutation(transit(m), { senderId: 'carol' }, carolDeps()))
        .toEqual({ ok: false, reason: 'member_join without admission' })
    })

    it('rejects a self-signed admission', async () => {
      const carol = await makeUser('carol')
      const admission = admit(carol, 'carol', carol.pub)
      const m = signMutation(join('carol', carol.pub, { admission }))
      const res = await authorizeMutation(transit(m), {}, carolDeps())
      expect(res).toEqual({ ok: false, reason: 'self-signed admission' })
    })

    it('rejects an admission by a non-member', async () => {
      const carol = await makeUser('carol')
      const eve = await makeUser('eve')
      const admission = await as(eve, () => admit(eve, 'carol', carol.pub))
      const m = await as(carol, () => signMutation(join('carol', carol.pub, { admission })))
      expect(await authorizeMutation(transit(m), {}, carolDeps()))
        .toEqual({ ok: false, reason: 'admitter is not a member' })
    })

    it('rejects an admission signed by someone other than the named admitter', async () => {
      const carol = await makeUser('carol')
      const admission = await as(mallory, () => admit(bob, 'carol', carol.pub))  // claims bob, signed by mallory
      const m = await as(carol, () => signMutation(join('carol', carol.pub, { admission })))
      expect(await authorizeMutation(transit(m), {}, carolDeps()))
        .toEqual({ ok: false, reason: 'bad admission signature' })
    })

    it('rejects an admission for other keys, another user or another server', async () => {
      const carol = await makeUser('carol')
      const forDave = await as(bob, () => admit(bob, 'dave', carol.pub))
      const otherKey = await as(bob, () => admit(bob, 'carol', bob.pub))
      const otherDh = await as(bob, () => admit(bob, 'carol', carol.pub))
      const otherServer = await as(bob, () => signAdmission({
        serverId: 'srv-2', userId: 'carol', publicSignKey: carol.pub, publicDHKey: 'dh',
        admittedBy: 'bob', issuedAt: '2025-06-01T00:00:00.000Z',
      }))
      for (const [admission, dh] of [[forDave, 'dh'], [otherKey, 'dh'], [otherDh, 'dh-other'], [otherServer, 'dh']] as const) {
        const m = await as(carol, () => signMutation(join('carol', carol.pub, { admission, dh })))
        expect(await authorizeMutation(transit(m), {}, carolDeps()))
          .toEqual({ ok: false, reason: 'admission does not match the join' })
      }
    })

    it('rejects a tampered admission and a malformed one', async () => {
      const carol = await makeUser('carol')
      const tampered = await as(bob, () => admit(bob, 'carol', carol.pub, { issuedAt: '2030-01-01T00:00:00.000Z' }))
      const m1 = await as(carol, () => signMutation(join('carol', carol.pub, { admission: tampered })))
      expect(await authorizeMutation(transit(m1), {}, carolDeps()))
        .toEqual({ ok: false, reason: 'bad admission signature' })
      const m2 = await as(carol, () => signMutation(join('carol', carol.pub, { admission: { v: 1, userId: 'carol' } })))
      expect(await authorizeMutation(transit(m2), {}, carolDeps()))
        .toEqual({ ok: false, reason: 'member_join without admission' })
    })

    it('rejects a join by a banned user, and an admission by a banned member', async () => {
      const carol = await makeUser('carol')
      const admission = await as(bob, () => admit(bob, 'carol', carol.pub))
      const m = await as(carol, () => signMutation(join('carol', carol.pub, { admission })))
      expect(await authorizeMutation(transit(m), {}, { ...carolDeps(), isBanned: async (_s, u) => u === 'carol' }))
        .toEqual({ ok: false, reason: 'author is banned' })
      expect(await authorizeMutation(transit(m), {}, { ...carolDeps(), isBanned: async (_s, u) => u === 'bob' }))
        .toEqual({ ok: false, reason: 'admitter is banned' })
    })

    it('rejects a join for an unknown server, or for another server than the wire', async () => {
      const carol = await makeUser('carol')
      const m = await as(carol, () => signMutation(join('carol', carol.pub, { serverId: 'srv-x' })))
      expect(await authorizeMutation(transit(m), {}, carolDeps())).toEqual({ ok: false, reason: 'unknown server' })
      const m2 = await as(carol, () => signMutation(join('carol', carol.pub)))
      expect(await authorizeMutation(transit(m2), { serverId: 'srv-2' }, carolDeps()))
        .toEqual({ ok: false, reason: 'mutation for another server' })
    })

    it('owner join needs no admission', async () => {
      const owner = await as(alice, () => signMutation(join('alice', alice.pub, { roles: ['owner', 'admin'] })))
      expect((await authorizeMutation(transit(owner), {}, deps())).ok).toBe(true)
    })

    it('rejects a join that replaces the known key of an existing user', async () => {
      const m = await as(mallory, () => signMutation(join('alice', mallory.pub)))
      expect(await authorizeMutation(transit(m), {}, deps()))
        .toEqual({ ok: false, reason: 'member_join key conflicts with known key' })
    })

    it('rejects a join signed by a key other than the one it introduces', async () => {
      const m = await as(mallory, () => signMutation(join('carol', bob.pub)))
      expect(await authorizeMutation(transit(m), {}, carolDeps())).toEqual({ ok: false, reason: 'bad signature' })
    })

    it('rejects a join claiming admin by a non-owner', async () => {
      const admission = await as(alice, () => admit(alice, 'bob', bob.pub))
      const bobAdmin = await as(bob, () => signMutation(join('bob', bob.pub, { roles: ['admin'], admission })))
      expect(await authorizeMutation(transit(bobAdmin), {}, deps()))
        .toEqual({ ok: false, reason: 'member_join claims elevated roles' })
    })

    it('rejects a join authored on behalf of another user', async () => {
      const m = await as(bob, () => signMutation({ ...join('carol', bob.pub), authorId: 'bob' }))
      expect(await authorizeMutation(transit(m), {}, deps()))
        .toEqual({ ok: false, reason: 'member_join for another user' })
    })
  })

  describe('permissions (spec 11)', () => {
    const srv = (type: Mutation['type'], over: Partial<Mutation> = {}) =>
      base('x', { type, channelId: '__server__', ...over })
    async function check(user: TestUser, m: Omit<Mutation, 'sig' | 'verified'>, d = deps()) {
      const signed = await as(user, () => signMutation({ ...m, authorId: user.id, id: `${m.id}-${user.id}` }))
      return authorizeMutation(transit(signed), { senderId: user.id }, d)
    }

    it('rejects every mutation from a non-member author', async () => {
      const eve = await makeUser('eve')
      const d = deps({ knownSignKeys: async (u) => (u === 'eve' ? [eve.pub] : []) })
      const res = await check(eve, srv('server_update', { targetId: 'srv-1', newContent: '{"name":"X"}' }), d)
      expect(res).toEqual({ ok: false, reason: 'author is not a member' })
    })

    it('rejects every mutation from a banned author', async () => {
      const res = await check(alice, srv('server_update', { targetId: 'srv-1', newContent: '{}' }),
        deps({ isBanned: async (_s, u) => u === 'alice' }))
      expect(res).toEqual({ ok: false, reason: 'author is banned' })
    })

    it('rejects unsupported types and device mutations', async () => {
      expect(await check(alice, srv('device_attest', { targetId: 'dev', newContent: '{"serverId":"srv-1"}' })))
        .toEqual({ ok: false, reason: 'unsupported mutation type' })
      expect(await check(alice, srv('bogus' as Mutation['type'], { targetId: 'srv-1' })))
        .toEqual({ ok: false, reason: 'unsupported mutation type' })
    })

    it('rejects a server-level mutation that cannot be attributed to a server', async () => {
      expect(await check(alice, srv('channel_delete', { targetId: 'ch-1', newContent: undefined })))
        .toEqual({ ok: false, reason: 'cannot attribute mutation to a server' })
    })

    it('server_update / access_mode_update need MANAGE_SERVER', async () => {
      for (const type of ['server_update', 'access_mode_update'] as const) {
        const m = srv(type, { targetId: 'srv-1', newContent: '{"name":"X"}' })
        expect((await check(alice, m)).ok).toBe(true)
        expect(await check(bob, m)).toEqual({ ok: false, reason: 'missing MANAGE_SERVER' })
        expect(await check(moddy, m)).toEqual({ ok: false, reason: 'missing MANAGE_SERVER' })
      }
    })

    it('an admin of another server has no permission in this one', async () => {
      const m = srv('server_update', { targetId: 'srv-1', newContent: '{"name":"X"}' })
      expect(await check(mallory, m)).toEqual({ ok: false, reason: 'missing MANAGE_SERVER' })
    })

    it('live path: the attributed server must be the wire server', async () => {
      const signed = await as(alice, () => signMutation({ ...srv('server_update', { targetId: 'srv-2', newContent: '{}' }), authorId: 'alice' }))
      expect(await authorizeMutation(transit(signed), { serverId: 'srv-1' }, deps()))
        .toEqual({ ok: false, reason: 'mutation for another server' })
    })

    it('server_rebaseline needs ADMINISTRATOR', async () => {
      const m = srv('server_rebaseline', { targetId: 'srv-1', newContent: '2025-06-01T00:00:00.000Z' })
      expect((await check(alice, m)).ok).toBe(true)
      expect(await check(moddy, m)).toEqual({ ok: false, reason: 'missing ADMINISTRATOR' })
    })

    it('channel create / update / delete / ACL need MANAGE_CHANNELS', async () => {
      const create = srv('channel_create', { targetId: 'ch-new', newContent: '{"id":"ch-new","serverId":"srv-1","name":"n"}' })
      const update = srv('channel_update', { targetId: 'ch-1', newContent: '{"serverId":"srv-1","name":"n"}' })
      const del    = srv('channel_delete', { targetId: 'ch-1', newContent: '{"serverId":"srv-1"}' })
      const acl    = base('x', { type: 'channel_acl_update', targetId: 'ch-1', channelId: 'ch-1', newContent: '{"channelId":"ch-1"}' })
      for (const m of [create, update, del, acl]) {
        expect((await check(alice, m)).ok).toBe(true)
        expect(await check(bob, m)).toEqual({ ok: false, reason: 'missing MANAGE_CHANNELS' })
      }
    })

    it('channel mutations may not reach a channel of another server', async () => {
      const del = srv('channel_delete', { targetId: 'ch-other', newContent: '{"serverId":"srv-1"}' })
      expect(await check(alice, del)).toEqual({ ok: false, reason: 'channel is not in server' })
      const create = srv('channel_create', { targetId: 'ch-other', newContent: '{"id":"ch-other","serverId":"srv-1"}' })
      expect(await check(alice, create)).toEqual({ ok: false, reason: 'channel belongs to another server' })
      const mismatch = srv('channel_create', { targetId: 'ch-new', newContent: '{"id":"ch-x","serverId":"srv-1"}' })
      expect(await check(alice, mismatch)).toEqual({ ok: false, reason: 'channel_create id mismatch' })
    })

    it('a real-channel mutation whose content names another server is unattributable', async () => {
      const acl = base('x', { type: 'channel_acl_update', targetId: 'ch-1', channelId: 'ch-1', newContent: '{"serverId":"srv-2"}' })
      expect(await check(alice, acl)).toEqual({ ok: false, reason: 'cannot attribute mutation to a server' })
    })

    it('role_assign: owner may grant admin, admins and moderators only below their own role', async () => {
      const grant = (role: string, target = 'bob') =>
        srv('role_assign', { targetId: target, newContent: JSON.stringify({ roleName: role, serverId: 'srv-1' }) })
      expect((await check(alice, grant('admin'))).ok).toBe(true)
      expect((await check(alice, grant('moderator'))).ok).toBe(true)
      expect(await check(alice, grant('owner'))).toEqual({ ok: false, reason: 'may not assign role owner' })
      expect(await check(alice, grant('superuser'))).toEqual({ ok: false, reason: 'may not assign role superuser' })
      // moderator (MANAGE_MEMBERS) may grant only roles below moderator
      expect((await check(moddy, grant('member'))).ok).toBe(true)
      expect(await check(moddy, grant('moderator'))).toEqual({ ok: false, reason: 'may not assign role moderator' })
      expect(await check(moddy, grant('admin'))).toEqual({ ok: false, reason: 'may not assign role admin' })
      // members have no MANAGE_MEMBERS
      expect(await check(bob, grant('moderator', 'mallory'))).toEqual({ ok: false, reason: 'may not assign role moderator' })
    })

    it('role_assign / role_revoke: the target must be a member below the author', async () => {
      const revoke = (target: string, role = 'member') =>
        srv('role_revoke', { targetId: target, newContent: JSON.stringify({ roleName: role, serverId: 'srv-1' }) })
      expect((await check(moddy, revoke('bob'))).ok).toBe(true)
      expect(await check(moddy, revoke('alice'))).toEqual({ ok: false, reason: 'role target is not below the author' })
      expect(await check(alice, revoke('nobody'))).toEqual({ ok: false, reason: 'role target is not a member' })
      expect(await check(alice, srv('role_revoke', { targetId: 'bob', newContent: '{"serverId":"srv-1"}' })))
        .toEqual({ ok: false, reason: 'role mutation without roleName' })
    })

    it('member_kick needs MANAGE_MEMBERS and a lower target', async () => {
      const kick = (target: string) => srv('member_kick', { targetId: target, newContent: '{"serverId":"srv-1"}' })
      expect((await check(alice, kick('bob'))).ok).toBe(true)
      expect((await check(moddy, kick('bob'))).ok).toBe(true)
      expect(await check(moddy, kick('alice'))).toEqual({ ok: false, reason: 'kick target is not below the author' })
      expect(await check(bob, kick('mallory'))).toEqual({ ok: false, reason: 'missing MANAGE_MEMBERS' })
    })

    it('member_ban / member_unban need BAN_MEMBERS', async () => {
      for (const type of ['member_ban', 'member_unban'] as const) {
        const m = srv(type, { targetId: 'bob', newContent: '{"serverId":"srv-1"}' })
        expect((await check(alice, m)).ok).toBe(true)
        expect(await check(moddy, m)).toEqual({ ok: false, reason: 'missing BAN_MEMBERS' })
      }
      // a former member (no record) can still be banned by the owner, never the owner itself
      expect((await check(alice, srv('member_ban', { targetId: 'gone', newContent: '{"serverId":"srv-1"}' }))).ok).toBe(true)
    })

    it('voice moderation needs MANAGE_MEMBERS, a lower target and the stated channel', async () => {
      const mute = srv('voice_mute', { channelId: '', targetId: 'bob', newContent: '{"serverId":"srv-1"}' })
      expect((await check(moddy, mute)).ok).toBe(true)
      expect(await check(bob, { ...mute, targetId: 'mallory' })).toEqual({ ok: false, reason: 'missing MANAGE_MEMBERS' })
      expect(await check(moddy, { ...mute, targetId: 'alice' })).toEqual({ ok: false, reason: 'voice target is not below the author' })
      // no serverId: cannot be attributed
      expect(await check(moddy, { ...mute, newContent: '{}' })).toEqual({ ok: false, reason: 'cannot attribute mutation to a server' })

      const kick = base('x', { type: 'voice_kick', channelId: 'ch-2', targetId: 'bob', newContent: '{"channelId":"ch-2"}' })
      expect((await check(alice, kick)).ok).toBe(true)
      expect(await check(alice, { ...kick, newContent: '{"channelId":"ch-1"}' }))
        .toEqual({ ok: false, reason: 'voice_kick channel mismatch' })
    })

    it('emoji_add needs UPLOAD_EMOJI and names its uploader; emoji_remove needs MANAGE_SERVER or own emoji', async () => {
      const add = srv('emoji_add', { targetId: 'emo-1', newContent: '{"id":"emo-1","serverId":"srv-1","uploadedBy":"bob"}' })
      expect((await check(bob, add)).ok).toBe(true)
      expect(await check(mallory, add)).toEqual({ ok: false, reason: 'emoji_add uploadedBy is not the author' })

      const removeOwn = srv('emoji_remove', { targetId: 'emo-bob', newContent: '{"serverId":"srv-1"}' })
      expect((await check(bob, removeOwn)).ok).toBe(true)
      expect(await check(mallory, removeOwn)).toEqual({ ok: false, reason: 'emoji_remove needs MANAGE_SERVER or own emoji' })
      expect((await check(alice, removeOwn)).ok).toBe(true)
    })

    it('delete of another user\'s message: moderators (MANAGE_MESSAGES) yes, members no', async () => {
      const del = base('x', { type: 'delete', newContent: undefined })
      expect((await check(moddy, del)).ok).toBe(true)
      expect(await check(bob, del)).toEqual({ ok: false, reason: 'delete of another user\'s message without MANAGE_MESSAGES' })
    })

    it('governance mutations need membership only', async () => {
      const g = srv('governance_motion_create' as Mutation['type'], { targetId: 'srv-1', newContent: '{}' })
      expect((await check(bob, g)).ok).toBe(true)
    })
  })
})

describe('admissions', () => {
  it('sign → verify round-trip; another key or a changed field fails', async () => {
    const a = await as(bob, () => signAdmission({
      serverId: 'srv-1', userId: 'carol', publicSignKey: 'k', publicDHKey: 'd', admittedBy: 'bob', issuedAt: 't',
    }))
    expect(verifyAdmissionSignature(a, bob.pub)).toBe(true)
    expect(verifyAdmissionSignature(JSON.parse(JSON.stringify(a)), bob.pub)).toBe(true)
    expect(verifyAdmissionSignature(a, alice.pub)).toBe(false)
    expect(verifyAdmissionSignature({ ...a, userId: 'dave' }, bob.pub)).toBe(false)
    expect(verifyAdmissionSignature({ ...a, sig: '' }, bob.pub)).toBe(false)
  })

  it('an admission signature is not a valid mutation signature (domain separation)', async () => {
    const m = await as(bob, () => signMutation(base('bob')))
    const asAdmission = { v: 1 as const, serverId: 's', userId: 'u', publicSignKey: 'k', publicDHKey: 'd', admittedBy: 'bob', issuedAt: 't', sig: m.sig! }
    expect(verifyAdmissionSignature(asAdmission, bob.pub)).toBe(false)
  })

  it('parseAdmission rejects missing or mistyped fields', () => {
    const ok = { v: 1, serverId: 's', userId: 'u', publicSignKey: 'k', publicDHKey: 'd', admittedBy: 'a', issuedAt: 't', sig: 'x' }
    expect(parseAdmission(ok)).toEqual(ok)
    expect(parseAdmission(null)).toBeNull()
    expect(parseAdmission('str')).toBeNull()
    expect(parseAdmission({ ...ok, v: 2 })).toBeNull()
    expect(parseAdmission({ ...ok, sig: '' })).toBeNull()
    expect(parseAdmission({ ...ok, userId: 5 })).toBeNull()
  })
})
