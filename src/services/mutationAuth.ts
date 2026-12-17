/**
 * mutationAuth — sign mutations at creation and authorize them on receive
 * (spec 08 §5, permissions per spec 11). One helper serves both receive paths: the live `mutation`
 * data-channel message (`networkStore.handleMutationMessage`) and history
 * sync (`syncService._onPush`, mutations branch).
 *
 * A mutation is applied only when `authorizeMutation` returns `ok`. Unsigned
 * mutations are rejected outright; there is no compatibility path.
 */

import { invoke } from '@tauri-apps/api/core'
import type { MemberAdmission, Mutation, MutationRow } from '@/types/core'
import { cryptoService } from './cryptoService'
import { canAssignRole, hasPermission, outranks } from '@/utils/permissions'
import type { PermissionContext, PermissionFlag } from '@/utils/permissions'

/** Version tag inside the signed payload, so the signed field set can change later. */
export const MUTATION_SIG_VERSION = 1

/** `channelId` values that are not a real channel (server-scope / no channel). */
function isPseudoChannel(channelId: string): boolean {
  return channelId === '__server__' || channelId === ''
}

/**
 * The exact object that is signed. Absent optional fields are `null` (never
 * `undefined`), so a mutation from the wire (key absent), from a DB row (`null`)
 * and from local creation (`undefined`) all canonicalize to the same string.
 * `verified` and `sig` are local/transport fields and are not signed.
 */
export function mutationSigningPayload(m: Mutation): Record<string, unknown> {
  return {
    v:          MUTATION_SIG_VERSION,
    id:         m.id,
    type:       m.type,
    targetId:   m.targetId,
    channelId:  m.channelId,
    authorId:   m.authorId,
    newContent: m.newContent ?? null,
    emojiId:    m.emojiId ?? null,
    logicalTs:  m.logicalTs,
    createdAt:  m.createdAt,
  }
}

/** Sign a locally-authored mutation with the identity key held by `cryptoService`. */
export function signMutation(m: Omit<Mutation, 'sig' | 'verified'>): Mutation {
  const unsigned: Mutation = { ...m, verified: true }
  const { __sig } = cryptoService.signJson(mutationSigningPayload(unsigned))
  return { ...unsigned, sig: __sig }
}

/** True when `m.sig` is a valid signature over `m` by `publicSignKey`. */
export function verifyMutationSignature(m: Mutation, publicSignKey: string): boolean {
  if (!m.sig || !publicSignKey) return false
  // `__pub` is the key we already trust for the author — never one sent by the peer.
  const signed = { ...mutationSigningPayload(m), __sig: m.sig, __pub: publicSignKey }
  return cryptoService.verifyJsonSignature(signed) === publicSignKey
}

// ── Row / wire conversion ────────────────────────────────────────────────────

export function mutationToRow(m: Mutation): MutationRow {
  return {
    id:          m.id,
    type:        m.type,
    target_id:   m.targetId,
    channel_id:  m.channelId,
    author_id:   m.authorId,
    new_content: m.newContent ?? null,
    emoji_id:    m.emojiId ?? null,
    logical_ts:  m.logicalTs,
    created_at:  m.createdAt,
    verified:    m.verified,
    sig:         m.sig ?? null,
  }
}

/** Raw wire object → Mutation. `verified` is always false until authorized. */
export function wireToUnverifiedMutation(raw: Record<string, unknown>): Mutation {
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
  return {
    id:         str(raw.id) ?? '',
    type:       (str(raw.type) ?? '') as Mutation['type'],
    targetId:   str(raw.targetId) ?? '',
    channelId:  str(raw.channelId) ?? '',
    authorId:   str(raw.authorId) ?? '',
    newContent: str(raw.newContent),
    emojiId:    str(raw.emojiId),
    logicalTs:  str(raw.logicalTs) ?? '',
    createdAt:  str(raw.createdAt) ?? '',
    verified:   false,
    sig:        str(raw.sig),
  }
}

/** Wire form of a mutation (no local-only `verified` flag). */
export function serializeMutation(m: Mutation): Record<string, unknown> {
  return {
    id: m.id, type: m.type, targetId: m.targetId,
    channelId: m.channelId, authorId: m.authorId,
    newContent: m.newContent, emojiId: m.emojiId,
    logicalTs: m.logicalTs, createdAt: m.createdAt, sig: m.sig,
  }
}

// ── Join admission (spec 11 §4.1) ────────────────────────────────────────────

/**
 * Domain tag inside the signed admission, so an admission signature can never
 * be confused with a mutation signature or any other `signJson` payload.
 */
const ADMISSION_KIND = 'hexfield/member-admission'

function admissionSigningPayload(a: Omit<MemberAdmission, 'sig'>): Record<string, unknown> {
  return {
    kind:          ADMISSION_KIND,
    v:             a.v,
    serverId:      a.serverId,
    userId:        a.userId,
    publicSignKey: a.publicSignKey,
    publicDHKey:   a.publicDHKey,
    admittedBy:    a.admittedBy,
    issuedAt:      a.issuedAt,
  }
}

/** Sign an admission for a joiner with the local identity key (the admitting member). */
export function signAdmission(fields: Omit<MemberAdmission, 'sig' | 'v'>): MemberAdmission {
  const unsigned: Omit<MemberAdmission, 'sig'> = { v: 1, ...fields }
  const { __sig } = cryptoService.signJson(admissionSigningPayload(unsigned))
  return { ...unsigned, sig: __sig }
}

/** True when `a.sig` is a valid signature over `a` by `publicSignKey`. */
export function verifyAdmissionSignature(a: MemberAdmission, publicSignKey: string): boolean {
  if (!a.sig || !publicSignKey) return false
  const signed = { ...admissionSigningPayload(a), __sig: a.sig, __pub: publicSignKey }
  return cryptoService.verifyJsonSignature(signed) === publicSignKey
}

/** Parse an admission from untrusted JSON; null when any field is missing or mistyped. */
export function parseAdmission(raw: unknown): MemberAdmission | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const fields = ['serverId', 'userId', 'publicSignKey', 'publicDHKey', 'admittedBy', 'issuedAt', 'sig'] as const
  if (r.v !== 1 || fields.some(f => typeof r[f] !== 'string' || !r[f])) return null
  return {
    v: 1,
    serverId:      r.serverId as string,
    userId:        r.userId as string,
    publicSignKey: r.publicSignKey as string,
    publicDHKey:   r.publicDHKey as string,
    admittedBy:    r.admittedBy as string,
    issuedAt:      r.issuedAt as string,
    sig:           r.sig as string,
  }
}

// ── Authorization ────────────────────────────────────────────────────────────

/** Mutation types a peer may send. Anything else (and `device_*`, which travel as their own messages) is rejected. */
const SUPPORTED_TYPES = new Set<string>([
  'edit', 'delete', 'reaction_add', 'reaction_remove',
  'server_update', 'server_rebaseline', 'access_mode_update',
  'role_assign', 'role_revoke',
  'channel_create', 'channel_update', 'channel_delete', 'channel_acl_update',
  'member_kick', 'member_ban', 'member_unban',
  'member_join', 'member_profile_update',
  'emoji_add', 'emoji_remove',
  'voice_kick', 'voice_mute', 'voice_unmute',
])

/** `__server__` mutation types whose `targetId` is the server ID (mirrors Rust `SERVER_TARGET_TYPES`). */
const SERVER_TARGET_TYPES = new Set(['server_update', 'access_mode_update', 'server_rebaseline'])

function isGovernanceType(type: string): boolean {
  return type.startsWith('governance_')
}

export interface TargetMessage {
  authorId:  string
  channelId: string
  serverId:  string
}

export interface MemberInfo {
  userId: string
  roles:  string[]
}

/** Local lookups the checks need; injectable for tests. */
export interface MutationAuthDeps {
  /** Known Ed25519 identity keys for a user (own identity, member records). */
  knownSignKeys(userId: string): Promise<string[]>
  /** The target chat message if it is in our DB in `channelId`, else null. */
  getMessage(messageId: string, channelId: string): Promise<TargetMessage | null>
  /** Server a channel belongs to, or null when the channel is unknown. */
  channelServerId(channelId: string): Promise<string | null>
  /** Owner of a server, or null when the server is unknown. */
  serverOwnerId(serverId: string): Promise<string | null>
  /** The user's member record in the server, or null when not a member. */
  getMember(serverId: string, userId: string): Promise<MemberInfo | null>
  /** True when the user is banned from the server. */
  isBanned(serverId: string, userId: string): Promise<boolean>
  /** Who uploaded a custom emoji of the server, or null when the emoji is unknown there. */
  emojiUploader(serverId: string, emojiId: string): Promise<string | null>
}

export interface MutationAuthContext {
  /** Live path: the peer the mutation arrived from. Must equal `authorId`. */
  senderId?: string
  /** Live path: the `serverId` stated on the wire message. */
  serverId?: string
}

export type MutationAuthResult =
  | { ok: true;  mutation: Mutation }
  | { ok: false; reason: string }

function reject(reason: string): MutationAuthResult {
  return { ok: false, reason }
}

function parseContent(m: Mutation): Record<string, unknown> | null {
  if (!m.newContent) return null
  try {
    const v: unknown = JSON.parse(m.newContent)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function contentServerId(m: Mutation): string | null {
  const sid = parseContent(m)?.serverId
  return typeof sid === 'string' && sid ? sid : null
}

/**
 * The server a mutation acts on, from the mutation alone (plus the channel
 * table for real channels). Matches the Rust sync attribution for `__server__`
 * rows. A `serverId` in the content that disagrees with the channel's server
 * makes the mutation unattributable.
 */
async function attributeServer(m: Mutation, deps: MutationAuthDeps): Promise<string | null> {
  if (m.channelId === '__server__') {
    if (SERVER_TARGET_TYPES.has(m.type) || isGovernanceType(m.type)) return m.targetId || null
    return contentServerId(m)
  }
  if (m.channelId === '') return contentServerId(m)
  const sid = await deps.channelServerId(m.channelId)
  const claimed = contentServerId(m)
  if (claimed && claimed !== sid) return null
  return sid
}

/**
 * Check a received mutation. On success the returned copy has `verified: true`.
 *
 * Rules (spec 08 §5, spec 11 §3, §4.1):
 * - `sig` must be present and valid under a key we already know for `authorId`.
 *   Exception: `member_join` introduces the key, so a self-join is verified with
 *   the key in its payload — but only if that key matches any key already known.
 * - Live path: the sending peer must be the author, and a real `channelId` must
 *   belong to the wire's `serverId`.
 * - Every mutation is attributed to one known server (see `attributeServer`);
 *   on the live path that must be the wire's `serverId`. Banned authors are
 *   rejected. Every author except a joiner must be a member (or the owner).
 * - Each type needs the spec 11 permission for it, evaluated with
 *   `hasPermission` against the author's current roles; role, kick, ban and
 *   voice moderation also need the author to outrank the target.
 * - edit / delete / reactions: the target message must be in our DB and in the
 *   mutation's channel. Edit: own message. Delete: own, or MANAGE_MESSAGES.
 *   An unknown target is dropped, not held: it is not persisted, so negentropy
 *   offers it again on the next sync, after the message has arrived.
 * - member_join: author === target === payload.userId; roles other than `member`
 *   only for the server owner; everyone but the owner needs an admission signed
 *   by a member with CREATE_INVITE that names the same user, server and keys.
 */
export async function authorizeMutation(
  m: Mutation,
  ctx: MutationAuthContext = {},
  deps: MutationAuthDeps = defaultDeps,
): Promise<MutationAuthResult> {
  if (!m.id || !m.type || !m.targetId || !m.authorId || !m.logicalTs || !m.createdAt) {
    return reject('missing required field')
  }
  if (typeof m.channelId !== 'string') return reject('missing channelId')
  if (!m.sig) return reject('unsigned')
  if (!SUPPORTED_TYPES.has(m.type) && !isGovernanceType(m.type)) return reject('unsupported mutation type')

  if (ctx.senderId !== undefined && ctx.senderId !== m.authorId) {
    return reject('sender is not the author')
  }

  if (ctx.serverId !== undefined && !isPseudoChannel(m.channelId)) {
    const sid = await deps.channelServerId(m.channelId)
    if (sid !== ctx.serverId) return reject('channel does not belong to server')
  }

  // ── Signature ────────────────────────────────────────────────────────────
  const known = await deps.knownSignKeys(m.authorId)
  let join: JoinPayload | null = null
  if (m.type === 'member_join') {
    const parsed = checkMemberJoinSignature(m, known)
    if (typeof parsed === 'string') return reject(parsed)
    join = parsed
  } else {
    if (known.length === 0) return reject('unknown author key')
    if (!known.some(k => verifyMutationSignature(m, k))) return reject('bad signature')
  }

  // ── Server, ban and membership ───────────────────────────────────────────
  const serverId = await attributeServer(m, deps)
  if (!serverId) return reject('cannot attribute mutation to a server')
  if (ctx.serverId !== undefined && serverId !== ctx.serverId) return reject('mutation for another server')
  const ownerId = await deps.serverOwnerId(serverId)
  if (!ownerId) return reject('unknown server')
  if (await deps.isBanned(serverId, m.authorId)) return reject('author is banned')
  const pctx: PermissionContext = { ownerId }

  if (join) {
    const reason = await checkMemberJoinAdmission(m, join, serverId, ownerId, pctx, deps)
    return reason ? reject(reason) : { ok: true, mutation: { ...m, verified: true } }
  }

  const author = await memberOrOwner(serverId, m.authorId, ownerId, deps)
  if (!author) return reject('author is not a member')

  const reason = await checkPermission(m, serverId, author, pctx, deps)
  if (reason) return reject(reason)
  return { ok: true, mutation: { ...m, verified: true } }
}

async function memberOrOwner(
  serverId: string, userId: string, ownerId: string, deps: MutationAuthDeps,
): Promise<MemberInfo | null> {
  const member = await deps.getMember(serverId, userId)
  if (member) return member
  return userId === ownerId ? { userId, roles: ['owner'] } : null
}

/** Target of a moderation action: its member record, or no roles when it is not (or no longer) a member. */
async function targetSubject(serverId: string, userId: string, deps: MutationAuthDeps): Promise<MemberInfo> {
  return (await deps.getMember(serverId, userId)) ?? { userId, roles: [] }
}

/** Returns a reject reason, or null when the author may perform `m`. */
async function checkPermission(
  m: Mutation,
  serverId: string,
  author: MemberInfo,
  pctx: PermissionContext,
  deps: MutationAuthDeps,
): Promise<string | null> {
  const can = (flag: PermissionFlag, channelId?: string) => hasPermission(author, flag, channelId, pctx)
  const outranksTarget = async () => outranks(author, await targetSubject(serverId, m.targetId, deps), pctx)
  const content = parseContent(m)

  switch (m.type) {
    case 'edit':
    case 'delete':
    case 'reaction_add':
    case 'reaction_remove': {
      const target = await deps.getMessage(m.targetId, m.channelId)
      if (!target) return 'unknown target message'
      if (target.channelId !== m.channelId) return 'target is in another channel'
      if (target.serverId !== serverId) return 'target is in another server'
      if (m.type === 'edit') return target.authorId === m.authorId ? null : 'edit of another user\'s message'
      if (m.type === 'delete') {
        return target.authorId === m.authorId || can('MANAGE_MESSAGES', m.channelId)
          ? null : 'delete of another user\'s message without MANAGE_MESSAGES'
      }
      if (!m.emojiId) return 'reaction without emoji'
      return can('ADD_REACTIONS', m.channelId) ? null : 'missing ADD_REACTIONS'
    }

    case 'server_update':
    case 'access_mode_update':
      return can('MANAGE_SERVER') ? null : 'missing MANAGE_SERVER'

    case 'server_rebaseline':
      return can('ADMINISTRATOR') ? null : 'missing ADMINISTRATOR'

    case 'role_assign':
    case 'role_revoke': {
      const roleName = content?.roleName
      if (typeof roleName !== 'string' || !roleName) return 'role mutation without roleName'
      if (!canAssignRole(author, roleName, pctx)) return `may not ${m.type === 'role_assign' ? 'assign' : 'revoke'} role ${roleName}`
      const target = await deps.getMember(serverId, m.targetId)
      if (!target) return 'role target is not a member'
      return outranks(author, target, pctx) ? null : 'role target is not below the author'
    }

    case 'channel_create': {
      if (!can('MANAGE_CHANNELS')) return 'missing MANAGE_CHANNELS'
      if (content?.id !== m.targetId) return 'channel_create id mismatch'
      const existing = await deps.channelServerId(m.targetId)
      return existing && existing !== serverId ? 'channel belongs to another server' : null
    }

    case 'channel_update':
    case 'channel_delete': {
      if (!can('MANAGE_CHANNELS')) return 'missing MANAGE_CHANNELS'
      return (await deps.channelServerId(m.targetId)) === serverId ? null : 'channel is not in server'
    }

    case 'channel_acl_update':
      if (!can('MANAGE_CHANNELS')) return 'missing MANAGE_CHANNELS'
      return m.targetId === m.channelId ? null : 'channel_acl_update target mismatch'

    case 'member_kick':
      if (!can('MANAGE_MEMBERS')) return 'missing MANAGE_MEMBERS'
      return (await outranksTarget()) ? null : 'kick target is not below the author'

    case 'member_ban':
    case 'member_unban':
      if (!can('BAN_MEMBERS')) return 'missing BAN_MEMBERS'
      return (await outranksTarget()) ? null : 'ban target is not below the author'

    case 'voice_kick':
      if (content?.channelId !== m.channelId) return 'voice_kick channel mismatch'
      if (!can('MANAGE_MEMBERS')) return 'missing MANAGE_MEMBERS'
      return (await outranksTarget()) ? null : 'voice target is not below the author'

    case 'voice_mute':
    case 'voice_unmute':
      if (!can('MANAGE_MEMBERS')) return 'missing MANAGE_MEMBERS'
      return (await outranksTarget()) ? null : 'voice target is not below the author'

    case 'emoji_add':
      if (!can('UPLOAD_EMOJI')) return 'missing UPLOAD_EMOJI'
      if (content?.id !== m.targetId) return 'emoji_add id mismatch'
      return content?.uploadedBy === undefined || content.uploadedBy === m.authorId
        ? null : 'emoji_add uploadedBy is not the author'

    case 'emoji_remove': {
      if (can('MANAGE_SERVER')) return null
      const uploader = await deps.emojiUploader(serverId, m.targetId)
      return uploader === m.authorId && can('UPLOAD_EMOJI') ? null : 'emoji_remove needs MANAGE_SERVER or own emoji'
    }

    case 'member_profile_update':
      return m.targetId === m.authorId ? null : 'profile update for another user'

    default:
      // governance_*: any member; the governance pipeline checks its own rules.
      return isGovernanceType(m.type) ? null : 'unsupported mutation type'
  }
}

interface JoinPayload {
  userId:        string
  serverId:      string
  publicSignKey: string
  publicDHKey:   string
  roles:         unknown[]
  admission:     unknown
}

/** Parse and signature-check a `member_join`. Returns the payload, or a reject reason. */
function checkMemberJoinSignature(m: Mutation, known: string[]): JoinPayload | string {
  if (m.targetId !== m.authorId) return 'member_join for another user'
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(m.newContent ?? '')
  } catch {
    return 'member_join payload is not JSON'
  }
  if (!payload || typeof payload !== 'object') return 'member_join payload is not an object'
  if (payload.userId !== m.authorId) return 'member_join userId mismatch'
  if (typeof payload.serverId !== 'string' || !payload.serverId) return 'member_join without serverId'
  const introducedKey = payload.publicSignKey
  if (typeof introducedKey !== 'string' || !introducedKey) return 'member_join without publicSignKey'
  // Key replacement: a join may not introduce a different key for a user we already know.
  if (known.length > 0 && !known.includes(introducedKey)) return 'member_join key conflicts with known key'
  if (!verifyMutationSignature(m, introducedKey)) return 'bad signature'
  return {
    userId:        m.authorId,
    serverId:      payload.serverId,
    publicSignKey: introducedKey,
    publicDHKey:   typeof payload.publicDHKey === 'string' ? payload.publicDHKey : '',
    roles:         Array.isArray(payload.roles) ? payload.roles : [],
    admission:     payload.admission,
  }
}

/** Roles and join proof of a signature-checked `member_join`. Returns a reject reason or null. */
async function checkMemberJoinAdmission(
  m: Mutation,
  join: JoinPayload,
  serverId: string,
  ownerId: string,
  pctx: PermissionContext,
  deps: MutationAuthDeps,
): Promise<string | null> {
  const isOwner = m.authorId === ownerId
  if (join.roles.some(r => r !== 'member') && !isOwner) return 'member_join claims elevated roles'
  // The owner's join is its own proof: the server record names the owner.
  if (isOwner) return null

  const admission = parseAdmission(join.admission)
  if (!admission) return 'member_join without admission'
  if (admission.serverId !== serverId || admission.userId !== m.authorId ||
      admission.publicSignKey !== join.publicSignKey || admission.publicDHKey !== join.publicDHKey) {
    return 'admission does not match the join'
  }
  if (admission.admittedBy === m.authorId) return 'self-signed admission'
  const admitter = await memberOrOwner(serverId, admission.admittedBy, ownerId, deps)
  if (!admitter) return 'admitter is not a member'
  if (await deps.isBanned(serverId, admission.admittedBy)) return 'admitter is banned'
  if (!hasPermission(admitter, 'CREATE_INVITE', undefined, pctx)) return 'admitter may not admit members'
  const admitterKeys = await deps.knownSignKeys(admission.admittedBy)
  if (!admitterKeys.some(k => verifyAdmissionSignature(admission, k))) return 'bad admission signature'
  return null
}

// ── Default (store/DB-backed) lookups ────────────────────────────────────────

export const defaultDeps: MutationAuthDeps = {
  async knownSignKeys(userId) {
    const { useIdentityStore } = await import('@/stores/identityStore')
    const identity = useIdentityStore()
    // Our own mutations must carry our own identity key and nothing else.
    if (identity.userId && userId === identity.userId) {
      return identity.publicSignKey ? [identity.publicSignKey] : []
    }
    const keys = new Set<string>()
    const { useServersStore } = await import('@/stores/serversStore')
    for (const byUser of Object.values(useServersStore().members)) {
      const k = byUser[userId]?.publicSignKey
      if (k) keys.add(k)
    }
    const fromDb = await invoke<string[]>('db_get_member_sign_keys', { userId }).catch(() => [])
    for (const k of fromDb ?? []) if (k) keys.add(k)
    return [...keys]
  },

  async getMessage(messageId, channelId) {
    // sync_get_messages only returns rows of the given channel, so a target in
    // another channel reads as unknown and is rejected either way.
    const serverId = await this.channelServerId(channelId)
    if (!serverId) return null
    const rows = await invoke<Array<{ author_id: string; channel_id: string; server_id: string }>>(
      'sync_get_messages', { serverId, channelId, ids: [messageId] },
    ).catch(() => [])
    const r = rows?.[0]
    return r ? { authorId: r.author_id, channelId: r.channel_id, serverId: r.server_id } : null
  },

  async channelServerId(channelId) {
    const { useChannelsStore } = await import('@/stores/channelsStore')
    for (const [serverId, list] of Object.entries(useChannelsStore().channels)) {
      if (list.some(c => c.id === channelId)) return serverId
    }
    return (await invoke<string | null>('db_get_channel_server', { channelId }).catch(() => null)) ?? null
  },

  async serverOwnerId(serverId) {
    const { useServersStore } = await import('@/stores/serversStore')
    return useServersStore().servers[serverId]?.ownerId || null
  },

  async getMember(serverId, userId) {
    const { useServersStore } = await import('@/stores/serversStore')
    const m = useServersStore().members[serverId]?.[userId]
    if (m) return { userId, roles: [...m.roles] }
    // The in-memory map can be partial; read the DB without replacing the map.
    const rows = await invoke<Array<{ user_id: string; roles: string | null }>>('db_load_members', { serverId })
      .catch(() => [])
    const row = (rows ?? []).find(r => r.user_id === userId)
    if (!row) return null
    let roles: unknown = []
    try { roles = JSON.parse(row.roles ?? '[]') } catch { roles = [] }
    return { userId, roles: Array.isArray(roles) ? roles.filter((r): r is string => typeof r === 'string') : [] }
  },

  async isBanned(serverId, userId) {
    // A failed lookup counts as banned: refusing is the safe default.
    return invoke<boolean>('db_is_banned', { serverId, userId }).catch(() => true)
  },

  async emojiUploader(serverId, emojiId) {
    const { useEmojiStore } = await import('@/stores/emojiStore')
    const emojiStore = useEmojiStore()
    if (!emojiStore.custom[serverId]) await emojiStore.loadEmoji(serverId).catch(() => {})
    return emojiStore.custom[serverId]?.[emojiId]?.uploadedBy ?? null
  },
}
