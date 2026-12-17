import { defineStore } from 'pinia'
import { ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { v7 as uuidv7 } from 'uuid'
import type { Server, ServerMember, Mutation, ServerManifest, JoinRequest, JoinCapsule, PeerEndpoint, MemberAdmission } from '@/types/core'
import { generateHLC } from '@/utils/hlc'
import {
  signMutation, serializeMutation, mutationToRow, signAdmission, parseAdmission, verifyAdmissionSignature, defaultDeps,
} from '@/services/mutationAuth'

export interface InviteCode {
  code: string
  serverId: string
  createdBy: string
  maxUses: number | null
  useCount: number
  expiresAt: string | null  // ISO-8601 or null
  createdAt: string
}

export interface BanRecord {
  serverId:  string
  userId:    string
  bannedBy:  string
  reason:    string | null
  bannedAt:  string
  expiresAt: string | null
}

/** Why a join could not be admitted (sent to the joiner as `server_join_denied.reason`). */
export type AdmitDenyReason = 'not_found' | 'missing_keys' | 'banned' | 'key_conflict'

export type AdmitResult =
  | { ok: true;  admission: MemberAdmission }
  | { ok: false; reason: AdmitDenyReason }

export const useServersStore = defineStore('servers', () => {
  const servers         = ref<Record<string, Server>>({})
  const members         = ref<Record<string, Record<string, ServerMember>>>({})
  const joinedServerIds = ref<string[]>([])
  const activeServerId  = ref<string | null>(null)
  // invite codes: code → InviteCode (DB-backed)
  const inviteCodes     = ref<Map<string, InviteCode>>(new Map())
  const joinRequests    = ref<Record<string, JoinRequest[]>>({})  // keyed by serverId

  async function loadServers() {
    const rows = await invoke<any[]>('db_load_servers')
    for (const row of rows) {
      try {
        const parsed: Server = JSON.parse(row.raw_json)
        servers.value[parsed.id] = parsed
        if (!joinedServerIds.value.includes(parsed.id)) {
          joinedServerIds.value.push(parsed.id)
        }
      } catch {
        // raw_json malformed — skip
      }
    }
    // Load server avatars from key-value store
    for (const serverId of joinedServerIds.value) {
      const dataUrl = await invoke<string | null>('db_load_key', { keyId: `server_avatar_${serverId}` })
        .catch(() => null)
      if (dataUrl && servers.value[serverId]) {
        servers.value[serverId].avatarDataUrl = dataUrl
      }
    }
    // Load server avatar hashes
    for (const serverId of joinedServerIds.value) {
      const hash = await invoke<string | null>('db_load_key', { keyId: `server_avatar_hash_${serverId}` })
        .catch(() => null)
      if (hash && servers.value[serverId]) {
        servers.value[serverId].avatarHash = hash
      }
    }
  }

  async function createServer(name: string, _iconFile?: File): Promise<Server> {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()

    const server: Server = {
      id:           uuidv7(),
      name,
      description:  undefined,
      iconUrl:      undefined,
      ownerId:      identityStore.userId!,
      memberCount:  1,
      createdAt:    new Date().toISOString(),
      inviteCode:   uuidv7().replace(/-/g, '').slice(0, 12),
      customEmoji:  [],
    }

    const row = {
      id:          server.id,
      name:        server.name,
      description: server.description ?? null,
      icon_url:    server.iconUrl ?? null,
      owner_id:    server.ownerId,
      invite_code: server.inviteCode ?? null,
      created_at:  server.createdAt,
      raw_json:    JSON.stringify(server),
    }
    await invoke('db_save_server', { server: row })
    servers.value[server.id] = server
    joinedServerIds.value.push(server.id)

    // Add self as admin member
    const selfMember: ServerMember = {
      userId:       identityStore.userId!,
      serverId:     server.id,
      displayName:  identityStore.displayName || 'Player',
      roles:        ['admin'],
      joinedAt:     server.createdAt,
      publicSignKey: identityStore.publicSignKey ?? '',
      publicDHKey:   identityStore.publicDHKey ?? '',
      onlineStatus:  'online',
    }
    await invoke('db_upsert_member', {
      member: {
        user_id:         selfMember.userId,
        server_id:       selfMember.serverId,
        display_name:    selfMember.displayName,
        roles:           JSON.stringify(selfMember.roles),
        joined_at:       selfMember.joinedAt,
        public_sign_key: selfMember.publicSignKey,
        public_dh_key:   selfMember.publicDHKey,
        online_status:   selfMember.onlineStatus,
      },
    })
    if (!members.value[server.id]) members.value[server.id] = {}
    members.value[server.id][selfMember.userId] = selfMember

    // The owner signs its own member_join so joiners learn the owner's keys via
    // sync. Only the owner may claim the owner/admin roles in a member_join.
    await createMemberJoinMutation({
      userId:        selfMember.userId,
      serverId:      server.id,
      displayName:   selfMember.displayName,
      publicSignKey: selfMember.publicSignKey,
      publicDHKey:   selfMember.publicDHKey,
      roles:         ['owner', 'admin'],
      joinedAt:      server.createdAt,
    })

    return server
  }

  async function fetchMembers(serverId: string) {
    const rows = await invoke<any[]>('db_load_members', { serverId })
    const existing = members.value[serverId] ?? {}
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()
    const uid = identityStore.userId
    const statusKey = uid ? `hexfield_own_status_${uid}` : 'hexfield_own_status'
    const ownStatus = (localStorage.getItem(statusKey) as 'online' | 'idle' | 'dnd' | 'offline' | null) ?? 'online'
    const map: Record<string, ServerMember> = {}
    for (const r of rows) {
      // Remote members (anyone who is not us) start as 'offline' on load.
      // Their live status arrives via presence_update / heartbeat once they connect.
      // Own record uses the current locally-stored status.
      const onlineStatus: ServerMember['onlineStatus'] =
        r.user_id === uid ? ownStatus : 'offline'
      map[r.user_id] = {
        userId:       r.user_id,
        serverId:     r.server_id,
        displayName:  r.display_name,
        roles:        r.roles ? JSON.parse(r.roles) : [],
        joinedAt:     r.joined_at,
        publicSignKey: r.public_sign_key,
        publicDHKey:   r.public_dh_key,
        onlineStatus,
        // Prefer DB-persisted values; fall back to any in-memory gossip not yet flushed.
        avatarHash:    r.avatar_hash   ?? existing[r.user_id]?.avatarHash,
        bio:           r.bio           ?? existing[r.user_id]?.bio,
        bannerColor:   r.banner_color  ?? existing[r.user_id]?.bannerColor,
        bannerHash:    r.banner_hash   ?? existing[r.user_id]?.bannerHash,
      }
    }
    // Hydrate own member record with current identity data (source of truth for name/avatar/bio/banner).
    if (uid && map[uid]) {
      map[uid].displayName   = identityStore.displayName
      if (identityStore.bio)          map[uid].bio          = identityStore.bio
      if (identityStore.bannerColor)  map[uid].bannerColor  = identityStore.bannerColor
    }
    members.value[serverId] = map
  }

  /** Members of `serverId`, loaded from the DB the first time they are needed. */
  async function ensureMembers(serverId: string): Promise<Record<string, ServerMember>> {
    if (!members.value[serverId]) await fetchMembers(serverId)
    return members.value[serverId] ?? {}
  }

  /**
   * True when we have joined `serverId` and `userId` is one of its members.
   * The in-memory map can be partial (gossip adds single entries), so a miss
   * reloads the members from the DB once before answering no.
   */
  async function isServerMember(serverId: string, userId: string): Promise<boolean> {
    if (!serverId || !userId || !servers.value[serverId]) return false
    if ((await ensureMembers(serverId))[userId]) return true
    await fetchMembers(serverId)
    return Boolean(members.value[serverId]?.[userId])
  }

  function setActiveServer(serverId: string | null) {
    activeServerId.value = serverId
  }

  function updateMemberStatus(serverId: string, userId: string, status: ServerMember['onlineStatus']) {
    if (members.value[serverId]?.[userId]) {
      members.value[serverId][userId].onlineStatus = status
    }
  }

  function updateMemberDisplayName(serverId: string, userId: string, displayName: string) {
    if (members.value[serverId]?.[userId]) {
      members.value[serverId][userId].displayName = displayName
    }
  }

  function updateMemberProfile(
    serverId: string,
    userId: string,
    payload: {
      displayName?: string
      avatarHash?: string | null
      bio?: string | null
      bannerColor?: string | null
      bannerHash?: string | null
    },
  ) {
    const m = members.value[serverId]?.[userId]
    if (!m) return
    if (payload.displayName   !== undefined) m.displayName   = payload.displayName
    if (payload.avatarHash    !== undefined) m.avatarHash    = payload.avatarHash ?? undefined
    if (payload.bio           !== undefined) m.bio           = payload.bio
    if (payload.bannerColor   !== undefined) m.bannerColor   = payload.bannerColor
    if (payload.bannerHash    !== undefined) m.bannerHash    = payload.bannerHash ?? undefined
    // Persist the updated member record to DB so bios/banners survive restarts
    invoke('db_upsert_member', {
      member: {
        user_id:          m.userId,
        server_id:        m.serverId,
        display_name:     m.displayName,
        roles:            JSON.stringify(m.roles),
        joined_at:        m.joinedAt,
        public_sign_key:  m.publicSignKey,
        public_dh_key:    m.publicDHKey,
        online_status:    m.onlineStatus,
        avatar_hash:      m.avatarHash    ?? null,
        bio:              m.bio           ?? null,
        banner_color:     m.bannerColor   ?? null,
        banner_hash:      m.bannerHash    ?? null,
      },
    }).catch(() => {}) // fire-and-forget; in-memory state is already updated
  }

  async function updateServerAvatar(serverId: string, dataUrl: string | null) {
    if (servers.value[serverId]) {
      servers.value[serverId].avatarDataUrl = dataUrl
    }
    await invoke('db_save_key', {
      keyId:   `server_avatar_${serverId}`,
      keyType: 'server_avatar',
      keyData: dataUrl ?? '',
    })
  }

  async function updateServerAvatarHash(serverId: string, hash: string | null) {
    if (servers.value[serverId]) {
      servers.value[serverId].avatarHash = hash ?? undefined
      servers.value[serverId].avatarDataUrl = undefined
    }
    await invoke('db_save_key', {
      keyId:   `server_avatar_hash_${serverId}`,
      keyType: 'server_avatar_hash',
      keyData: hash ?? '',
    })
  }

  async function updateServerIconBgColor(serverId: string, color: string): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const myId = useIdentityStore().userId!
    const server = servers.value[serverId]
    if (!server) return
    server.iconBgColor = color
    await invoke('db_save_server', {
      server: {
        id:          server.id,
        name:        server.name,
        description: server.description ?? null,
        icon_url:    server.iconUrl ?? null,
        owner_id:    server.ownerId,
        invite_code: server.inviteCode ?? null,
        created_at:  server.createdAt,
        raw_json:    JSON.stringify(server),
      },
    })
    const mutation = signMutation({
      id:         uuidv7(),
      type:       'server_update',
      targetId:   serverId,
      channelId:  '__server__',
      authorId:   myId,
      newContent: JSON.stringify({ iconBgColor: color }),
      logicalTs:  new Date().toISOString(),
      createdAt:  new Date().toISOString(),
    })
    const { useNetworkStore } = await import('./networkStore')
    useNetworkStore().broadcast({ type: 'mutation', serverId, mutation: serializeMutation(mutation) })
  }

  async function renameServer(serverId: string, newName: string): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const myId = useIdentityStore().userId!
    const server = servers.value[serverId]
    if (!server) return
    server.name = newName
    await invoke('db_save_server', {
      server: {
        id:          server.id,
        name:        server.name,
        description: server.description ?? null,
        icon_url:    server.iconUrl ?? null,
        owner_id:    server.ownerId,
        invite_code: server.inviteCode ?? null,
        created_at:  server.createdAt,
        raw_json:    JSON.stringify(server),
      },
    })
    const mutation = signMutation({
      id:         uuidv7(),
      type:       'server_update',
      targetId:   serverId,
      channelId:  '__server__',
      authorId:   myId,
      newContent: JSON.stringify({ name: newName }),
      logicalTs:  new Date().toISOString(),
      createdAt:  new Date().toISOString(),
    })
    const { useNetworkStore } = await import('./networkStore')
    useNetworkStore().broadcast({ type: 'mutation', serverId, mutation: serializeMutation(mutation) })
  }

  function applyServerMutation(mutation: Mutation) {
    if (mutation.type === 'server_update' && mutation.newContent) {
      const patch = JSON.parse(mutation.newContent)
      const server = servers.value[mutation.targetId]
      if (server) {
        Object.assign(server, patch)
      }
    } else if (mutation.type === 'role_assign' && mutation.newContent) {
      const { roleName, serverId } = JSON.parse(mutation.newContent)
      const member = members.value[serverId]?.[mutation.targetId]
      if (member && !member.roles.includes(roleName)) {
        member.roles = [...member.roles, roleName]
      }
    } else if (mutation.type === 'role_revoke' && mutation.newContent) {
      const { roleName, serverId } = JSON.parse(mutation.newContent)
      const member = members.value[serverId]?.[mutation.targetId]
      if (member) {
        member.roles = member.roles.filter(r => r !== roleName)
      }
    } else if (mutation.type === 'member_kick' && mutation.newContent) {
      const { serverId } = JSON.parse(mutation.newContent)
      if (serverId && members.value[serverId]) {
        delete members.value[serverId][mutation.targetId]
      }
    } else if (mutation.type === 'member_ban' && mutation.newContent) {
      const { serverId, reason, expiresAt } = JSON.parse(mutation.newContent)
      if (serverId && members.value[serverId]) {
        delete members.value[serverId][mutation.targetId]
      }
      // Persist ban locally
      invoke('db_save_ban', {
        ban: {
          server_id:  serverId,
          user_id:    mutation.targetId,
          banned_by:  mutation.authorId,
          reason:     reason ?? null,
          banned_at:  mutation.createdAt,
          expires_at: expiresAt ?? null,
        },
      }).catch(() => {})
    } else if (mutation.type === 'member_unban' && mutation.newContent) {
      const { serverId } = JSON.parse(mutation.newContent)
      if (serverId) {
        invoke('db_delete_ban', { serverId, userId: mutation.targetId }).catch(() => {})
      }
    } else if (mutation.type === 'access_mode_update' && mutation.newContent) {
      const { accessMode, inviteMode } = JSON.parse(mutation.newContent) as { accessMode?: 'open' | 'closed'; inviteMode?: string }
      const server = servers.value[mutation.targetId]
      if (server) {
        if (accessMode !== undefined) server.accessMode = accessMode
        if (inviteMode !== undefined) server.inviteMode = inviteMode as Server['inviteMode']
      }
    } else if (mutation.type === 'server_rebaseline' && mutation.newContent) {
      const server = servers.value[mutation.targetId]
      if (server) server.historyStartsAt = mutation.newContent
    }
  }

  /** Exported interface for the bans list — defined at module level above. */

  async function loadBans(serverId: string): Promise<BanRecord[]> {
    const rows = await invoke<Array<{
      server_id: string; user_id: string; banned_by: string
      reason: string | null; banned_at: string; expires_at: string | null
    }>>('db_load_bans', { serverId })
    return rows.map(r => ({
      serverId:  r.server_id,
      userId:    r.user_id,
      bannedBy:  r.banned_by,
      reason:    r.reason,
      bannedAt:  r.banned_at,
      expiresAt: r.expires_at,
    }))
  }

  async function isBanned(serverId: string, userId: string): Promise<boolean> {
    return invoke<boolean>('db_is_banned', { serverId, userId })
  }

  /**
   * Kick a member from the server (session-level, non-persistent).
   * Broadcasts mutation, writes mod log, closes their WebRTC connection.
   */
  async function kickMember(serverId: string, targetId: string, reason: string): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const identity = useIdentityStore()
    const myId = identity.userId!

    const mutation = signMutation({
      id:         uuidv7(),
      type:       'member_kick',
      targetId,
      channelId:  '__server__',
      authorId:   myId,
      newContent: JSON.stringify({ serverId, reason }),
      logicalTs:  new Date().toISOString(),
      createdAt:  new Date().toISOString(),
    })

    // Apply locally
    applyServerMutation(mutation)
    // Log
    await logModAction(serverId, 'kick', targetId, reason || undefined)
    // Broadcast
    const { useNetworkStore } = await import('./networkStore')
    useNetworkStore().broadcast({ type: 'mutation', serverId, mutation: serializeMutation(mutation) })
    // Destroy WebRTC connection so they can't keep sending
    const { webrtcService } = await import('@/services/webrtcService')
    webrtcService.destroyPeer(targetId)
  }

  /**
   * Ban a member (persistent; blocks rejoin).
   * Also fires a co-incident kick so they are removed from the session immediately.
   */
  async function banMember(
    serverId: string,
    targetId: string,
    reason: string,
    expiresAt: string | null,
  ): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const identity = useIdentityStore()
    const myId = identity.userId!

    const mutation = signMutation({
      id:         uuidv7(),
      type:       'member_ban',
      targetId,
      channelId:  '__server__',
      authorId:   myId,
      newContent: JSON.stringify({ serverId, reason, expiresAt }),
      logicalTs:  new Date().toISOString(),
      createdAt:  new Date().toISOString(),
    })

    applyServerMutation(mutation)
    await logModAction(serverId, 'ban', targetId, reason || undefined,
      expiresAt ? JSON.stringify({ expiresAt }) : undefined)

    const { useNetworkStore } = await import('./networkStore')
    useNetworkStore().broadcast({ type: 'mutation', serverId, mutation: serializeMutation(mutation) })

    const { webrtcService } = await import('@/services/webrtcService')
    webrtcService.destroyPeer(targetId)
  }

  /** Unban a member — removes from DB and lets them rejoin. */
  async function unbanMember(serverId: string, targetId: string): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const identity = useIdentityStore()
    const myId = identity.userId!

    const mutation = signMutation({
      id:         uuidv7(),
      type:       'member_unban',
      targetId,
      channelId:  '__server__',
      authorId:   myId,
      newContent: JSON.stringify({ serverId }),
      logicalTs:  new Date().toISOString(),
      createdAt:  new Date().toISOString(),
    })

    applyServerMutation(mutation)
    await logModAction(serverId, 'unban', targetId)

    const { useNetworkStore } = await import('./networkStore')
    useNetworkStore().broadcast({ type: 'mutation', serverId, mutation: serializeMutation(mutation) })
  }

  /**
   * Kick a user from a specific voice channel (server membership unaffected).
   * Only admins/owners should call this.
   */
  async function kickFromVoice(serverId: string, targetId: string, channelId: string, reason: string): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const identity = useIdentityStore()
    const myId = identity.userId!

    const mutation = signMutation({
      id:         uuidv7(),
      type:       'voice_kick',
      targetId,
      channelId,
      authorId:   myId,
      newContent: JSON.stringify({ channelId, reason }),
      logicalTs:  new Date().toISOString(),
      createdAt:  new Date().toISOString(),
    })

    // Log before broadcast
    await logModAction(serverId, 'voice_kick', targetId, reason || undefined,
      JSON.stringify({ channelId }))

    const { useNetworkStore } = await import('./networkStore')
    useNetworkStore().broadcast({ type: 'mutation', serverId, mutation: serializeMutation(mutation) })
  }

  async function voiceMuteMember(serverId: string, targetId: string, reason: string): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const myId = useIdentityStore().userId!

    const mutation = signMutation({
      id:         uuidv7(),
      type:       'voice_mute',
      targetId,
      channelId:  '',
      authorId:   myId,
      // serverId attributes the mutation to its server (spec 11 permission check)
      newContent: JSON.stringify({ serverId, reason }),
      logicalTs:  new Date().toISOString(),
      createdAt:  new Date().toISOString(),
    })

    await logModAction(serverId, 'voice_mute', targetId, reason || undefined)

    const { useNetworkStore } = await import('./networkStore')
    useNetworkStore().broadcast({ type: 'mutation', serverId, mutation: serializeMutation(mutation) })
  }

  async function voiceUnmuteMember(serverId: string, targetId: string): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const myId = useIdentityStore().userId!

    const mutation = signMutation({
      id:         uuidv7(),
      type:       'voice_unmute',
      targetId,
      channelId:  '',
      authorId:   myId,
      newContent: JSON.stringify({ serverId }),
      logicalTs:  new Date().toISOString(),
      createdAt:  new Date().toISOString(),
    })

    await logModAction(serverId, 'voice_unmute', targetId)

    const { useNetworkStore } = await import('./networkStore')
    useNetworkStore().broadcast({ type: 'mutation', serverId, mutation: serializeMutation(mutation) })
  }

  async function updateChannelAcl(serverId: string, acl: import('@/types/core').ChannelACL): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const myId = useIdentityStore().userId!

    const mutation = signMutation({
      id:         uuidv7(),
      type:       'channel_acl_update',
      targetId:   acl.channelId,
      channelId:  acl.channelId,
      authorId:   myId,
      newContent: JSON.stringify(acl),
      logicalTs:  new Date().toISOString(),
      createdAt:  new Date().toISOString(),
    })

    // Apply locally first
    const { useChannelsStore } = await import('./channelsStore')
    await useChannelsStore().persistAndSetAcl(acl)

    const { useNetworkStore: useNet2 } = await import('./networkStore')
    useNet2().broadcast({ type: 'mutation', serverId, mutation: serializeMutation(mutation) })
  }

  /**
   * Update the server's accessMode and optionally inviteMode.
   * Broadcasts an access_mode_update mutation so all peers update their copy.
   */
  async function setAccessMode(
    serverId: string,
    accessMode: 'open' | 'closed',
    inviteMode?: Server['inviteMode'],
  ): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const myId = useIdentityStore().userId!
    const patch: Record<string, unknown> = { accessMode }
    if (inviteMode !== undefined) patch.inviteMode = inviteMode

    const mutation = signMutation({
      id:         uuidv7(),
      type:       'access_mode_update',
      targetId:   serverId,
      channelId:  '__server__',
      authorId:   myId,
      newContent: JSON.stringify(patch),
      logicalTs:  new Date().toISOString(),
      createdAt:  new Date().toISOString(),
    })

    // Apply locally
    applyServerMutation(mutation)
    // Also persist the server row
    const server = servers.value[serverId]
    if (server) {
      await invoke('db_save_server', {
        server: {
          id: server.id, name: server.name,
          description: server.description ?? null,
          icon_url: server.iconUrl ?? null,
          owner_id: server.ownerId,
          invite_code: server.inviteCode ?? null,
          created_at: server.createdAt,
          raw_json: JSON.stringify(server),
        },
      })
    }

    const { useNetworkStore } = await import('./networkStore')
    useNetworkStore().broadcast({ type: 'mutation', serverId, mutation: serializeMutation(mutation) })
  }

  /**
   * Load pending join requests for a server from DB into in-memory state.
   */
  async function loadJoinRequests(serverId: string): Promise<void> {
    const rows = await invoke<Array<{
      id: string; server_id: string; user_id: string; display_name: string
      public_sign_key: string; public_dh_key: string; requested_at: string; status: string
    }>>('db_load_join_requests', { serverId })
    joinRequests.value[serverId] = rows.map(r => ({
      id:            r.id,
      serverId:      r.server_id,
      userId:        r.user_id,
      displayName:   r.display_name,
      publicSignKey: r.public_sign_key,
      publicDHKey:   r.public_dh_key,
      requestedAt:   r.requested_at,
      status:        r.status as JoinRequest['status'],
    }))
  }

  /**
   * Store a pending join request received over the network (closed server mode).
   */
  async function queueJoinRequest(req: JoinRequest): Promise<void> {
    await invoke('db_save_join_request', {
      req: {
        id:              req.id,
        server_id:       req.serverId,
        user_id:         req.userId,
        display_name:    req.displayName,
        public_sign_key: req.publicSignKey,
        public_dh_key:   req.publicDHKey,
        requested_at:    req.requestedAt,
        status:          'pending',
      },
    })
    if (!joinRequests.value[req.serverId]) joinRequests.value[req.serverId] = []
    // Avoid duplicates
    if (!joinRequests.value[req.serverId].find(r => r.id === req.id)) {
      joinRequests.value[req.serverId].push(req)
    }
  }

  /**
   * Update the status of a join request in DB and in-memory.
   */
  async function updateJoinRequestStatus(requestId: string, serverId: string, status: 'approved' | 'denied'): Promise<void> {
    await invoke('db_update_join_request_status', { requestId, status })
    const list = joinRequests.value[serverId]
    if (list) {
      const req = list.find(r => r.id === requestId)
      if (req) req.status = status
    }
  }

   /**
   * Approve a pending join request: upsert the member, send manifest, update status.
   */
  async function approveJoinRequest(serverId: string, requestId: string): Promise<void> {
    const list = joinRequests.value[serverId] ?? []
    const req = list.find(r => r.id === requestId)
    if (!req) return

    const { useNetworkStore }  = await import('./networkStore')

    // Upsert the new member (key-conflict and ban checked) and sign its admission
    const admit = await admitMember(req)
    if (!admit.ok) {
      useNetworkStore().sendToPeer(req.userId, { type: 'server_join_denied', reason: admit.reason })
      await updateJoinRequestStatus(requestId, serverId, 'denied')
      const { useUIStore } = await import('./uiStore')
      useUIStore().showNotification(`Join request from ${req.displayName} refused: ${admit.reason}`, 'warning')
      return
    }

    // Send the manifest to the joining peer via WebRTC data channel
    const { useChannelsStore } = await import('./channelsStore')
    const { useIdentityStore } = await import('./identityStore')
    const channelsStore = useChannelsStore()
    const identityStore = useIdentityStore()
    const server = servers.value[serverId]
    if (server) {
      const manifest: ServerManifest = {
        v: 1,
        server,
        channels: channelsStore.channels[serverId] ?? [],
        owner: {
          userId:        identityStore.userId        ?? '',
          displayName:   identityStore.displayName,
          publicSignKey: identityStore.publicSignKey ?? '',
          publicDHKey:   identityStore.publicDHKey   ?? '',
        },
        admission: admit.admission,
      }
      useNetworkStore().sendToPeer(req.userId, { type: 'server_manifest', manifest })
    }

    await updateJoinRequestStatus(requestId, serverId, 'approved')
    await logModAction(serverId, 'approve_join', req.userId)
  }

  /**
   * Deny a pending join request: send denial message and update status.
   */
  async function denyJoinRequest(serverId: string, requestId: string): Promise<void> {
    const list = joinRequests.value[serverId] ?? []
    const req = list.find(r => r.id === requestId)
    if (!req) return

    const { useNetworkStore } = await import('./networkStore')
    useNetworkStore().sendToPeer(req.userId, { type: 'server_join_denied', reason: 'request_denied' })

    await updateJoinRequestStatus(requestId, serverId, 'denied')
    await logModAction(serverId, 'deny_join', req.userId)
  }

   /**
   * Returns the count of pending join requests for a given server.
   */
  function pendingRequestCount(serverId: string): number {
    return (joinRequests.value[serverId] ?? []).filter(r => r.status === 'pending').length
  }

  /**
   * Generate a JoinCapsule for the current user to share with an admin.
   * The capsule is self-contained — the admin can approve without a code.
   */
  async function generateJoinCapsule(serverId: string): Promise<JoinCapsule> {
    const { useIdentityStore } = await import('./identityStore')
    const identity = useIdentityStore()
    let endpoints: PeerEndpoint[] = []
    try {
      const raw = await invoke<Array<{ type: string; addr: string; port: number }>>('lan_get_local_addrs')
      endpoints = raw.map(e => ({ type: e.type as PeerEndpoint['type'], addr: e.addr, port: e.port }))
    } catch { /* non-fatal */ }
    const server = servers.value[serverId]
    return {
      v:             1,
      userId:        identity.userId        ?? '',
      displayName:   identity.displayName,
      publicSignKey: identity.publicSignKey ?? '',
      publicDHKey:   identity.publicDHKey   ?? '',
      endpoints,
      serverId,
      serverName:    server?.name ?? serverId,
    }
  }

  /**
   * Admin approves a JoinCapsule — upserts the member, connects, sends manifest.
   */
  async function approveCapsule(capsule: JoinCapsule): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const { useChannelsStore } = await import('./channelsStore')
    const { useNetworkStore }  = await import('./networkStore')
    const identityStore = useIdentityStore()
    const channelsStore = useChannelsStore()
    const networkStore  = useNetworkStore()

    // Upsert the joining member (key-conflict and ban checked) and sign its admission
    const admit = await admitMember(capsule)
    if (!admit.ok) throw new Error(`Cannot admit ${capsule.displayName}: ${admit.reason}`)

    // Connect to the joiner's LAN endpoints and send the manifest
    for (const ep of capsule.endpoints) {
      try {
        await invoke('lan_connect_peer', { userId: capsule.userId, addr: ep.addr, port: ep.port })
        await networkStore.connectToPeer(capsule.userId)
        await networkStore.waitForPeer(capsule.userId, 10000)
        break
      } catch { /* try next endpoint */ }
    }

    const server = servers.value[capsule.serverId]
    if (server) {
      const manifest: ServerManifest = {
        v: 1,
        server,
        channels: channelsStore.channels[capsule.serverId] ?? [],
        owner: {
          userId:        identityStore.userId        ?? '',
          displayName:   identityStore.displayName,
          publicSignKey: identityStore.publicSignKey ?? '',
          publicDHKey:   identityStore.publicDHKey   ?? '',
        },
        admission: admit.admission,
      }
      networkStore.sendToPeer(capsule.userId, { type: 'server_manifest', manifest })
    }

    await logModAction(capsule.serverId, 'capsule_approve', capsule.userId)
  }

  /**
   * Bootstrap a server locally from a self-contained ServerManifest decoded
   * from an invite link.  Idempotent — calling it again for the same server
   * just ensures membership is up-to-date.
   */
  async function joinFromManifest(manifest: ServerManifest): Promise<Server> {
    const { useIdentityStore } = await import('./identityStore')
    const { useChannelsStore }  = await import('./channelsStore')
    const identityStore = useIdentityStore()
    const channelsStore = useChannelsStore()

    const server = manifest.server
    const uid = identityStore.userId
    const host = manifest.owner

    // The host (manifest.owner) is whoever answered the join request. It may not
    // replace keys we already know for its user ID, and unless we own the server
    // it must have signed an admission for us: peers reject a member_join without one.
    if (host?.userId) {
      const knownHostKeys = await defaultDeps.knownSignKeys(host.userId)
      if (knownHostKeys.length > 0 && !knownHostKeys.includes(host.publicSignKey)) {
        throw new Error('The host\'s identity key does not match the key already known for it')
      }
    }
    let admission: MemberAdmission | undefined
    if (uid && uid !== server.ownerId) {
      const a = parseAdmission(manifest.admission)
      const valid = a !== null && !!host?.userId &&
        a.serverId === server.id && a.userId === uid && a.admittedBy === host.userId &&
        a.publicSignKey === (identityStore.publicSignKey ?? '') &&
        a.publicDHKey === (identityStore.publicDHKey ?? '') &&
        verifyAdmissionSignature(a, host.publicSignKey)
      if (!valid) throw new Error('The host did not send a valid join admission')
      admission = a ?? undefined
    }

    // Persist server (INSERT OR REPLACE is idempotent)
    await invoke('db_save_server', {
      server: {
        id:          server.id,
        name:        server.name,
        description: server.description ?? null,
        icon_url:    server.iconUrl ?? null,
        owner_id:    server.ownerId,
        invite_code: server.inviteCode ?? null,
        created_at:  server.createdAt,
        raw_json:    JSON.stringify(server),
      },
    })
    servers.value[server.id] = server
    if (!joinedServerIds.value.includes(server.id)) {
      joinedServerIds.value.push(server.id)
    }

    // Persist channels
    for (const ch of manifest.channels) {
      await invoke('db_save_channel', {
        channel: {
          id:         ch.id,
          server_id:  ch.serverId,
          name:       ch.name,
          type:       ch.type,
          position:   ch.position,
          topic:      ch.topic ?? null,
          created_at: new Date().toISOString(),
        },
      })
    }
    await channelsStore.loadChannels(server.id)

    // Persist the host as a member. Only the server owner gets elevated roles;
    // a regular member who answered the invite is just a member.
    if (manifest.owner?.userId) {
      const hostRoles = manifest.owner.userId === server.ownerId ? ['owner', 'admin'] : ['member']
      await invoke('db_upsert_member', {
        member: {
          user_id:         manifest.owner.userId,
          server_id:       server.id,
          display_name:    manifest.owner.displayName,
          roles:           JSON.stringify(hostRoles),
          joined_at:       server.createdAt,
          public_sign_key: manifest.owner.publicSignKey,
          public_dh_key:   manifest.owner.publicDHKey,
          online_status:   'offline',
        },
      })
      // The owner's member_join is signed by the owner and arrives via sync;
      // a joiner cannot sign one on the owner's behalf.
    }

    // Persist self as member (unless we are the owner)
    if (uid && uid !== manifest.owner?.userId) {
      const selfMember: ServerMember = {
        userId:        uid,
        serverId:      server.id,
        displayName:   identityStore.displayName || 'Player',
        roles:         ['member'],
        joinedAt:      new Date().toISOString(),
        publicSignKey: identityStore.publicSignKey ?? '',
        publicDHKey:   identityStore.publicDHKey ?? '',
        onlineStatus:  'online',
      }
      await invoke('db_upsert_member', {
        member: {
          user_id:         selfMember.userId,
          server_id:       selfMember.serverId,
          display_name:    selfMember.displayName,
          roles:           JSON.stringify(selfMember.roles),
          joined_at:       selfMember.joinedAt,
          public_sign_key: selfMember.publicSignKey,
          public_dh_key:   selfMember.publicDHKey,
          online_status:   selfMember.onlineStatus,
        },
      })

      // Create member_join mutation for self so it syncs via negentropy
      await createMemberJoinMutation({
        userId: selfMember.userId,
        serverId: selfMember.serverId,
        displayName: selfMember.displayName,
        publicSignKey: selfMember.publicSignKey,
        publicDHKey: selfMember.publicDHKey,
        roles: selfMember.roles,
        joinedAt: selfMember.joinedAt,
        ...(admission ? { admission } : {}),
      })
    }

    await fetchMembers(server.id)
    return server
  }

  /**
   * Admit a joiner to a server we host the join for (open-mode join request,
   * approved request, approved capsule). Refuses a user ID claimed with keys
   * other than the ones already known for it (sign key from any record, DH key
   * from any in-memory record), our own user ID, and banned users. Keeps the
   * roles and join time of an existing member. Returns the admission the joiner
   * must put in its `member_join` (spec 11 §4.1).
   */
  async function admitMember(req: {
    userId: string
    serverId: string
    displayName: string
    publicSignKey: string
    publicDHKey: string
  }): Promise<AdmitResult> {
    if (!servers.value[req.serverId]) return { ok: false, reason: 'not_found' }
    if (!req.userId || !req.publicSignKey || !req.publicDHKey) return { ok: false, reason: 'missing_keys' }
    const { useIdentityStore } = await import('./identityStore')
    const identity = useIdentityStore()
    if (!identity.userId || req.userId === identity.userId) return { ok: false, reason: 'key_conflict' }
    if (await isBanned(req.serverId, req.userId).catch(() => true)) return { ok: false, reason: 'banned' }

    const knownSign = await defaultDeps.knownSignKeys(req.userId)
    if (knownSign.length > 0 && !knownSign.includes(req.publicSignKey)) return { ok: false, reason: 'key_conflict' }
    await ensureMembers(req.serverId)
    for (const byUser of Object.values(members.value)) {
      const dh = byUser[req.userId]?.publicDHKey
      if (dh && dh !== req.publicDHKey) return { ok: false, reason: 'key_conflict' }
    }

    const existing = members.value[req.serverId]?.[req.userId]
    const now = new Date().toISOString()
    await upsertMember({
      userId:        req.userId,
      serverId:      req.serverId,
      displayName:   req.displayName,
      publicSignKey: req.publicSignKey,
      publicDHKey:   req.publicDHKey,
      roles:         existing?.roles ?? ['member'],
      joinedAt:      existing?.joinedAt ?? now,
      onlineStatus:  'online',
    })
    const admission = signAdmission({
      serverId:      req.serverId,
      userId:        req.userId,
      publicSignKey: req.publicSignKey,
      publicDHKey:   req.publicDHKey,
      admittedBy:    identity.userId,
      issuedAt:      now,
    })
    return { ok: true, admission }
  }

  /**
   * Upsert a single member by identity. Safe to call with data from a remote peer.
   * Only accepts members for servers this instance already knows about.
   */
  async function upsertMember(m: {
    userId: string
    serverId: string
    displayName: string
    publicSignKey: string
    publicDHKey: string
    roles: string[]
    joinedAt: string
    onlineStatus: string
    avatarHash?: string | null
    bio?: string | null
    bannerColor?: string | null
    bannerHash?: string | null
  }) {
    if (!servers.value[m.serverId]) return // Unknown server — reject silently
    // Preserve existing profile fields if caller doesn't supply them
    const existing = members.value[m.serverId]?.[m.userId]
    await invoke('db_upsert_member', {
      member: {
        user_id:          m.userId,
        server_id:        m.serverId,
        display_name:     m.displayName,
        roles:            JSON.stringify(m.roles),
        joined_at:        m.joinedAt,
        public_sign_key:  m.publicSignKey,
        public_dh_key:    m.publicDHKey,
        online_status:    m.onlineStatus,
        bio:              m.bio           !== undefined ? m.bio           : (existing?.bio ?? null),
        banner_color:     m.bannerColor   !== undefined ? m.bannerColor   : (existing?.bannerColor ?? null),
      },
    })
    if (!members.value[m.serverId]) members.value[m.serverId] = {}
    members.value[m.serverId][m.userId] = {
      userId:        m.userId,
      serverId:      m.serverId,
      displayName:   m.displayName,
      publicSignKey: m.publicSignKey,
      publicDHKey:   m.publicDHKey,
      roles:         m.roles,
      joinedAt:      m.joinedAt,
      onlineStatus:  m.onlineStatus as ServerMember['onlineStatus'],
      avatarHash:    m.avatarHash    ?? existing?.avatarHash,
      bio:           m.bio           !== undefined ? m.bio           : existing?.bio,
      bannerColor:   m.bannerColor   !== undefined ? m.bannerColor   : existing?.bannerColor,
      bannerHash:    m.bannerHash    ?? existing?.bannerHash,
    }
  }

  /**
   * Load invite codes from DB for a given server into the in-memory map.
   * Call this on server select / modal open.
   */
  async function loadInviteCodes(serverId: string): Promise<InviteCode[]> {
    const rows = await invoke<Array<{
      code: string; server_id: string; created_by: string;
      max_uses: number | null; use_count: number;
      expires_at: string | null; created_at: string;
    }>>('db_load_invite_codes', { serverId })
    const codes: InviteCode[] = rows.map(r => ({
      code:      r.code,
      serverId:  r.server_id,
      createdBy: r.created_by,
      maxUses:   r.max_uses,
      useCount:  r.use_count,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
    }))
    for (const c of codes) inviteCodes.value.set(c.code, c)
    return codes
  }

  /**
   * Generate a new invite token, persist to DB, and return the code string.
   * Options:
   *   expiresInMs — milliseconds from now; null = never expires
   *   maxUses     — positive int; null = unlimited
   */
  async function createInviteToken(
    serverId: string,
    options?: { expiresInMs?: number | null; maxUses?: number | null },
  ): Promise<string> {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()

    const code = uuidv7().replace(/-/g, '').slice(0, 16)
    const expiresIn = options?.expiresInMs !== undefined ? options.expiresInMs : 24 * 60 * 60 * 1000
    const expiresAt = expiresIn != null ? new Date(Date.now() + expiresIn).toISOString() : null
    const maxUses   = options?.maxUses ?? null

    const entry: InviteCode = {
      code,
      serverId,
      createdBy:  identityStore.userId ?? '',
      maxUses,
      useCount:   0,
      expiresAt,
      createdAt:  new Date().toISOString(),
    }
    await invoke('db_save_invite_code', {
      code: {
        code:       entry.code,
        server_id:  entry.serverId,
        created_by: entry.createdBy,
        max_uses:   entry.maxUses,
        use_count:  0,
        expires_at: entry.expiresAt,
        created_at: entry.createdAt,
      },
    })
    inviteCodes.value.set(code, entry)
    return code
  }

  /**
   * Validate an invite token. Checks expiry and max-uses.
   * Increments use_count in DB and in-memory on success.
   * Returns 'ok' | 'not_found' | 'invite_expired' | 'invite_exhausted'
   */
  async function validateInviteToken(
    token: string,
    serverId: string,
  ): Promise<'ok' | 'not_found' | 'invite_expired' | 'invite_exhausted'> {
    // Ensure loaded from DB for this server
    let entry = inviteCodes.value.get(token)
    if (!entry) {
      await loadInviteCodes(serverId)
      entry = inviteCodes.value.get(token)
    }
    if (!entry || entry.serverId !== serverId) return 'not_found'
    if (entry.expiresAt && new Date(entry.expiresAt).getTime() < Date.now()) return 'invite_expired'
    if (entry.maxUses !== null && entry.useCount >= entry.maxUses) return 'invite_exhausted'

    // Increment use count
    try {
      const newCount = await invoke<number>('db_increment_invite_use_count', { code: token })
      entry.useCount = newCount
    } catch {
      // Non-fatal if increment fails — validation still passed
    }
    return 'ok'
  }

  /** Revoke (delete) an invite code from DB and in-memory map. */
  async function revokeInviteCode(code: string): Promise<void> {
    await invoke('db_delete_invite_code', { code })
    inviteCodes.value.delete(code)
  }

  /**
   * Write an entry to the server's moderation audit log.
   * Call after performing any moderation action (kick, ban, voice mute, etc.)
   */
  async function logModAction(
    serverId: string,
    action: string,
    targetId: string,
    reason?: string,
    detail?: string,
  ): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const identity = useIdentityStore()
    await invoke('db_save_mod_log_entry', {
      entry: {
        id: uuidv7(),
        server_id: serverId,
        action,
        target_id: targetId,
        issued_by: identity.userId ?? '',
        reason: reason ?? null,
        detail: detail ?? null,
        created_at: new Date().toISOString(),
      },
    })
  }

  // ── Archive / Re-baseline ────────────────────────────────────────────────

  /**
   * Export a signed archive bundle for the server and trigger a file download.
   * The Ed25519 signature is computed in JS (keys never leave cryptoService).
   */
  async function exportArchive(serverId: string): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const identity = useIdentityStore()
    const server = servers.value[serverId]
    if (!server) throw new Error('Server not found')

    const authorId = identity.userId!
    const { cryptoService } = await import('@/services/cryptoService')
    const sigPayload = new TextEncoder().encode(`archive:${serverId}:${authorId}`)
    const signature = cryptoService.sign(sigPayload)

    const bundleJson = await invoke<string>('db_export_archive', { serverId, authorId, signature })

    const blob = new Blob([bundleJson], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${server.name.replace(/\s+/g, '-')}-archive-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  /**
   * Import an archive bundle: upsert all rows into local DB and load the server.
   * Returns the imported Server object.
   */
  async function importArchive(bundleJson: string): Promise<Server> {
    const importedServerId = await invoke<string>('db_import_archive', { archiveJson: bundleJson })
    await loadServers()
    const { useChannelsStore } = await import('./channelsStore')
    await useChannelsStore().loadChannels(importedServerId)
    await fetchMembers(importedServerId)
    if (!joinedServerIds.value.includes(importedServerId)) {
      joinedServerIds.value.push(importedServerId)
    }
    return servers.value[importedServerId]
  }

  /**
   * Re-baseline a server: set historyStartsAt to now, persist, broadcast to peers.
   * New joiners will only receive messages from this point forward.
   */
  async function applyRebaseline(serverId: string): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const myId = useIdentityStore().userId!
    const historyStartsAt = new Date().toISOString()

    const server = servers.value[serverId]
    if (server) {
      server.historyStartsAt = historyStartsAt
      await invoke('db_save_server', {
        server: {
          id:          server.id,
          name:        server.name,
          description: server.description ?? null,
          icon_url:    server.iconUrl ?? null,
          owner_id:    server.ownerId,
          invite_code: server.inviteCode ?? null,
          created_at:  server.createdAt,
          raw_json:    JSON.stringify(server),
        },
      })
    }

    await invoke('db_save_rebaseline', { serverId, historyStartsAt })

    const mutation = signMutation({
      id:         uuidv7(),
      type:       'server_rebaseline',
      targetId:   serverId,
      channelId:  '__server__',
      authorId:   myId,
      newContent: historyStartsAt,
      logicalTs:  historyStartsAt,
      createdAt:  historyStartsAt,
    })

    await invoke('db_save_mutation', { mutation: mutationToRow(mutation) })

    const { useNetworkStore } = await import('./networkStore')
    useNetworkStore().broadcast({ type: 'mutation', serverId, mutation: serializeMutation(mutation) })
  }

  async function createMemberJoinMutation(member: {
    userId: string
    serverId: string
    displayName: string
    publicSignKey: string
    publicDHKey: string
    roles: string[]
    joinedAt: string
    /** Join proof from the admitting member; omitted only for the server owner. */
    admission?: MemberAdmission
  }): Promise<void> {
    const { useMessagesStore } = await import('./messagesStore')
    const messagesStore = useMessagesStore()

    const mutation = signMutation({
      id:         uuidv7(),
      type:       'member_join',
      targetId:   member.userId,
      channelId:  '__server__',
      authorId:   member.userId,
      newContent: JSON.stringify(member),
      logicalTs:  generateHLC(),
      createdAt:  new Date().toISOString(),
    })

    await messagesStore.applyMutation(mutation)

    // Also upsert locally so member appears immediately
    if (!members.value[member.serverId]) members.value[member.serverId] = {}
    members.value[member.serverId][member.userId] = {
      userId: member.userId,
      serverId: member.serverId,
      displayName: member.displayName,
      roles: member.roles,
      joinedAt: member.joinedAt,
      publicSignKey: member.publicSignKey,
      publicDHKey: member.publicDHKey,
      onlineStatus: 'online',
    }

    const { useNetworkStore } = await import('./networkStore')
    useNetworkStore().broadcast({ type: 'mutation', serverId: member.serverId, mutation: serializeMutation(mutation) })
  }

  async function broadcastProfileMutation(serverId: string, profile: {
    displayName?: string
    avatarHash?: string
    bio?: string
    bannerColor?: string
    bannerHash?: string
  }): Promise<void> {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()
    const { useMessagesStore } = await import('./messagesStore')
    const messagesStore = useMessagesStore()

    const mutation = signMutation({
      id:         uuidv7(),
      type:       'member_profile_update',
      targetId:   identityStore.userId!,
      channelId:  '__server__',
      authorId:   identityStore.userId!,
      newContent: JSON.stringify({ serverId, ...profile }),
      logicalTs:  generateHLC(),
      createdAt:  new Date().toISOString(),
    })

    await messagesStore.applyMutation(mutation)

    // Update local member record
    const m = members.value[serverId]?.[identityStore.userId!]
    if (m) {
      if (profile.displayName) m.displayName = profile.displayName
      if (profile.avatarHash) m.avatarHash = profile.avatarHash
      if (profile.bio !== undefined) m.bio = profile.bio
      if (profile.bannerColor !== undefined) m.bannerColor = profile.bannerColor
      if (profile.bannerHash) m.bannerHash = profile.bannerHash
    }

    const { useNetworkStore } = await import('./networkStore')
    useNetworkStore().broadcast({ type: 'mutation', serverId, mutation: serializeMutation(mutation) })
  }

  /**
   * Leave a server — removes all local state and DB records for that server.
   * When governance is disabled (default) this is the only path.
   * When governance is enabled this should instead trigger a governance motion.
   */
  async function leaveServer(serverId: string): Promise<void> {
    const server = servers.value[serverId]
    if (!server) return

    // Clean up local reactive state
    delete servers.value[serverId]
    delete members.value[serverId]
    joinedServerIds.value = joinedServerIds.value.filter(id => id !== serverId)
    if (activeServerId.value === serverId) activeServerId.value = null

    // Clean up channels store
    const { useChannelsStore } = await import('./channelsStore')
    const channelsStore = useChannelsStore()
    delete channelsStore.channels[serverId]

    // Delete from DB (best-effort — don't block on failure)
    await invoke('db_delete_server', { serverId }).catch(() => {})
  }

  return {
    servers,
    members,
    joinedServerIds,
    activeServerId,
    inviteCodes,
    loadServers,
    createServer,
    fetchMembers,
    ensureMembers,
    isServerMember,
    upsertMember,
    setActiveServer,
    updateMemberStatus,
    updateMemberDisplayName,
    updateMemberProfile,
    updateServerAvatar,
    updateServerAvatarHash,
    updateServerIconBgColor,
    renameServer,
    applyServerMutation,
    joinFromManifest,
    loadInviteCodes,
    createInviteToken,
    validateInviteToken,
    admitMember,
    revokeInviteCode,
    logModAction,
    kickMember,
    banMember,
    unbanMember,
    loadBans,
    isBanned,
    kickFromVoice,
    voiceMuteMember,
    voiceUnmuteMember,
    updateChannelAcl,
    setAccessMode,
    joinRequests,
    loadJoinRequests,
    queueJoinRequest,
    approveJoinRequest,
    denyJoinRequest,
    pendingRequestCount,
    generateJoinCapsule,
    approveCapsule,
    exportArchive,
    importArchive,
    applyRebaseline,
    serializeMutation,
    createMemberJoinMutation,
    broadcastProfileMutation,
    leaveServer,
  }
})
