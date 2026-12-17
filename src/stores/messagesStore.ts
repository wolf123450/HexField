import { defineStore } from 'pinia'
import { ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { v7 as uuidv7 } from 'uuid'
import type { Message, Mutation, Attachment, ReactionSummary } from '@/types/core'
import { cryptoService } from '@/services/cryptoService'
import { fitPreviewsToBudget, sanitizeAttachments } from '@/services/attachmentService'
import { buildChatEnvelopes, buildEditEnvelopes, openEditEnvelope, readChatAttachments } from '@/services/chatWire'
import type { ChatWireMessage, EnvelopeTarget } from '@/services/chatWire'
import { generateHLC, advanceHLC } from '@/utils/hlc'
import { signMutation, serializeMutation, mutationToRow, defaultDeps as mutationAuthDeps } from '@/services/mutationAuth'

export const useMessagesStore = defineStore('messages', () => {
  // channelId -> messages sorted by logicalTs ascending
  const messages        = ref<Record<string, Message[]>>({})
  // channelId -> oldest loaded message id (for cursor pagination)
  const cursors         = ref<Record<string, string | null>>({})
  // channelId -> optimistic send queue
  const pendingMessages = ref<Record<string, Message[]>>({})
  // channelId -> unread count
  const unreadCounts    = ref<Record<string, number>>({})
  // mutations per channel (source of truth for reactions/edits)
  const mutations       = ref<Record<string, Mutation[]>>({})
  // channelId -> true when viewing a historical window (newer messages exist beyond the loaded set)
  const hasNewerMessages = ref<Record<string, boolean>>({})

  // Local user ID — set once after identity init so we avoid circular store deps
  // in synchronous getters (see computeReactions).
  const _myUserId = ref<string | null>(null)

  function setMyUserId(id: string) {
    _myUserId.value = id
  }

  // ── Loading ────────────────────────────────────────────────────────────────

  async function loadMessages(channelId: string, cursor?: string) {
    const rows = await invoke<any[]>('db_load_messages', {
      channelId,
      beforeId: cursor ?? null,
      limit: 100,
    })

    const loaded: Message[] = rows.map(rowToMessage).reverse()

    if (!cursor) {
      messages.value[channelId] = loaded
      hasNewerMessages.value[channelId] = false  // at the latest window
    } else {
      messages.value[channelId] = [...loaded, ...(messages.value[channelId] ?? [])]
    }
    cursors.value[channelId] = loaded[0]?.id ?? null
  }

  /** Load a symmetric window centred on nearId (≈50 before + target + ≈50 after). */
  async function loadMessagesAround(channelId: string, nearId: string) {
    // Rust returns rows in ascending logical_ts order — no reverse needed
    const rows = await invoke<any[]>('db_load_messages_around', {
      channelId,
      nearId,
      halfLimit: 50,
    })
    const loaded: Message[] = rows.map(rowToMessage)
    messages.value[channelId] = loaded
    cursors.value[channelId] = loaded[0]?.id ?? null
    // Assume there may be newer messages beyond the loaded window
    hasNewerMessages.value[channelId] = true
  }

  /** Append messages newer than the last loaded message (bottom-sentinel paging). */
  async function loadNewerMessages(channelId: string) {
    const existing = messages.value[channelId] ?? []
    const lastId = existing[existing.length - 1]?.id
    if (!lastId) return

    const rows = await invoke<any[]>('db_load_messages_after', {
      channelId,
      afterId: lastId,
      limit: 100,
    })
    const loaded: Message[] = rows.map(rowToMessage)
    if (loaded.length === 0) {
      // Reached the latest messages — switch out of historical mode
      hasNewerMessages.value[channelId] = false
      // Now load the true latest so P2P messages from here are appended normally
      await loadMessages(channelId)
    } else {
      messages.value[channelId] = [...existing, ...loaded]
      if (loaded.length < 100) {
        hasNewerMessages.value[channelId] = false
        await loadMessages(channelId)
      }
    }
  }

  async function loadMutationsForChannel(channelId: string) {
    const rows = await invoke<any[]>('db_load_mutations', { channelId, afterTs: null })
    mutations.value[channelId] = rows.map(rowToMutation)
  }

  // ── Derived view ───────────────────────────────────────────────────────────

  function getMessagesWithMutations(channelId: string): Message[] {
    const msgs = messages.value[channelId] ?? []
    const muts = mutations.value[channelId] ?? []
    const myId = _myUserId.value

    return msgs.map(msg => {
      const reactions = computeReactions(msg.id, muts, myId)
      const isEdited  = muts.some(m => m.type === 'edit' && m.targetId === msg.id)
      return { ...msg, reactions, isEdited }
    })
  }

  function computeReactions(messageId: string, muts: Mutation[], myId: string | null): ReactionSummary[] {
    const counts: Record<string, { count: number; selfReacted: boolean }> = {}
    for (const m of muts) {
      if (m.targetId !== messageId) continue
      if (m.type === 'reaction_add' && m.emojiId) {
        if (!counts[m.emojiId]) counts[m.emojiId] = { count: 0, selfReacted: false }
        counts[m.emojiId].count++
        if (myId && m.authorId === myId) counts[m.emojiId].selfReacted = true
      } else if (m.type === 'reaction_remove' && m.emojiId) {
        if (counts[m.emojiId]) {
          counts[m.emojiId].count = Math.max(0, counts[m.emojiId].count - 1)
          if (myId && m.authorId === myId) counts[m.emojiId].selfReacted = false
        }
      }
    }
    return Object.entries(counts)
      .filter(([, v]) => v.count > 0)
      .map(([emojiId, v]) => ({ emojiId, ...v }))
  }

  // ── Send ───────────────────────────────────────────────────────────────────

  async function sendMessage(
    channelId: string,
    serverId: string,
    content: string,
    attachments: Attachment[] = []
  ) {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()

    const now     = new Date().toISOString()
    const msgId   = uuidv7()
    const logical = generateHLC()
    // Previews must fit one data-channel frame together with the message.
    attachments = fitPreviewsToBudget(attachments)

    const msg: Message = {
      id:          msgId,
      channelId,
      serverId,
      authorId:    identityStore.userId!,
      content,
      contentType: 'text',
      attachments,
      reactions:   [],
      isEdited:    false,
      logicalTs:   logical,
      createdAt:   now,
      verified:    true,
    }

    // 1. Optimistic display
    if (!pendingMessages.value[channelId]) pendingMessages.value[channelId] = []
    pendingMessages.value[channelId].push(msg)

    // 2. Save to SQLite
    await invoke('db_save_message', {
      msg: {
        id:              msg.id,
        channel_id:      msg.channelId,
        server_id:       msg.serverId,
        author_id:       msg.authorId,
        content:         msg.content,
        content_type:    msg.contentType,
        reply_to_id:     msg.replyToId ?? null,
        created_at:      msg.createdAt,
        logical_ts:      msg.logicalTs,
        verified:        true,
        raw_attachments: attachments.length ? JSON.stringify(attachments) : null,
      },
    })

    // 3. Encrypt for each server member (identity key + all attested devices) and broadcast
    try {
      const myUserId = identityStore.userId!
      const targets  = await envelopeTargets(serverId, myUserId)

      // Attachment metadata travels encrypted, never in plaintext (spec 08 §4.1).
      const { envelopes, attachmentsCipher } =
        buildChatEnvelopes(cryptoService, content, myUserId, targets, attachments)

      if (envelopes.length > 0) {
        const { useNetworkStore } = await import('./networkStore')
        const networkStore = useNetworkStore()
        const wireMsg: ChatWireMessage = {
          type:        'chat_message',
          messageId:   msgId,
          channelId,
          serverId,
          authorId:    myUserId,
          logicalTs:   logical,
          createdAt:   now,
          contentType: 'text',
          envelopes,
          ...(attachmentsCipher ? { attachmentsCipher } : {}),
        }
        // Only members of the server get the message (they are also the only envelope recipients).
        await networkStore.broadcastToServer(serverId, wireMsg)
      }
    } catch (e) {
      // Encryption/broadcast failure is non-fatal — message is already saved locally
      console.error('[messages] encrypt/broadcast error:', e)
    }

    // 4. Move from pending to confirmed
    pendingMessages.value[channelId] = pendingMessages.value[channelId].filter(m => m.id !== msg.id)
    if (!messages.value[channelId]) messages.value[channelId] = []
    messages.value[channelId] = [...messages.value[channelId], msg]

    return msg
  }

  /**
   * Every key a server message is encrypted to: each member's identity key and
   * attested device keys, plus our own identity and device keys.
   */
  async function envelopeTargets(serverId: string, myUserId: string): Promise<EnvelopeTarget[]> {
    const { useIdentityStore } = await import('./identityStore')
    const { useServersStore } = await import('./serversStore')
    const { useDevicesStore } = await import('./devicesStore')
    const identityStore = useIdentityStore()
    const devicesStore  = useDevicesStore()
    const serversStore  = useServersStore()
    // Members are loaded per server on demand; load them for a server not opened yet.
    if (!serversStore.members[serverId]) await serversStore.fetchMembers(serverId)
    const memberMap = serversStore.members[serverId] ?? {}

    const targets: EnvelopeTarget[] = []
    for (const member of Object.values(memberMap)) {
      // Encrypt to identity key
      if (member.publicDHKey) {
        targets.push({ recipientId: member.userId, dhKey: member.publicDHKey })
      }
      // Encrypt to each attested device key
      for (const device of devicesStore.getActiveDevices(member.userId)) {
        if (device.publicDHKey && device.publicDHKey !== member.publicDHKey) {
          targets.push({ recipientId: member.userId, dhKey: device.publicDHKey })
        }
      }
    }
    // Also encrypt for self so own device can verify its own history
    if (!memberMap[myUserId] && identityStore.publicDHKey) {
      targets.push({ recipientId: myUserId, dhKey: identityStore.publicDHKey })
    }
    // Encrypt for own device DH key if available
    if (devicesStore.deviceDHKey && devicesStore.deviceDHKey !== identityStore.publicDHKey) {
      targets.push({ recipientId: myUserId, dhKey: devicesStore.deviceDHKey })
    }
    return targets
  }

  /**
   * The author's public keys for verifying and opening an envelope: the member
   * record's identity keys, else the first attested device. `isMember` is false
   * when the author is not a member of the server.
   */
  async function senderKeys(serverId: string, authorId: string): Promise<{ isMember: boolean; dh?: string; sign?: string }> {
    const { useServersStore } = await import('./serversStore')
    const serversStore = useServersStore()
    // Members are loaded per server on demand; load them for a server not opened yet.
    if (!serversStore.members[serverId]) {
      await serversStore.fetchMembers(serverId)
    }
    const member = serversStore.members[serverId]?.[authorId]
    if (!member) return { isMember: false }
    if (member.publicDHKey && member.publicSignKey) {
      return { isMember: true, dh: member.publicDHKey, sign: member.publicSignKey }
    }
    // Device keys may have arrived via device_attest before sync delivers
    // member_join with identity keys — try those as a fallback.
    const { useDevicesStore } = await import('./devicesStore')
    const devices = useDevicesStore().getActiveDevices(authorId)
    if (devices.length > 0) {
      return { isMember: true, dh: devices[0].publicDHKey, sign: devices[0].publicSignKey }
    }
    return { isMember: true }
  }

  // ── Receive (encrypted from network) ──────────────────────────────────────

  async function receiveEncryptedMessage(rawMsg: unknown, _retryCount = 0) {
    const wire = rawMsg as ChatWireMessage
    if (!wire.envelopes || !Array.isArray(wire.envelopes)) return

    const myUserId = _myUserId.value
    if (!myUserId) return

    // Find our envelope
    const envelope = wire.envelopes.find(e => e.recipientId === myUserId)
    if (!envelope) return

    // The channel must be a channel of the stated server. An unknown channel may
    // still be in flight (channel_create via sync), so retry; a mismatch is dropped.
    const channelServer = await mutationAuthDeps.channelServerId(wire.channelId)
    if (channelServer !== wire.serverId) {
      if (channelServer === null && _retryCount < 5) {
        setTimeout(() => receiveEncryptedMessage(rawMsg, _retryCount + 1), 2000)
      } else {
        console.warn('[messages] dropping message: channel', wire.channelId, 'is not in server', wire.serverId)
      }
      return
    }

    // Look up sender's public keys (identity keys from member record,
    // falling back to device keys if member record not yet populated)
    const keys = await senderKeys(wire.serverId, wire.authorId)
    if (!keys.isMember) {
      // Only members may post to a server. The member_join may still be in
      // flight via sync, so wait with the same backoff as for missing keys.
      if (_retryCount < 5) {
        console.warn('[messages] author', wire.authorId, 'is not a member of', wire.serverId, `— retry ${_retryCount + 1}/5`)
        setTimeout(() => receiveEncryptedMessage(rawMsg, _retryCount + 1), 2000)
      } else {
        console.warn('[messages] dropping message from non-member', wire.authorId, 'for server', wire.serverId)
      }
      return
    }
    const senderDHKey   = keys.dh
    const senderSignKey = keys.sign
    if (!senderDHKey || !senderSignKey) {
      // Keys not yet available from any source — retry with backoff (max 5 attempts).
      if (_retryCount < 5) {
        console.warn('[messages] unknown sender keys for', wire.authorId, `— retry ${_retryCount + 1}/5`)
        setTimeout(() => receiveEncryptedMessage(rawMsg, _retryCount + 1), 2000)
      } else {
        console.warn('[messages] giving up on message from', wire.authorId, '— sender keys never arrived')
      }
      return
    }

    // Decrypt + verify signature
    const plaintext = cryptoService.decryptMessage(envelope, senderDHKey, senderSignKey)
    if (plaintext === null) {
      console.warn('[messages] decryption/verification failed for message', wire.messageId)
      return
    }

    // Deduplicate — may arrive over multiple transports
    const existing = messages.value[wire.channelId]
    if (existing?.some(m => m.id === wire.messageId)) return

    // Advance our HLC past the incoming logical timestamp
    const logicalTs = advanceHLC(wire.logicalTs)

    const msg: Message = {
      id:          wire.messageId,
      channelId:   wire.channelId,
      serverId:    wire.serverId,
      authorId:    wire.authorId,
      content:     plaintext,
      contentType: wire.contentType,
      attachments: readChatAttachments(cryptoService, wire, envelope, senderDHKey),
      reactions:   [],
      isEdited:    false,
      logicalTs,
      createdAt:   wire.createdAt,
      verified:    true,
    }

    // Persist to SQLite
    await invoke('db_save_message', {
      msg: {
        id:              msg.id,
        channel_id:      msg.channelId,
        server_id:       msg.serverId,
        author_id:       msg.authorId,
        content:         msg.content,
        content_type:    msg.contentType,
        reply_to_id:     null,
        created_at:      msg.createdAt,
        logical_ts:      msg.logicalTs,
        verified:        true,
        raw_attachments: msg.attachments.length ? JSON.stringify(msg.attachments) : null,
      },
    })

    // Add to reactive state
    if (!messages.value[wire.channelId]) messages.value[wire.channelId] = []
    messages.value[wire.channelId] = [...messages.value[wire.channelId], msg]
      .sort((a, b) => a.logicalTs.localeCompare(b.logicalTs))

    incrementUnread(wire.channelId)

    // Route to notification system (OS notification + sound + rules)
    {
      const { useIdentityStore: _idStore } = await import('./identityStore')
      const myName = _idStore().displayName ?? ''
      const isMention = myName ? plaintext.toLowerCase().includes(`@${myName.toLowerCase()}`) : false
      const { useNotificationStore } = await import('./notificationStore')
      const { useServersStore }      = await import('./serversStore')
      const sender = useServersStore().members[wire.serverId]?.[msg.authorId]?.displayName
                     ?? msg.authorId.slice(0, 8)
      const { useChannelsStore } = await import('./channelsStore')
      const channel = Object.values(useChannelsStore().channels).flat().find(c => c.id === msg.channelId)
      const chanName = channel?.name ? `#${channel.name}` : 'a channel'
      await useNotificationStore().notify({
        type:      isMention ? 'mention' : 'message',
        serverId:  wire.serverId,
        channelId: wire.channelId,
        authorId:  wire.authorId,
        content:   plaintext,
        titleText: isMention ? `${sender} mentioned you in ${chanName}` : `${sender} in ${chanName}`,
        bodyText:  plaintext.slice(0, 120),
      })
    }
  }

  // ── Mutations ──────────────────────────────────────────────────────────────

  async function applyMutation(mutation: Mutation) {
    await invoke('db_save_mutation', { mutation: mutationToRow(mutation) })

    const channelId = mutation.channelId
    if (!mutations.value[channelId]) mutations.value[channelId] = []
    mutations.value[channelId] = [...mutations.value[channelId], mutation]

    // Apply in-memory side effects
    if (mutation.type === 'delete') {
      const msgs = messages.value[channelId]
      if (msgs) {
        const idx = msgs.findIndex(m => m.id === mutation.targetId)
        if (idx >= 0) msgs[idx] = { ...msgs[idx], content: null, attachments: [] }
      }
    } else if (mutation.type === 'edit' && mutation.newContent) {
      const msgs = messages.value[channelId]
      if (msgs) {
        const idx = msgs.findIndex(m => m.id === mutation.targetId)
        if (idx >= 0 && msgs[idx].logicalTs < mutation.logicalTs) {
          msgs[idx] = { ...msgs[idx], content: mutation.newContent, isEdited: true }
        }
      }
    }
  }

  // ── Reactions ──────────────────────────────────────────────────────────────

  async function addReaction(messageId: string, channelId: string, serverId: string, emojiId: string) {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()
    const myId = identityStore.userId!

    // Enforce max 20 distinct reactions per message
    const muts = mutations.value[channelId] ?? []
    const existing = computeReactions(messageId, muts, myId)
    const alreadyReacted = existing.some(r => r.emojiId === emojiId && r.selfReacted)
    if (alreadyReacted) return
    if (existing.filter(r => r.count > 0).length >= 20 && !existing.some(r => r.emojiId === emojiId)) return

    const mutation = signMutation({
      id:        uuidv7(),
      type:      'reaction_add',
      targetId:  messageId,
      channelId,
      authorId:  myId,
      emojiId,
      logicalTs: generateHLC(),
      createdAt: new Date().toISOString(),
    })

    await applyMutation(mutation)

    const { useNetworkStore } = await import('./networkStore')
    await useNetworkStore().broadcastToServer(serverId, { type: 'mutation', serverId, mutation: serializeMutation(mutation) })
  }

  async function removeReaction(messageId: string, channelId: string, serverId: string, emojiId: string) {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()
    const myId = identityStore.userId!

    const mutation = signMutation({
      id:        uuidv7(),
      type:      'reaction_remove',
      targetId:  messageId,
      channelId,
      authorId:  myId,
      emojiId,
      logicalTs: generateHLC(),
      createdAt: new Date().toISOString(),
    })

    await applyMutation(mutation)

    const { useNetworkStore } = await import('./networkStore')
    await useNetworkStore().broadcastToServer(serverId, { type: 'mutation', serverId, mutation: serializeMutation(mutation) })
  }

  // ── Edit & Delete ──────────────────────────────────────────────────────────

  async function sendEditMutation(messageId: string, channelId: string, serverId: string, newContent: string) {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()
    const myId = identityStore.userId!

    const mutation = signMutation({
      id:        uuidv7(),
      type:      'edit',
      targetId:  messageId,
      channelId,
      authorId:  myId,
      newContent,
      logicalTs: generateHLC(),
      createdAt: new Date().toISOString(),
    })

    await applyMutation(mutation)

    // The new text and the signature over it travel only inside per-recipient
    // envelopes, like message content (spec 08 §4.2).
    const targets = await envelopeTargets(serverId, myId)
    if (targets.length === 0) return
    const envelopes = buildEditEnvelopes(cryptoService, { newContent, sig: mutation.sig! }, myId, targets)
    const { newContent: _text, sig: _sig, ...publicPart } = serializeMutation(mutation)
    const { useNetworkStore } = await import('./networkStore')
    await useNetworkStore().broadcastToServer(serverId, { type: 'mutation', serverId, mutation: publicPart, envelopes })
  }

  /**
   * Restore the encrypted part of a live `edit` mutation: open our envelope with
   * the author's keys and put `newContent` and `sig` back on the mutation.
   * Plaintext `newContent`/`sig` on the wire are ignored. Returns null when the
   * author is unknown or not a member, or no envelope for us opens.
   */
  async function openEditMutation(serverId: unknown, raw: Record<string, unknown>, envelopes: unknown): Promise<Record<string, unknown> | null> {
    const myUserId = _myUserId.value
    if (!myUserId || typeof serverId !== 'string' || !serverId) return null
    if (typeof raw.authorId !== 'string' || !raw.authorId) return null
    const keys = await senderKeys(serverId, raw.authorId)
    if (!keys.dh || !keys.sign) return null
    const secret = openEditEnvelope(cryptoService, envelopes, myUserId, keys.dh, keys.sign)
    if (!secret) return null
    return { ...raw, newContent: secret.newContent, sig: secret.sig }
  }

  async function sendDeleteMutation(messageId: string, channelId: string, serverId: string) {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()
    const myId = identityStore.userId!

    const mutation = signMutation({
      id:        uuidv7(),
      type:      'delete',
      targetId:  messageId,
      channelId,
      authorId:  myId,
      logicalTs: generateHLC(),
      createdAt: new Date().toISOString(),
    })

    await applyMutation(mutation)

    const { useNetworkStore } = await import('./networkStore')
    await useNetworkStore().broadcastToServer(serverId, { type: 'mutation', serverId, mutation: serializeMutation(mutation) })
  }

  // ── Unread / read tracking ─────────────────────────────────────────────────

  function markChannelRead(channelId: string) {
    unreadCounts.value[channelId] = 0
  }

  function incrementUnread(channelId: string) {
    unreadCounts.value[channelId] = (unreadCounts.value[channelId] ?? 0) + 1
  }

  return {
    messages,
    cursors,
    pendingMessages,
    unreadCounts,
    mutations,
    hasNewerMessages,
    setMyUserId,
    loadMessages,
    loadMessagesAround,
    loadNewerMessages,
    loadMutationsForChannel,
    getMessagesWithMutations,
    sendMessage,
    receiveEncryptedMessage,
    applyMutation,
    addReaction,
    removeReaction,
    sendEditMutation,
    openEditMutation,
    sendDeleteMutation,
    markChannelRead,
  }
})

// ── Helpers ───────────────────────────────────────────────────────────────────

function rowToMessage(r: any): Message {
  return {
    id:          r.id,
    channelId:   r.channel_id,
    serverId:    r.server_id,
    authorId:    r.author_id,
    content:     r.content,
    contentType: r.content_type,
    attachments: r.raw_attachments ? sanitizeAttachments(JSON.parse(r.raw_attachments)) : [],
    reactions:   [],
    isEdited:    false,
    replyToId:   r.reply_to_id ?? undefined,
    logicalTs:   r.logical_ts,
    createdAt:   r.created_at,
    verified:    Boolean(r.verified),
  }
}

function rowToMutation(r: any): Mutation {
  return {
    id:         r.id,
    type:       r.type,
    targetId:   r.target_id,
    channelId:  r.channel_id,
    authorId:   r.author_id,
    newContent: r.new_content ?? undefined,
    emojiId:    r.emoji_id ?? undefined,
    logicalTs:  r.logical_ts,
    createdAt:  r.created_at,
    verified:   Boolean(r.verified),
    sig:        r.sig ?? undefined,
  }
}
