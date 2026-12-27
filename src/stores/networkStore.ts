import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { signalingService } from '@/services/signalingService'
import type { SignalPayload, ExtraSignalState } from '@/services/signalingService'
import { WebRTCService, webrtcService } from '@/services/webrtcService'
import type { ConnectionType } from '@/services/webrtcService'
import { startSync, handleSyncMessage, setSendFn } from '@/services/syncService'
import type { SyncWireMessage } from '@/services/syncService'
import type { ServerManifest } from '@/types/core'
import * as attachmentService from '@/services/attachmentService'
import { detectNATType } from '@/utils/natDetection'
import type { NATType } from '@/utils/natDetection'
import { cryptoService } from '@/services/cryptoService'
import {
  isValidChatMessage,
  isValidPresenceUpdate,
  isValidMutation,
  isValidTypingStart,
  isValidProfileUpdate,
  isValidVoiceJoin,
} from '@/utils/peerValidator'
import { logger } from '@/utils/logger'
import { PeerReconnector } from '@/utils/peerReconnect'
import { rendezvousWsUrl, sameRendezvous } from '@/utils/rendezvousUrl'

export type SignalingState = 'disconnected' | 'connecting' | 'connected' | 'error'

export const useNetworkStore = defineStore('network', () => {
  const signalingState   = ref<SignalingState>('disconnected')
  const serverUrl        = ref<string>('')
  const reconnectAttempt = ref<number>(0)
  const natType          = ref<NATType>('pending')
  /** Own external IP:port discovered by STUN (null until NAT detection completes). */
  const ownPublicAddr    = ref<{ ip: string; port: number } | null>(null)
  /** Peers that are relay-capable: userId → relayAddr string (e.g. '203.0.113.1:3479'). */
  const relayCapablePeers = ref<Record<string, string>>({})
  const connectedPeers   = ref<string[]>([])
  // userId -> { channelId, timestamp }
  const typingUsers      = ref<Record<string, { channelId: string; timeout: ReturnType<typeof setTimeout> }>>({})

  // Pending server-join request: resolve/reject when server_manifest arrives
  let _pendingServerJoin: {
    resolve: (m: ServerManifest) => void
    reject:  (e: Error) => void
  } | null = null

  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let initialized = false
  /** Snapshot of custom TURN servers from settingsStore — refreshed on init. */
  let _cachedCustomTURN: RTCIceServer[] = []

  /** Rendezvous session token from /auth/verify (signed, expires server-side). */
  let _rendezvousToken: string | null = null
  /** Expiry of `_rendezvousToken` (unix seconds), from /auth/verify `expires_at`. */
  let _rendezvousTokenExpiresAt: number | null = null
  /** Sends a fresh token over the open /ws before the current one expires. */
  let sessionRefreshTimer: ReturnType<typeof setTimeout> | null = null
  /** Set while we want a rendezvous connection; reconnects re-authenticate as this user. */
  let _rendezvousUserId: string | null = null
  /**
   * One-off rendezvous URL used when joining via an invite that carries its
   * own `rendezvous` field and no local rendezvousServerUrl is configured
   * (network-compatibility-plan step 1.1). Falls back to settingsStore's URL
   * whenever that is set.
   */
  let _rendezvousUrlOverride: string | null = null
  /** Base URL of the server the primary rendezvous WebSocket was opened to. */
  let _connectedRendezvousUrl: string | null = null
  /**
   * Waiters for extra (join-time) rendezvous connections, keyed by /ws URL:
   * settled by `signal_extra_state` events.
   */
  const _extraRendezvousWaiters = new Map<string, Array<{ resolve: () => void; reject: (e: Error) => void }>>()
  /** TURN credentials obtained from rendezvous server. */
  let _turnCredentials: { urls: string[]; username: string; credential: string } | null = null
  /** Re-fetches TURN credentials before they expire. */
  let turnRefreshTimer: ReturnType<typeof setTimeout> | null = null

  // ── Rate limiter ───────────────────────────────────────────────────────────
  // Limit inbound data-channel messages per peer to prevent flooding.
  // Set high enough to accommodate burst sync traffic (negentropy + push chunks)
  // while still blocking malicious flooding.
  const RATE_LIMIT = 100          // max messages per window
  const RATE_WINDOW_MS = 1000     // 1-second sliding window
  const peerMessageCounts = new Map<string, { count: number; windowStart: number }>()

  /**
   * Timestamps of `peer_unavailable` replies from the rendezvous server, keyed
   * by the target userId. Lets `waitForPeer` reject early with a clear message
   * instead of waiting out the full timeout when the rendezvous server has
   * already told us the peer isn't connected.
   */
  const _peerUnavailableAt = new Map<string, number>()

  function isRateLimited(userId: string): boolean {
    const now = Date.now()
    const entry = peerMessageCounts.get(userId)
    if (!entry || now - entry.windowStart >= RATE_WINDOW_MS) {
      peerMessageCounts.set(userId, { count: 1, windowStart: now })
      return false
    }
    entry.count++
    if (entry.count > RATE_LIMIT) {
      logger.warn('network', `rate limit exceeded for peer ${userId}`)
      return true
    }
    return false
  }

  // ── Heartbeat ─────────────────────────────────────────────────────────────
  // Keep peers' online status accurate without relying solely on WebRTC teardown.
  // Interval is intentionally short for development; production can use a longer value.
  const HEARTBEAT_INTERVAL_MS = 10_000  // send / check every 10 s
  const HEARTBEAT_TIMEOUT_MS  = 25_000  // mark offline after 25 s of silence
  // Relayed peers: heartbeat every 3rd tick (30 s) to save relay bandwidth,
  // with a matching longer timeout (relay policy, network-compatibility-plan 3c).
  const RELAYED_HEARTBEAT_EVERY_TICKS = 3
  const RELAYED_HEARTBEAT_TIMEOUT_MS  = 75_000
  const lastHeartbeatFrom = new Map<string, number>()
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let heartbeatTick = 0

  /** Connection type per connected peer (`relay` = via TURN, limited per relay policy). */
  const peerConnectionTypes = ref<Record<string, ConnectionType>>({})

  function isRelayed(userId: string): boolean {
    return peerConnectionTypes.value[userId] === 'relay'
  }

  function heartbeatTimeoutFor(userId: string): number {
    return isRelayed(userId) ? RELAYED_HEARTBEAT_TIMEOUT_MS : HEARTBEAT_TIMEOUT_MS
  }

  // ── Peer reconnect (network-compatibility-plan step 4) ────────────────────
  // After a disconnect or a heartbeat timeout, the lower-ID side re-offers
  // with backoff (src/utils/peerReconnect.ts).
  let _localUserId: string | null = null
  const peerReconnector = new PeerReconnector({
    localUserId: () => _localUserId,
    isHealthy: (peerId) => connectedPeers.value.includes(peerId)
      && Date.now() - (lastHeartbeatFrom.get(peerId) ?? 0) <= heartbeatTimeoutFor(peerId),
    shouldReconnect: async (peerId) => {
      const { useServersStore } = await import('./serversStore')
      const serversStore = useServersStore()
      return serversStore.joinedServerIds.some(sid => peerId in (serversStore.members[sid] ?? {}))
    },
    connect: (peerId) => connectToPeer(peerId),
    log: (message) => logger.info('network', message),
  })

  function startHeartbeat() {
    if (heartbeatTimer) return
    heartbeatTimer = setInterval(async () => {
      heartbeatTick++
      // Send our own status, scoped to this user's key so multiple instances
      // on the same machine don't read each other's status from shared localStorage.
      const { useIdentityStore } = await import('./identityStore')
      const identityStore = useIdentityStore()
      if (identityStore.userId) {
        const statusKey = `hexfield_own_status_${identityStore.userId}`
        const ownStatus = localStorage.getItem(statusKey) ?? 'online'
        if (ownStatus !== 'offline') {
          const presence = {
            type:      'presence_update',
            userId:    identityStore.userId,
            status:    ownStatus,
            timestamp: Date.now(),
          }
          for (const peerId of connectedPeers.value) {
            if (isRelayed(peerId) && heartbeatTick % RELAYED_HEARTBEAT_EVERY_TICKS !== 0) continue
            webrtcService.sendToPeer(peerId, presence)
          }
        }
      }
      // Watchdog: mark peers offline if we haven't heard from them recently.
      const now = Date.now()
      const { useServersStore } = await import('./serversStore')
      const serversStore = useServersStore()
      for (const peerId of [...connectedPeers.value]) {
        const last = lastHeartbeatFrom.get(peerId) ?? 0
        if (now - last > heartbeatTimeoutFor(peerId)) {
          handlePresenceUpdate(peerId, { status: 'offline' })
          // The PC may still look connected while nothing gets through: re-offer.
          peerReconnector.schedule(peerId, 'heartbeat timeout')
        }
      }
      // Also mark any non-connected peer that still shows online in any server.
      for (const sid of serversStore.joinedServerIds) {
        for (const [uid, m] of Object.entries(serversStore.members[sid] ?? {})) {
          if (m.onlineStatus !== 'offline' && !connectedPeers.value.includes(uid)
              && uid !== (await import('./identityStore')).useIdentityStore().userId) {
            serversStore.updateMemberStatus(sid, uid, 'offline')
          }
        }
      }
    }, HEARTBEAT_INTERVAL_MS)
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  /**
   * Initialize the networking layer: register signal/WebRTC handlers.
   * Called once at app startup after identity is loaded.
   */
  async function init(localUserId: string) {
    if (initialized) return
    initialized = true
    _localUserId = localUserId

    // Initialize signalingService with handlers
    await signalingService.init(
      handleSignalMessage,
      handleStateChange,
      handleExtraState,
    )

    // Give syncService a way to send to peers
    setSendFn((peerId, data) => webrtcService.sendToPeer(peerId, data))

    // Warn when the system WebView doesn't have WebRTC compiled in (e.g. Ubuntu
    // 24.04 ships libwebkit2gtk without WebRTC; the setting exists but is a no-op).
    // Peer-to-peer connections will silently fail, so surface a clear message.
    if (!WebRTCService.isAvailable()) {
      const { useUIStore } = await import('./uiStore')
      useUIStore().showAlert(
        'Peer-to-peer connections unavailable',
        'Your system WebView does not include WebRTC.\n\n' +
        'LAN discovery, peer connections, and voice will not work on this device.\n\n' +
        'To fix this on Ubuntu 24.04:\n' +
        '  1. sudo add-apt-repository ppa:escalion/ppa-webkit2gtk-experimental\n' +
        '  2. sudo apt update && sudo apt upgrade\n' +
        '  3. sudo apt-get install -y gstreamer1.0-plugins-bad gstreamer1.0-nice libnice10\n\n' +
        'Alternatively, use Arch/Fedora/openSUSE, or distribute as a Flatpak.',
      )
    }

    // Initialize webrtcService
    webrtcService.init(
      localUserId,
      handleDataChannelMessage,
      (userId, connectionType) => {
        if (!connectedPeers.value.includes(userId)) {
          connectedPeers.value = [...connectedPeers.value, userId]
        }
        const { [userId]: _previous, ...otherTypes } = peerConnectionTypes.value
        peerConnectionTypes.value = connectionType ? { ...otherTypes, [userId]: connectionType } : otherTypes
        logger.info('network', 'peer connected:', userId, connectionType ?? '')
        peerReconnector.resume()
        peerReconnector.connected(userId)
        // Gossip identity first — member keys must be queued on the data channel
        // before startSync sends sync_neg_init, so the remote decrypts our messages
        // in the right order (SCTP preserves send order).
        gossipOwnDevice(userId).catch(e => logger.warn('network', 'gossipOwnDevice error:', e))
        gossipOwnPresence(userId).catch(e => logger.warn('network', 'gossipOwnPresence error:', e))
        gossipOwnVoiceState(userId).catch(e => logger.warn('network', 'gossipOwnVoiceState error:', e))
        gossipOwnProfile(userId).catch(e => logger.warn('network', 'gossipOwnProfile error:', e))
        // If we're in a voice channel, ensure our audio/video tracks reach the new peer
        ensureTracksForPeer(userId).catch(e => logger.warn('network', 'ensureTracksForPeer error:', e))
        // Record heartbeat baseline so the watchdog doesn't immediately time this peer out.
        lastHeartbeatFrom.set(userId, Date.now())
        // Start history reconciliation with newly connected peer
        startSync(userId).catch(e => logger.warn('network', 'sync start error:', e))
      },
      (userId) => {
        // Destroy the stale PeerState so reconnections start fresh.
        // Without this, createOffer() silently no-ops for a peer that's already
        // in the map, and handleOffer() may receive an offer with mismatched
        // m-line ordering because the new remote session has no prior history.
        webrtcService.destroyPeer(userId)
        connectedPeers.value = connectedPeers.value.filter(id => id !== userId)
        const { [userId]: _gone, ...remainingTypes } = peerConnectionTypes.value
        peerConnectionTypes.value = remainingTypes
        logger.info('network', 'peer disconnected:', userId)
        lastHeartbeatFrom.delete(userId)
        peerMessageCounts.delete(userId)
        // Clear any pending typing indicator for this peer
        if (typingUsers.value[userId]) {
          clearTimeout(typingUsers.value[userId].timeout)
          const { [userId]: _removed, ...rest } = typingUsers.value
          typingUsers.value = rest
        }
        // Mark peer as offline across all server member maps
        handlePresenceUpdate(userId, { status: 'offline' })
        // Clean up voice state if the peer disconnects
        handleVoicePeerDisconnect(userId)
        peerReconnector.schedule(userId, 'disconnected')
      },
      (userId, connectionType) => {
        if (!connectedPeers.value.includes(userId)) return
        peerConnectionTypes.value = { ...peerConnectionTypes.value, [userId]: connectionType }
        logger.info('network', 'connection type changed:', userId, connectionType)
        // The relay policy took our tracks off the relayed connection.
        if (connectionType !== 'relay') {
          ensureTracksForPeer(userId).catch(e => logger.warn('network', 'ensureTracksForPeer error:', e))
        }
      },
    )

    // Listen for mDNS-discovered peers (auto-connect on same LAN).
    await listen<{ userId: string; addr: string; port: number }>(
      'lan_peer_discovered',
      ({ payload }) => handleLanPeerDiscovered(payload.userId, payload.addr, payload.port, localUserId),
    )

    // lan_peer_lost is handled implicitly — WebRTC disconnection fires
    // the onPeerDisconnected callback above; no extra action needed.

    // Relay Rust-native WebRTC signaling events out through the signaling transport.
    // NOTE: 'from' must be included so remote peers know who sent the signal;
    // the old browser-RTCPeerConnection implementation always set this explicitly.

    // Listen for incoming media tracks from Rust WebRTC on_track callback
    listen<{ userId: string; kind: string; trackId: string; streamId: string }>(
      'webrtc_track',
      async ({ payload }) => {
        if (payload.kind === 'audio') {
          // Only update voice UI if this peer is in the same voice channel
          const { useVoiceStore } = await import('./voiceStore')
          const voiceStore = useVoiceStore()
          const peerChannel = voiceStore.peerVoiceChannels[payload.userId]
          if (
            voiceStore.session &&
            peerChannel &&
            peerChannel.channelId === voiceStore.session.channelId &&
            peerChannel.serverId === voiceStore.session.serverId
          ) {
            voiceStore.updatePeer(payload.userId, { audioEnabled: true })
          }
        }
        // Video tracks are decoded in Rust — frames arrive via media_video_frame event
      },
    ).catch(e => logger.warn('network', 'webrtc_track listen failed:', e))

    // Incoming decoded video frames from Rust screen share pipeline
    // Rust emits either { path } (disk-based preview) or { dataUrl } (inline preview)
    listen<{ userId: string; frameNumber: number; path?: string; dataUrl?: string }>(
      'media_video_frame',
      async ({ payload }) => {
        const { useVoiceStore } = await import('./voiceStore')
        const voiceStore = useVoiceStore()
        let url: string
        if (payload.dataUrl) {
          url = payload.dataUrl
        } else if (payload.path) {
          const { convertFileSrc } = await import('@tauri-apps/api/core')
          url = convertFileSrc(payload.path) + `?v=${payload.frameNumber}`
        } else {
          return // neither path nor dataUrl — skip
        }
        voiceStore.screenFrameUrls[payload.userId] = url
        // Don't create a peer entry for the local user's own preview
        if (payload.userId !== 'self') {
          voiceStore.updatePeer(payload.userId, { screenSharing: true })
        }
      },
    ).catch(e => logger.warn('network', 'media_video_frame listen failed:', e))

    listen<{ userId: string }>(
      'media_screen_share_stopped',
      async ({ payload }) => {
        const { useVoiceStore } = await import('./voiceStore')
        const voiceStore = useVoiceStore()
        delete voiceStore.screenFrameUrls[payload.userId]
        // Don't update peer entry for the local user's own preview
        if (payload.userId !== 'self') {
          voiceStore.updatePeer(payload.userId, { screenSharing: false })
        }
      },
    ).catch(e => logger.warn('network', 'media_screen_share_stopped listen failed:', e))

    listen<{ to: string; sdp: string; relayOnly?: boolean }>('webrtc_offer', ({ payload }) => {
      sendSignal({ type: 'signal_offer', to: payload.to, from: localUserId, sdp: payload.sdp, relayOnly: payload.relayOnly === true })
        .catch(e => logger.warn('webrtc', 'relay webrtc_offer error:', e))
    }).catch(e => logger.warn('webrtc', 'webrtc_offer listen failed:', e))

    listen<{ userId: string }>('webrtc_relay_retry', ({ payload }) => {
      logger.info('webrtc', 'no direct path to', payload.userId, '— retrying via TURN relay')
    }).catch(e => logger.warn('webrtc', 'webrtc_relay_retry listen failed:', e))

    listen<{ userId: string; attempt: number }>('webrtc_ice_restart', ({ payload }) => {
      logger.info('webrtc', 'ICE to', payload.userId, 'disconnected — ICE restart, attempt', payload.attempt)
    }).catch(e => logger.warn('webrtc', 'webrtc_ice_restart listen failed:', e))

    listen<{ to: string; sdp: string }>('webrtc_answer', ({ payload }) => {
      sendSignal({ type: 'signal_answer', to: payload.to, from: localUserId, sdp: payload.sdp })
        .catch(e => logger.warn('webrtc', 'relay webrtc_answer error:', e))
    }).catch(e => logger.warn('webrtc', 'webrtc_answer listen failed:', e))

    listen<{ to: string; candidate: string; sdpMid: string | null; sdpMlineIndex: number | null }>(
      'webrtc_ice', ({ payload }) => {
        sendSignal({
          type: 'signal_ice',
          to: payload.to,
          from: localUserId,
          candidate: { candidate: payload.candidate, sdpMid: payload.sdpMid, sdpMLineIndex: payload.sdpMlineIndex },
        }).catch(e => logger.warn('webrtc', 'relay webrtc_ice error:', e))
      },
    ).catch(e => logger.warn('webrtc', 'webrtc_ice listen failed:', e))

    startHeartbeat()

    // Register the chunk-request function so attachmentService can ask peers for chunks.
    attachmentService.setRequestChunksFn((contentHash, peerId, chunkIndices) => {
      webrtcService.sendToPeer(peerId, {
        type: 'attachment_chunk_request',
        contentHash: `blake3:${contentHash}`,
        chunkIndices,
      })
    })

    // NAT detection — run after WebRTC is initialised (off the critical path).
    detectNATType().then(async (type) => {
      natType.value = type
      // Cache own public address from a single STUN probe for relay advertisement.
      if (type !== 'symmetric') {
        const { querySTUN } = await import('@/utils/natDetection')
        const addr = await querySTUN('stun.l.google.com:19302')
        if (addr) {
          ownPublicAddr.value = addr
          // Store public IP in Rust AppState for UPnP endpoint generation
          invoke('set_public_ip', { ip: addr.ip }).catch(() => {})
        }
      }
      logger.debug('network', `NAT type: ${type}`)
    }).catch(e => logger.warn('network', 'NAT detection error:', e))

    // Push the ICE servers to Rust now and whenever custom TURN settings change,
    // so the first connection attempt already uses them.
    import('@/stores/settingsStore').then(({ useSettingsStore }) => {
      const settingsStore = useSettingsStore()
      _cachedCustomTURN = settingsStore.settings.customTURNServers ?? []
      pushIceServers()
      watch(() => settingsStore.settings.customTURNServers, (servers) => {
        _cachedCustomTURN = servers ?? []
        pushIceServers()
      }, { deep: true })
    }).catch(() => { /* ignore in tests */ })

    // Auto-connect to rendezvous server if configured
    connectToRendezvous(localUserId).catch(e => {
      logger.warn('network', 'Rendezvous connection failed:', e)
      // Server unreachable at launch: retry through the normal backoff.
      if (_rendezvousUserId) scheduleReconnect()
    })
  }

  /**
   * Challenge-response authenticate with the rendezvous server and open a
   * WebSocket for signal relay. Also used by the reconnect path, so every
   * reconnect gets a fresh session token.
   */
  async function connectToRendezvous(localUserId: string) {
    const { useSettingsStore } = await import('./settingsStore')
    const settingsStore = useSettingsStore()
    const rendezvousUrl = settingsStore.settings.rendezvousServerUrl || _rendezvousUrlOverride
    if (!rendezvousUrl) return
    _rendezvousUserId = localUserId

    const token = await authenticateRendezvous(rendezvousUrl, localUserId)

    // Connect WebSocket through the WS signaling relay. The token goes in the
    // Authorization header of the upgrade (never the URL); the server takes
    // the user ID from it.
    await signalingService.connect(rendezvousWsUrl(rendezvousUrl), token)
    _connectedRendezvousUrl = rendezvousUrl
    logger.info('network', 'Connected to rendezvous WS')
    scheduleSessionRefresh(rendezvousUrl, localUserId)

    // Fetch TURN credentials (non-fatal)
    await fetchTurnCredentials(rendezvousUrl, localUserId)
  }

  /**
   * Challenge/verify with the rendezvous server. Stores and returns the
   * session token used for `/ws` and as `Authorization: Bearer` on REST calls.
   */
  async function authenticateRendezvous(rendezvousUrl: string, localUserId: string): Promise<string> {
    const { token, expiresAt } = await requestRendezvousToken(rendezvousUrl, localUserId)
    _rendezvousToken = token
    _rendezvousTokenExpiresAt = expiresAt
    logger.info('network', 'Authenticated with rendezvous server')
    return token
  }

  /**
   * The challenge/verify exchange itself, without storing the token: also
   * used for extra (join-time) connections, whose tokens must not replace
   * the primary connection's.
   */
  async function requestRendezvousToken(
    rendezvousUrl: string, localUserId: string,
  ): Promise<{ token: string; expiresAt: number | null }> {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()

    // 1. Request challenge nonce
    const challengeResp = await fetch(`${rendezvousUrl}/auth/challenge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: localUserId,
        public_sign_key: identityStore.publicSignKey ?? '',
        public_dh_key: identityStore.publicDHKey ?? '',
        display_name: identityStore.displayName,
      }),
    })
    if (!challengeResp.ok) throw new Error('Challenge request failed')
    const { challenge } = await challengeResp.json()

    // 2. Sign challenge with Ed25519 key
    const signature = cryptoService.sign(new TextEncoder().encode(challenge))

    // 3. Verify signature with server — receive bearer token
    const verifyResp = await fetch(`${rendezvousUrl}/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: localUserId,
        public_sign_key: identityStore.publicSignKey ?? '',
        public_dh_key: identityStore.publicDHKey ?? '',
        display_name: identityStore.displayName,
        signature,
        // The server keeps no challenge state: echo the signed challenge back.
        challenge,
      }),
    })
    if (!verifyResp.ok) throw new Error('Auth verify failed')
    const { token, expires_at } = await verifyResp.json()
    if (typeof token !== 'string' || !token) throw new Error('Auth verify returned no token')
    return { token, expiresAt: typeof expires_at === 'number' ? expires_at : null }
  }

  /**
   * The server closes /ws when the session token expires. Before that, at
   * 80% of the token's lifetime, re-authenticate and send the new token over
   * the open socket (`{ type: 'auth', token }`), which extends the session
   * without a reconnect. If this fails, the server's close still triggers the
   * normal reconnect with a fresh token.
   */
  function scheduleSessionRefresh(rendezvousUrl: string, localUserId: string, retry = false) {
    if (sessionRefreshTimer) { clearTimeout(sessionRefreshTimer); sessionRefreshTimer = null }
    if (_rendezvousTokenExpiresAt === null) return
    const remainingSecs = _rendezvousTokenExpiresAt - Date.now() / 1000
    const delaySecs = retry ? 60 : Math.max(30, remainingSecs * 0.8)
    if (delaySecs >= remainingSecs) return // expires first; the reconnect path takes over
    sessionRefreshTimer = setTimeout(async () => {
      sessionRefreshTimer = null
      if (_rendezvousUserId !== localUserId) return
      try {
        const token = await authenticateRendezvous(rendezvousUrl, localUserId)
        await signalingService.send({ type: 'auth', token })
        scheduleSessionRefresh(rendezvousUrl, localUserId)
      } catch (e) {
        logger.warn('network', 'Rendezvous session refresh failed:', e)
        scheduleSessionRefresh(rendezvousUrl, localUserId, true)
      }
    }, delaySecs * 1000)
  }

  /**
   * Fetch TURN credentials from the rendezvous server, push them to Rust, and
   * schedule a refresh at 80% of their TTL. Non-fatal: failures are logged and
   * retried after a minute. Authenticates with the current session token and
   * re-authenticates once if the server says it has expired.
   */
  async function fetchTurnCredentials(rendezvousUrl: string, localUserId: string) {
    if (turnRefreshTimer) { clearTimeout(turnRefreshTimer); turnRefreshTimer = null }
    let retryInSecs = 60
    try {
      const request = (token: string | null) => fetch(`${rendezvousUrl}/turn/credentials`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ user_id: localUserId }),
      })
      let turnResp = await request(_rendezvousToken)
      if (turnResp.status === 401) {
        turnResp = await request(await authenticateRendezvous(rendezvousUrl, localUserId))
      }
      if (turnResp.ok) {
        const { urls, username, credential, ttl } = await turnResp.json()
        _turnCredentials = { urls, username, credential }
        pushIceServers()
        logger.info('network', 'TURN credentials obtained')
        if (typeof ttl === 'number' && ttl > 0) retryInSecs = Math.max(60, Math.floor(ttl * 0.8))
      } else if (turnResp.status === 503) {
        return // server has no TURN configured — nothing to refresh
      }
    } catch (e) { logger.warn('network', 'TURN fetch failed:', e) }
    turnRefreshTimer = setTimeout(() => {
      fetchTurnCredentials(rendezvousUrl, localUserId).catch(() => {})
    }, retryInSecs * 1000)
  }

  /**
   * Join-time signaling fallback (network-compatibility-plan step 1.1): used
   * by JoinView/JoinModal when none of an invite's LAN/direct endpoints could
   * be reached. Ensures a rendezvous WebSocket is connected so `signal_send`
   * on the Rust side can route the offer/answer/ICE exchange through it
   * instead of a direct LAN connection.
   *
   * If signaling is already connected, the existing connection is reused
   * when it goes to the invite's server (or the invite names none). When the
   * invite names a different server, an extra connection to that server is
   * opened next to the primary one and signals to `peerId` (the inviter) go
   * through it; the primary connection is left alone.
   *
   * Otherwise connects using `url` — normally the invite's `rendezvous`
   * field — falling back to the locally configured rendezvousServerUrl if
   * `url` is empty. Throws if neither is available, or if the connection
   * can't be confirmed within `timeoutMs`.
   */
  async function connectRendezvousForJoin(
    localUserId: string, url: string | undefined, peerId?: string, timeoutMs = 8000,
  ): Promise<void> {
    if (signalingState.value === 'connected') {
      if (!url || !peerId || sameRendezvous(url, _connectedRendezvousUrl)) return
      await connectExtraRendezvous(localUserId, url, peerId, timeoutMs)
      return
    }

    let target = url
    if (!target) {
      const { useSettingsStore } = await import('./settingsStore')
      target = useSettingsStore().settings.rendezvousServerUrl
    }
    if (!target) throw new Error('No rendezvous server is available for this invite.')

    _rendezvousUrlOverride = target
    await connectToRendezvous(localUserId)
    await waitForConnected(timeoutMs)
  }

  /**
   * Open an extra rendezvous connection to `url` that carries the signals
   * to `peerId`, and wait until it is open. Its session token is kept apart
   * from the primary one. The connection stays open until `disconnect()`, so
   * later renegotiations (voice, video) with that peer still reach it; it is
   * not reconnected if the server drops it.
   */
  async function connectExtraRendezvous(localUserId: string, url: string, peerId: string, timeoutMs: number) {
    const { token } = await requestRendezvousToken(url, localUserId)
    const wsUrl = rendezvousWsUrl(url)
    const opened = waitForExtraRendezvous(wsUrl, timeoutMs)
    try {
      await signalingService.connectExtra(wsUrl, token, [peerId])
    } catch (e) {
      opened.catch(() => {})
      settleExtraWaiters(wsUrl, new Error('Could not open the connection to the invite\'s rendezvous server'))
      throw e
    }
    await opened
    logger.info('network', 'Connected to the invite\'s rendezvous server for', peerId)
  }

  function waitForExtraRendezvous(wsUrl: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        settleExtraWaiters(wsUrl, new Error('Signaling connection timed out'))
      }, timeoutMs)
      const list = _extraRendezvousWaiters.get(wsUrl) ?? []
      list.push({
        resolve: () => { clearTimeout(timer); resolve() },
        reject:  (e) => { clearTimeout(timer); reject(e) },
      })
      _extraRendezvousWaiters.set(wsUrl, list)
    })
  }

  /** Resolve (no error) or reject every waiter for `wsUrl`. */
  function settleExtraWaiters(wsUrl: string, error?: Error) {
    const list = _extraRendezvousWaiters.get(wsUrl)
    if (!list) return
    _extraRendezvousWaiters.delete(wsUrl)
    for (const w of list) {
      if (error) w.reject(error)
      else w.resolve()
    }
  }

  function handleExtraState({ url, state }: ExtraSignalState) {
    logger.debug('network', `extra rendezvous ${url}: ${state}`)
    if (state === 'connected') settleExtraWaiters(url)
    else if (state === 'error' || state === 'disconnected') {
      settleExtraWaiters(url, new Error(
        state === 'error' ? 'Could not reach the invite\'s rendezvous server' : 'The invite\'s rendezvous server closed the connection',
      ))
      if (state === 'disconnected') logger.warn('network', 'Extra rendezvous connection closed:', url)
    }
  }

  /**
   * ICE servers for every new peer connection, pushed to the Rust WebRTCManager.
   * Order: public STUN → custom TURN → rendezvous TURN.
   *
   * Relay-capable peers (`relayCapablePeers`) are not included: no peer runs a
   * TURN listener yet (deferred in Phase 5c), so those entries would only make
   * webrtc-rs send allocations to addresses with nothing behind them.
   */
  function buildICEServers(): RTCIceServer[] {
    const base: RTCIceServer[] = [
      { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    ]

    // User-configured custom TURN servers are always appended (regardless of NAT type).
    if (_cachedCustomTURN.length > 0) {
      base.push(..._cachedCustomTURN)
    }

    // Rendezvous-provided TURN credentials (from coturn shared-secret scheme).
    if (_turnCredentials) {
      base.push({
        urls:       _turnCredentials.urls,
        username:   _turnCredentials.username,
        credential: _turnCredentials.credential,
      })
    }

    return base
  }

  function pushIceServers() {
    webrtcService.setIceServers(buildICEServers())
      .catch(e => logger.warn('network', 'set ICE servers failed:', e))
  }

  /**
   * Disconnect from the signaling server and tear down all peers.
   */
  async function disconnect() {
    // Clear reconnect targets first: the WS task reports "disconnected".
    _rendezvousUserId = null
    _rendezvousToken = null
    _rendezvousTokenExpiresAt = null
    if (sessionRefreshTimer) {
      clearTimeout(sessionRefreshTimer)
      sessionRefreshTimer = null
    }
    _rendezvousUrlOverride = null
    _connectedRendezvousUrl = null
    for (const wsUrl of [..._extraRendezvousWaiters.keys()]) {
      settleExtraWaiters(wsUrl, new Error('Disconnected'))
    }
    signalingService.disconnectExtra().catch(() => {})
    serverUrl.value = ''
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    stopHeartbeat()
    if (turnRefreshTimer) {
      clearTimeout(turnRefreshTimer)
      turnRefreshTimer = null
    }
    reconnectAttempt.value = 0
    peerReconnector.stop()
    webrtcService.destroyAll()
    connectedPeers.value = []
    // Remove UPnP port mapping (non-fatal)
    invoke('upnp_remove_mapping').catch(() => {})
    await signalingService.disconnect()
  }

  /**
   * Send a signaling payload (routes through WS to rendezvous server).
   */
  async function sendSignal(payload: SignalPayload) {
    const signed = cryptoService.signJson(payload as Record<string, unknown>)
    await signalingService.send(signed as unknown as SignalPayload)
  }

  /**
   * Send data to a specific peer over WebRTC data channel.
   */
  function sendToPeer(userId: string, data: unknown): boolean {
    return webrtcService.sendToPeer(userId, data)
  }

  /**
   * Broadcast data to all connected peers via WebRTC data channels.
   */
  function broadcast(data: unknown) {
    webrtcService.broadcast(data)
  }

  /**
   * Send data only to connected peers that are members of `serverId`.
   * Chat messages, chat mutations and attachment requests go through this,
   * so peers outside the server never see them.
   */
  async function broadcastToServer(serverId: string, data: unknown) {
    const { useServersStore } = await import('./serversStore')
    const members = await useServersStore().ensureMembers(serverId)
    webrtcService.broadcastWhere(userId => userId in members, data)
  }

  /**
   * Initiate a WebRTC connection to a specific peer.
   */
  async function connectToPeer(userId: string) {
    logger.debug('network', 'createOffer →', userId)
    await webrtcService.createOffer(userId)
  }

  // ── Typing indicators ──────────────────────────────────────────────────────

  /**
   * Typing indicators go only to members of the channel's server. A channel we
   * cannot place in a server sends nothing.
   */
  function sendTypingStart(channelId: string) {
    sendTypingToServer({ type: 'typing_start', channelId })
  }

  function sendTypingStop(channelId: string) {
    sendTypingToServer({ type: 'typing_stop', channelId })
  }

  function sendTypingToServer(payload: { type: 'typing_start' | 'typing_stop'; channelId: string }) {
    findChannelServerId(payload.channelId)
      .then(serverId => {
        if (serverId) return broadcastToServer(serverId, payload)
        logger.warn('network', payload.type, ': channel', payload.channelId, 'is not in a known server, not sent')
      })
      .catch(e => logger.warn('network', payload.type, 'error:', e))
  }

  async function findChannelServerId(channelId: string): Promise<string | null> {
    const { useChannelsStore } = await import('./channelsStore')
    for (const [serverId, list] of Object.entries(useChannelsStore().channels)) {
      if (list.some(c => c.id === channelId)) return serverId
    }
    return null
  }

  /** True when we joined the server that owns `channelId` and `userId` is a member of it. */
  async function sharesChannelServer(userId: string, channelId: string): Promise<boolean> {
    const serverId = await findChannelServerId(channelId)
    if (!serverId) return false
    const { useServersStore } = await import('./serversStore')
    const serversStore = useServersStore()
    return serversStore.joinedServerIds.includes(serverId)
      && await serversStore.isServerMember(serverId, userId)
  }

  function getTypingUsers(channelId: string): string[] {
    return Object.entries(typingUsers.value)
      .filter(([, v]) => v.channelId === channelId)
      .map(([userId]) => userId)
  }

  // ── Internal handlers ──────────────────────────────────────────────────────

  function handleStateChange(state: string) {
    signalingState.value = state as SignalingState

    if ((state === 'disconnected' || state === 'error') && (_rendezvousUserId || serverUrl.value)) {
      scheduleReconnect()
    } else if (state === 'connected') {
      reconnectAttempt.value = 0
    }
  }

  /**
   * Auto-reconnect with exponential backoff. A rendezvous connection
   * re-authenticates first, since its session token may have expired.
   */
  function scheduleReconnect() {
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectAttempt.value++
    const delay = Math.min(1000 * Math.pow(2, reconnectAttempt.value - 1), 60000)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      const attempt = _rendezvousUserId
        ? connectToRendezvous(_rendezvousUserId)
        : signalingService.connect(serverUrl.value)
      // A failure before the WS task starts (e.g. auth request) emits no state event.
      attempt.catch(e => {
        logger.warn('network', 'Signaling reconnect failed:', e)
        if (_rendezvousUserId || serverUrl.value) scheduleReconnect()
      })
    }, delay)
  }

  function handleSignalMessage(payload: SignalPayload) {
    // The rendezvous server's reply when the addressee of our signal isn't
    // connected. It has no `from`. Recorded so waitForPeer can fail fast with
    // a clear "offline" message instead of waiting out the full timeout.
    if (payload.type === 'peer_unavailable') {
      logger.info('network', 'rendezvous: peer unavailable:', payload.to)
      const to = payload.to as string | undefined
      if (to) _peerUnavailableAt.set(to, Date.now())
      return
    }
    // Rendezvous session control replies. After `session_expired` the server
    // closes the socket and the reconnect path re-authenticates.
    if (payload.type === 'auth_ok' || payload.type === 'auth_failed' || payload.type === 'session_expired') {
      logger.info('network', `rendezvous: ${payload.type}`)
      return
    }

    const from = payload.from as string | undefined
    if (!from) return

    // Verify Ed25519 signature if present (soft check — backward compat with unsigned peers)
    const asObj = payload as unknown as Record<string, unknown>
    if (asObj['__sig']) {
      const senderKey = cryptoService.verifyJsonSignature(asObj)
      if (!senderKey) {
        logger.warn('network', 'signal from', from, 'has invalid signature — dropped')
        return
      }
    }

    logger.debug('network', 'signal rx:', payload.type, 'from:', from)
    switch (payload.type) {
      case 'signal_offer':
        webrtcService.handleOffer(from, payload.sdp as string, payload.relayOnly === true).catch(e => logger.warn('webrtc', 'signal_offer unhandled:', e))
        break
      case 'signal_answer':
        webrtcService.handleAnswer(from, payload.sdp as string).catch(e => logger.warn('webrtc', 'signal_answer unhandled:', e))
        break
      case 'signal_ice':
        webrtcService.handleIceCandidate(from, payload.candidate as RTCIceCandidateInit).catch(e => logger.warn('webrtc', 'signal_ice unhandled:', e))
        break
      default:
        // Other signaling messages (presence, relay, etc.) can be dispatched here
        handleDataChannelMessage(from, payload)
        break
    }
  }

  function handleDataChannelMessage(userId: string, data: unknown) {
    const msg = data as Record<string, unknown>
    if (!msg || typeof msg !== 'object' || !msg.type) return

    if (isRateLimited(userId)) return

    switch (msg.type) {
      case 'chat_message':
        if (!isValidChatMessage(msg)) { logger.warn('network', 'invalid chat_message from', userId); return }
        handleChatMessage(userId, msg)
        break
      case 'typing_start':
        if (!isValidTypingStart(msg)) { logger.warn('network', 'invalid typing_start from', userId); return }
        sharesChannelServer(userId, msg.channelId as string)
          .then(ok => {
            if (ok) handleTypingStart(userId, msg.channelId as string)
            else logger.warn('network', 'typing_start from', userId, 'for a channel outside our shared servers, dropped')
          })
          .catch(e => logger.warn('network', 'typing_start error:', e))
        break
      case 'typing_stop':
        handleTypingStopEvent(userId)
        break
      case 'mutation':
        if (!isValidMutation(msg)) { logger.warn('network', 'invalid mutation from', userId); return }
        handleMutationMessage(userId, msg).catch(e =>
          logger.warn('network', 'mutation error:', e)
        )
        break
      case 'emoji_image_request':
        handleEmojiImageRequest(userId, msg)
        break
      case 'emoji_image':
        handleEmojiImage(msg)
        break
      case 'device_link_request':
        handleDeviceLinkRequest(userId, msg)
        break
      case 'device_link_confirm':
        handleDeviceLinkConfirm(msg)
        break
      case 'device_attest':
        handleDeviceAttest(msg)
        break
      case 'presence_update':
        if (!isValidPresenceUpdate(msg)) { logger.warn('network', 'invalid presence_update from', userId); return }
        handlePresenceUpdate(userId, msg)
        break
      case 'profile_update':
        if (!isValidProfileUpdate(msg)) { logger.warn('network', 'invalid profile_update from', userId); return }
        handleProfileUpdate(userId, msg)
        break
      case 'profile_request':
        handleProfileRequest(userId)
        break
      case 'server_avatar_update':
        handleServerAvatarUpdate(msg).catch(e =>
          logger.warn('network', 'server_avatar_update error:', e)
        )
        break
      case 'voice_state':
        handleVoiceState(userId, msg).catch(e =>
          logger.warn('network', 'voice_state error:', e)
        )
        break
      case 'voice_join':
        if (!isValidVoiceJoin(msg)) { logger.warn('network', 'invalid voice_join from', userId); return }
        handleVoiceJoin(userId, msg)
        break
      case 'voice_leave':
        handleVoiceLeave(userId)
        break
      case 'voice_screen_share_start':
        handleVoiceScreenShareStart(userId)
        break
      case 'voice_screen_share_stop':
        handleVoiceScreenShareStop(userId)
        break
      case 'quality_request':
        handleQualityRequest(userId, msg)
        break
      case 'sync_neg_init':
      case 'sync_neg_reply':
      case 'sync_push':
      case 'sync_want':
        handleSyncMessage(userId, msg as unknown as SyncWireMessage).catch(e =>
          logger.warn('network', 'sync message error:', e)
        )
        break
      case 'server_join_request':
        handleServerJoinRequest(userId, msg).catch(e =>
          logger.warn('network', 'server_join_request error:', e)
        )
        break
      case 'attachment_want':
        handleAttachmentWant(userId, msg).catch(e =>
          logger.warn('network', 'attachment_want error:', e)
        )
        break
      case 'attachment_have':
        handleAttachmentHave(userId, msg)
        break
      case 'attachment_chunk_request':
        handleAttachmentChunkRequest(userId, msg).catch(e =>
          logger.warn('network', 'attachment_chunk_request error:', e)
        )
        break
      case 'attachment_chunk':
        handleAttachmentChunk(msg).catch(e =>
          logger.warn('network', 'attachment_chunk error:', e)
        )
        break
      case 'server_manifest':
        handleServerManifestReceived(msg)
        break
      case 'server_join_denied':
        handleServerJoinDenied(msg)
        break
      default:
        logger.debug('network', 'unhandled data message type:', msg.type)
    }
  }

  async function handleChatMessage(_userId: string, msg: Record<string, unknown>) {
    const { useMessagesStore } = await import('./messagesStore')
    const messagesStore = useMessagesStore()
    messagesStore.receiveEncryptedMessage(msg)
  }

  async function handleMutationMessage(fromUserId: string, msg: Record<string, unknown>) {
    let raw = msg.mutation as Record<string, unknown>
    if (!raw || typeof raw !== 'object') return
    if (raw.type === 'edit') {
      // Edit text and its signature arrive only inside envelopes (spec 08 §4.2).
      const { useMessagesStore } = await import('./messagesStore')
      const opened = await useMessagesStore().openEditMutation(msg.serverId, raw, msg.envelopes)
      if (!opened) {
        logger.warn('network', 'edit from', fromUserId, 'rejected: no envelope for us opens')
        return
      }
      raw = opened
    }
    // Signature + authorship checks (spec 08 §5). Only an authorized mutation is
    // applied, and only then is it marked verified.
    const { authorizeMutation, wireToUnverifiedMutation } = await import('@/services/mutationAuth')
    const auth = await authorizeMutation(wireToUnverifiedMutation(raw), {
      senderId: fromUserId,
      serverId: typeof msg.serverId === 'string' ? msg.serverId : undefined,
    })
    if (!auth.ok) {
      logger.warn('network', 'mutation from', fromUserId, 'rejected:', auth.reason)
      return
    }
    const mutation = auth.mutation
    const { useMessagesStore } = await import('./messagesStore')
    const messagesStore = useMessagesStore()
    await messagesStore.applyMutation(mutation)

    // Channel-level mutations: hydrate in-memory channel list
    if (['channel_create', 'channel_update', 'channel_delete', 'channel_acl_update'].includes(mutation.type)) {
      const { useChannelsStore } = await import('./channelsStore')
      const channelsStore = useChannelsStore()
      await channelsStore.applyChannelMutation(mutation)
    }

    // Server-level mutations also update in-memory server/member state
    if (['server_update', 'role_assign', 'role_revoke',
         'member_kick', 'member_ban', 'member_unban',
         'access_mode_update'].includes(mutation.type)) {
      const { useServersStore } = await import('./serversStore')
      const serversStore = useServersStore()
      serversStore.applyServerMutation(mutation)

      // Notify the local user if they were kicked or banned
      if (mutation.type === 'member_kick' || mutation.type === 'member_ban') {
        const { useIdentityStore } = await import('./identityStore')
        const myId = useIdentityStore().userId
        if (myId && mutation.targetId === myId && mutation.newContent) {
          const { serverId, reason } = JSON.parse(mutation.newContent) as { serverId: string; reason?: string }
          const server = serversStore.servers[serverId]
          const serverName = server?.name ?? 'the server'
          const action = mutation.type === 'member_ban' ? 'banned from' : 'removed from'
          const msg2 = reason ? `You were ${action} ${serverName}: ${reason}` : `You were ${action} ${serverName}`
          const { useUIStore } = await import('./uiStore')
          useUIStore().showNotification(msg2, 'warning')
        }
      }
    }

    // Voice-level mutations
    if (mutation.type === 'voice_kick' && mutation.newContent) {
      const { channelId, reason } = JSON.parse(mutation.newContent) as { channelId: string; reason?: string }
      const { useVoiceStore } = await import('./voiceStore')
      const voiceStore = useVoiceStore()
      const { useIdentityStore } = await import('./identityStore')
      const myId = useIdentityStore().userId

      if (myId && mutation.targetId === myId) {
        // I was kicked — leave the voice channel if I'm in the kicked channel
        if (voiceStore.session?.channelId === channelId) {
          await voiceStore.leaveVoiceChannel()
          const msg2 = reason ? `You were removed from voice: ${reason}` : 'You were removed from voice by an admin'
          const { useUIStore } = await import('./uiStore')
          useUIStore().showNotification(msg2, 'warning')
        }
      } else {
        // Someone else was kicked — remove them from voice peer state
        if (voiceStore.peerVoiceChannels[mutation.targetId]?.channelId === channelId) {
          voiceStore.removePeer(mutation.targetId)
          voiceStore.clearPeerVoiceChannel(mutation.targetId)
        }
      }
    }

    if (mutation.type === 'voice_mute' || mutation.type === 'voice_unmute') {
      const muting = mutation.type === 'voice_mute'
      const { reason } = mutation.newContent ? (JSON.parse(mutation.newContent) as { reason?: string }) : {}
      const { useVoiceStore } = await import('./voiceStore')
      const voiceStore = useVoiceStore()
      const { useIdentityStore } = await import('./identityStore')
      const myId = useIdentityStore().userId

      if (myId && mutation.targetId === myId) {
        // I was admin-muted/unmuted
        voiceStore.setAdminMuted(muting)
        if (muting) {
          const { useUIStore } = await import('./uiStore')
          const msg3 = reason ? `You were muted by an admin: ${reason}` : 'You were muted by an admin'
          useUIStore().showNotification(msg3, 'warning')
        }
      } else {
        // Another peer was muted/unmuted — update their peer entry
        voiceStore.updatePeer(mutation.targetId, { adminMuted: muting })
      }
    }

    if (mutation.type === 'channel_acl_update' && mutation.newContent) {
      const { useChannelsStore } = await import('./channelsStore')
      await useChannelsStore().persistAndSetAcl(JSON.parse(mutation.newContent))
    }

    // Channel mutations
    if (['channel_create', 'channel_update', 'channel_delete'].includes(mutation.type)) {
      const { useChannelsStore } = await import('./channelsStore')
      await useChannelsStore().applyChannelMutation(mutation)
    }

    // Member mutations
    if (mutation.type === 'member_join' && mutation.newContent) {
      const { useServersStore } = await import('./serversStore')
      const serversStore = useServersStore()
      const payload = JSON.parse(mutation.newContent)
      if (payload.serverId && payload.userId) {
        if (!serversStore.members[payload.serverId]) serversStore.members[payload.serverId] = {}
        serversStore.members[payload.serverId][payload.userId] = {
          userId: payload.userId,
          serverId: payload.serverId,
          displayName: payload.displayName ?? '',
          roles: payload.roles ?? ['member'],
          joinedAt: payload.joinedAt ?? mutation.createdAt,
          publicSignKey: payload.publicSignKey ?? '',
          publicDHKey: payload.publicDHKey ?? '',
          onlineStatus: 'offline',
        }
      }
    }

    if (mutation.type === 'member_profile_update' && mutation.newContent) {
      const { useServersStore } = await import('./serversStore')
      const serversStore = useServersStore()
      const patch = JSON.parse(mutation.newContent)
      if (patch.serverId) {
        serversStore.updateMemberProfile(patch.serverId, mutation.targetId, patch)
      }
      // Trigger image fetch for new hashes
      const hashesToFetch = [patch.avatarHash, patch.bannerHash].filter(Boolean) as string[]
      for (const hash of hashesToFetch) {
        const has = await invoke<boolean>('has_attachment', { contentHash: hash }).catch(() => false)
        if (!has) {
          broadcast({ type: 'attachment_want', contentHash: hash, messageId: '' })
        }
      }
    }

    // Emoji mutations
    if (mutation.type === 'emoji_add' && mutation.newContent) {
      const { useEmojiStore } = await import('./emojiStore')
      useEmojiStore().applyEmojiAddMutation(JSON.parse(mutation.newContent))
    }
    if (mutation.type === 'emoji_remove') {
      const { useEmojiStore } = await import('./emojiStore')
      useEmojiStore().applyEmojiRemoveMutation(mutation.targetId)
    }
    // Governance mutations (channelId === '__server__', type starts with 'governance_')
    if (mutation.channelId === '__server__' && mutation.type.startsWith('governance_') && mutation.newContent) {
      const serverId = mutation.targetId
      if (serverId) {
        const { useGovernanceStore } = await import('./governanceStore')
        await useGovernanceStore().applyGovernanceMutation(
          serverId,
          mutation.id,
          mutation.type,
          JSON.parse(mutation.newContent),
        )
      }
    }
  }

  async function handleEmojiImageRequest(fromUserId: string, msg: Record<string, unknown>) {
    const emojiId = msg.emojiId as string
    if (!emojiId) return
    const { useEmojiStore } = await import('./emojiStore')
    const emojiStore = useEmojiStore()
    // Find which server this emoji belongs to
    for (const [serverId, serverEmoji] of Object.entries(emojiStore.custom)) {
      if (serverEmoji[emojiId]) {
        try {
          const dataUrl = await emojiStore.getEmojiImage(emojiId, serverId)
          // Strip data URI prefix and send raw base64
          const base64 = dataUrl.replace('data:image/webp;base64,', '')
          const bytes = Array.from(atob(base64), c => c.charCodeAt(0))
          webrtcService.sendToPeer(fromUserId, { type: 'emoji_image', emojiId, imageBytes: bytes })
        } catch {
          // Ignore — peer will retry later
        }
        break
      }
    }
  }

  async function handleEmojiImage(msg: Record<string, unknown>) {
    const emojiId    = msg.emojiId as string
    const imageBytes = msg.imageBytes as number[]
    if (!emojiId || !imageBytes) return
    const { useEmojiStore } = await import('./emojiStore')
    const emojiStore = useEmojiStore()
    // Find server for this emoji (metadata must have arrived via emoji_sync first)
    for (const [serverId, serverEmoji] of Object.entries(emojiStore.custom)) {
      if (serverEmoji[emojiId]) {
        await emojiStore.storeEmojiImage(emojiId, serverId, imageBytes)
        break
      }
    }
  }

  function handleTypingStart(userId: string, channelId: string) {
    // Clear existing timeout for this user
    if (typingUsers.value[userId]) {
      clearTimeout(typingUsers.value[userId].timeout)
    }

    // Auto-expire after 5 seconds
    const timeout = setTimeout(() => {
      delete typingUsers.value[userId]
      typingUsers.value = { ...typingUsers.value }
    }, 5000)

    typingUsers.value = {
      ...typingUsers.value,
      [userId]: { channelId, timeout },
    }
  }

  async function gossipOwnDevice(peerId: string) {
    const { useDevicesStore } = await import('./devicesStore')
    const devicesStore = useDevicesStore()
    if (!devicesStore.deviceId || !devicesStore.deviceSignKey || !devicesStore.deviceDHKey) return
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()
    if (!identityStore.userId) return
    webrtcService.sendToPeer(peerId, {
      type:         'device_attest',
      device: {
        deviceId:      devicesStore.deviceId,
        userId:        identityStore.userId,
        publicSignKey: devicesStore.deviceSignKey,
        publicDHKey:   devicesStore.deviceDHKey,
        attestedBy:    null,
        attestationSig: null,
        revoked:       false,
        createdAt:     new Date().toISOString(),
      },
      // Include identity keys so the peer can populate member records
      // for message decryption before sync delivers member_join mutations.
      identitySignKey: identityStore.publicSignKey,
      identityDHKey:   identityStore.publicDHKey,
    })
  }

  async function handlePresenceUpdate(fromUserId: string, msg: Record<string, unknown>) {
    const status = msg.status as string
    if (!status) return
    // Treat any incoming presence as a heartbeat from that peer.
    if (status !== 'offline') lastHeartbeatFrom.set(fromUserId, Date.now())

    // Track relay capability — for a future peer-hosted TURN relay (deferred, Phase 5c).
    if (msg.relayCapable === true && typeof msg.relayAddr === 'string') {
      relayCapablePeers.value = { ...relayCapablePeers.value, [fromUserId]: msg.relayAddr }
    } else if (status === 'offline') {
      const updated = { ...relayCapablePeers.value }
      delete updated[fromUserId]
      relayCapablePeers.value = updated
    }

    const { useServersStore } = await import('./serversStore')
    const serversStore = useServersStore()
    for (const sid of serversStore.joinedServerIds) {
      serversStore.updateMemberStatus(sid, fromUserId, status as any)
    }
  }

  async function handleProfileUpdate(fromUserId: string, msg: Record<string, unknown>) {
    const payload = msg.payload as Record<string, unknown> | undefined
    if (!payload) return
    const { useServersStore } = await import('./serversStore')
    const serversStore = useServersStore()
    for (const sid of serversStore.joinedServerIds) {
      serversStore.updateMemberProfile(sid, fromUserId, {
        displayName:   payload.displayName   as string | undefined,
        avatarHash:    payload.avatarHash    as string | null | undefined,
        bio:           payload.bio           as string | null | undefined,
        bannerColor:   payload.bannerColor   as string | null | undefined,
        bannerHash:    payload.bannerHash    as string | null | undefined,
      })
    }

    // Fetch images we don't have locally
    const hashesToFetch = [payload.avatarHash, payload.bannerHash].filter(Boolean) as string[]
    for (const hash of hashesToFetch) {
      const has = await invoke<boolean>('has_attachment', { contentHash: hash }).catch(() => false)
      if (!has) {
        broadcast({ type: 'attachment_want', contentHash: hash, messageId: '' })
      }
    }
  }

  async function handleProfileRequest(fromUserId: string) {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()
    webrtcService.sendToPeer(fromUserId, {
      type:    'profile_update',
      payload: {
        displayName:   identityStore.displayName,
        avatarHash:    identityStore.avatarHash,
        bio:           identityStore.bio,
        bannerColor:   identityStore.bannerColor,
        bannerHash:    identityStore.bannerHash,
      },
    })
  }

  /** Send a presence_update to all connected peers. */
  async function broadcastPresence(status: string) {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()
    if (!identityStore.userId) return
    const isRelayCapable = natType.value === 'open' || natType.value === 'restricted'
    broadcast({
      type:         'presence_update',
      userId:       identityStore.userId,
      status,
      timestamp:    Date.now(),
      relayCapable: isRelayCapable,
      relayAddr:    isRelayCapable && ownPublicAddr.value
        ? `${ownPublicAddr.value.ip}:3479`
        : undefined,
    })
  }

  /** Send a profile_update to all connected peers. */
  async function broadcastProfile(payload: {
    displayName?:   string
    avatarHash?:    string | null
    bio?:           string | null
    bannerColor?:   string | null
    bannerHash?:    string | null
  }) {
    broadcast({ type: 'profile_update', payload })
  }

  /** Request a profile_update from a specific peer. */
  async function requestProfile(peerId: string) {
    webrtcService.sendToPeer(peerId, { type: 'profile_request' })
  }

  /** Send own presence+profile to a single newly connected peer. */
  async function gossipOwnPresence(peerId: string) {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()
    if (!identityStore.userId) return
    const statusKey = `hexfield_own_status_${identityStore.userId}`
    const status = (localStorage.getItem(statusKey) as string | null) ?? 'online'
    const isRelayCapable = natType.value === 'open' || natType.value === 'restricted'
    webrtcService.sendToPeer(peerId, {
      type:         'presence_update',
      userId:       identityStore.userId,
      status,
      timestamp:    Date.now(),
      relayCapable: isRelayCapable,
      relayAddr:    isRelayCapable && ownPublicAddr.value
        ? `${ownPublicAddr.value.ip}:3479`
        : undefined,
    })
  }

  /** Send own profile to a single newly connected peer. */
  async function gossipOwnProfile(peerId: string) {
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()
    webrtcService.sendToPeer(peerId, {
      type:    'profile_update',
      payload: {
        displayName: identityStore.displayName,
        avatarHash:  identityStore.avatarHash,
        bio:         identityStore.bio,
        bannerColor: identityStore.bannerColor,
        bannerHash:  identityStore.bannerHash,
      },
    })
  }

  /** Send own voice state to a single newly connected peer. */
  async function gossipOwnVoiceState(peerId: string) {
    const { useVoiceStore } = await import('./voiceStore')
    const voiceStore = useVoiceStore()
    if (!voiceStore.session) return
    webrtcService.sendToPeer(peerId, {
      type:      'voice_state',
      channelId: voiceStore.session.channelId,
      serverId:  voiceStore.session.serverId,
      screenSharing: voiceStore.screenShareActive,
    })
  }

  /** Ensure our existing audio/video tracks are added to a peer that connected or left the relay. */
  async function ensureTracksForPeer(peerId: string) {
    const { useVoiceStore } = await import('./voiceStore')
    const voiceStore = useVoiceStore()
    if (!voiceStore.session) return
    await invoke('webrtc_ensure_tracks', { peerId })
  }

  async function handleServerAvatarUpdate(msg: Record<string, unknown>) {
    const serverId   = msg.serverId   as string | undefined
    const avatarHash = msg.avatarHash as string | undefined
    if (!serverId || !avatarHash) return
    const { useServersStore } = await import('./serversStore')
    const serversStore = useServersStore()
    if (serversStore.joinedServerIds.includes(serverId)) {
      await serversStore.updateServerAvatarHash(serverId, avatarHash)

      // Fetch the image if we don't have it locally
      const has = await invoke<boolean>('has_attachment', { contentHash: avatarHash }).catch(() => false)
      if (!has) {
        broadcast({ type: 'attachment_want', contentHash: avatarHash, messageId: '' })
      }
    }
  }

  /** Broadcast a server avatar change to all peers. */
  async function broadcastServerAvatar(serverId: string, avatarHash: string | null) {
    broadcast({ type: 'server_avatar_update', serverId, avatarHash })
  }

  // ── Attachment gossip (Phase 5b) ───────────────────────────────────────────

  /**
   * Tell peers that we want to download `contentHash`.
   * Any peer who has the file will reply with `attachment_have`.
   * A chat attachment's hash goes only to members of the message's server;
   * avatars and emoji (no `messageId`) still go to every connected peer.
   */
  function broadcastAttachmentWant(contentHash: string, messageId: string) {
    const payload = { type: 'attachment_want', contentHash, messageId }
    if (!messageId) {
      broadcast(payload)
      return
    }
    findMessageServerId(messageId)
      .then(serverId => {
        if (serverId) return broadcastToServer(serverId, payload)
        logger.warn('network', 'attachment_want: message', messageId, 'is not loaded, request not sent')
      })
      .catch(e => logger.warn('network', 'attachment_want error:', e))
  }

  async function findMessageServerId(messageId: string): Promise<string | null> {
    const { useMessagesStore } = await import('./messagesStore')
    for (const msgs of Object.values(useMessagesStore().messages)) {
      const found = msgs.find(m => m.id === messageId)
      if (found) return found.serverId
    }
    return null
  }

  /** `blake3:<hex>` or bare hex → bare 64-char lowercase hex, or null when malformed. */
  function attachmentHashHex(contentHash: unknown): string | null {
    if (typeof contentHash !== 'string') return null
    const hex = contentHash.startsWith('blake3:') ? contentHash.slice('blake3:'.length) : contentHash
    return /^[0-9a-f]{64}$/.test(hex) ? hex : null
  }

  // Seeding decisions per `peer|hash`, so a burst of chunk requests costs one lookup.
  const ATTACHMENT_ACCESS_TTL_MS = 30_000
  const attachmentAccess = new Map<string, { ok: boolean; at: number }>()

  /**
   * True when `peerId` may fetch `hashHex` from us: we and the peer share a
   * server where the file is in use (a chat attachment, a member avatar or
   * banner, or a server avatar; spec 12). Our own avatar and banner count as
   * in use in every server we joined.
   */
  async function peerMayFetchAttachment(peerId: string, hashHex: string): Promise<boolean> {
    const key = `${peerId}|${hashHex}`
    const cached = attachmentAccess.get(key)
    if (cached && Date.now() - cached.at < ATTACHMENT_ACCESS_TTL_MS) return cached.ok

    const { useIdentityStore } = await import('./identityStore')
    const { useServersStore } = await import('./serversStore')
    const identityStore = useIdentityStore()
    const serversStore  = useServersStore()
    const found = await invoke<string[]>('attachment_server_ids', { contentHash: hashHex })
    const serverIds = new Set(Array.isArray(found) ? found : [])
    const own = [identityStore.avatarHash, identityStore.bannerHash].map(h => attachmentHashHex(h))
    if (own.includes(hashHex)) serversStore.joinedServerIds.forEach(id => serverIds.add(id))
    let ok = false
    for (const serverId of serverIds) {
      if (serversStore.joinedServerIds.includes(serverId) && await serversStore.isServerMember(serverId, peerId)) {
        ok = true
        break
      }
    }
    if (attachmentAccess.size > 1000) attachmentAccess.clear()
    attachmentAccess.set(key, { ok, at: Date.now() })
    return ok
  }

  /**
   * A peer is asking whether we have `contentHash`.
   * Called for broadcast — send back `attachment_have` if we hold it and the
   * peer shares a server where it is in use.
   */
  async function handleAttachmentWant(fromUserId: string, msg: Record<string, unknown>) {
    const contentHash = msg.contentHash as string
    const hashHex = attachmentHashHex(contentHash)
    if (!hashHex) return
    // Relay policy: full attachments never travel over a TURN relay.
    if (isRelayed(fromUserId)) return
    const have = await invoke<boolean>('has_attachment', { contentHash: hashHex })
    if (!have) return
    if (!await peerMayFetchAttachment(fromUserId, hashHex)) {
      logger.info('network', 'not offering', hashHex, 'to', fromUserId, '(no shared server uses it)')
      return
    }
    webrtcService.sendToPeer(fromUserId, {
      type: 'attachment_have',
      contentHash,
    })
  }

  /**
   * A peer says they have `contentHash` — register them as a seeder and
   * request missing chunks.
   */
  function handleAttachmentHave(fromUserId: string, msg: Record<string, unknown>) {
    const hashHex = attachmentHashHex(msg.contentHash)
    if (!hashHex) return
    // Relay policy: don't download from a peer we only reach through a relay.
    if (isRelayed(fromUserId)) return
    attachmentService.addSeeder(hashHex, fromUserId)
  }

  /**
   * A peer requests specific chunks of an attachment we hold.
   */
  async function handleAttachmentChunkRequest(fromUserId: string, msg: Record<string, unknown>) {
    const contentHash = msg.contentHash as string
    const indices = msg.chunkIndices as number[]
    const hashHex = attachmentHashHex(contentHash)
    if (!hashHex || !Array.isArray(indices)) return
    if (isRelayed(fromUserId)) {
      logger.info('network', 'refusing attachment chunks to relayed peer', fromUserId, '(relay policy)')
      return
    }
    if (!await peerMayFetchAttachment(fromUserId, hashHex)) {
      logger.warn('network', 'refusing attachment chunks of', hashHex, 'to', fromUserId, '(no shared server uses it)')
      return
    }
    for (const idx of indices) {
      if (!Number.isInteger(idx) || idx < 0) continue
      const data = await attachmentService.readChunkForSeeding(hashHex, idx)
      if (data) {
        webrtcService.sendToPeer(fromUserId, {
          type:         'attachment_chunk',
          contentHash,
          chunkIndex:   idx,
          data,
        })
      }
    }
  }

  /**
   * An inbound chunk for an ongoing download.
   */
  async function handleAttachmentChunk(msg: Record<string, unknown>) {
    const chunkIndex  = msg.chunkIndex  as number
    const data        = msg.data        as number[]
    const totalChunks = msg.totalChunks as number | undefined
    const hashHex = attachmentHashHex(msg.contentHash)
    if (!hashHex || !Number.isInteger(chunkIndex) || chunkIndex < 0 || !Array.isArray(data)) return
    // Only chunks of a download we started are written to disk.
    if (!attachmentService.isDownloading(hashHex)) return
    // totalChunks may not be in the message (older clients) — fall back to 0 and let Rust work it out
    await attachmentService.receiveChunk(hashHex, chunkIndex, data, totalChunks ?? 0)
  }

  async function handleDeviceLinkRequest(_fromUserId: string, msg: Record<string, unknown>) {
    const { useDevicesStore } = await import('./devicesStore')
    const devicesStore = useDevicesStore()
    const linkToken    = msg.linkToken as string
    if (!devicesStore.isLinkTokenValid(linkToken)) {
      logger.warn('network', 'device_link_request: invalid or expired link token')
      return
    }
    devicesStore.pendingLinkRequest = {
      deviceId:      msg.deviceId      as string,
      publicSignKey: msg.publicSignKey as string,
      publicDHKey:   msg.publicDHKey   as string,
      displayName:   (msg.displayName  as string | undefined) ?? 'New Device',
    }
  }

  async function handleDeviceLinkConfirm(msg: Record<string, unknown>) {
    const device = msg.device as import('@/types/core').Device | undefined
    if (!device) return
    const { useDevicesStore } = await import('./devicesStore')
    await useDevicesStore().receiveAttestedDevice(device)
  }

  async function handleDeviceAttest(msg: Record<string, unknown>) {
    const device = msg.device as import('@/types/core').Device | undefined
    if (!device) return
    const { useDevicesStore } = await import('./devicesStore')
    await useDevicesStore().receiveAttestedDevice(device)

    // Propagate identity keys to server member records so
    // receiveEncryptedMessage can decrypt before sync delivers member_join.
    const identitySignKey = msg.identitySignKey as string | undefined
    const identityDHKey   = msg.identityDHKey   as string | undefined
    if (identitySignKey && identityDHKey && device.userId) {
      const { useServersStore } = await import('./serversStore')
      const serversStore = useServersStore()
      for (const sid of serversStore.joinedServerIds) {
        const member = serversStore.members[sid]?.[device.userId]
        if (member && (!member.publicSignKey || !member.publicDHKey)) {
          member.publicSignKey = identitySignKey
          member.publicDHKey   = identityDHKey
        }
      }
    }
  }

  /** Handle voice_state gossip received on peer connect (one-shot state sync). */
  async function handleVoiceState(userId: string, msg: Record<string, unknown>) {
    const channelId = msg.channelId as string | undefined
    const serverId  = msg.serverId  as string | undefined
    if (!channelId || !serverId) return
    const { useVoiceStore } = await import('./voiceStore')
    const voiceStore = useVoiceStore()
    // Track where this peer is in voice (sidebar display)
    voiceStore.setPeerVoiceChannel(userId, channelId, serverId)
    // If we're in the same channel, add them as a live peer
    if (voiceStore.session?.channelId === channelId) {
      voiceStore.updatePeer(userId, {
        audioEnabled: true,
        screenSharing: msg.screenSharing === true,
      })
    }
  }

  async function handleVoiceJoin(userId: string, msg: Record<string, unknown>) {
    const { useVoiceStore }   = await import('./voiceStore')
    const voiceStore = useVoiceStore()
    const channelId  = msg.channelId as string | undefined
    const serverId   = msg.serverId  as string | undefined
    if (!channelId || !serverId) return
    // Always track where this peer is in voice (so sidebar shows it even for non-participants)
    voiceStore.setPeerVoiceChannel(userId, channelId, serverId)
    // Notify: someone joined a voice channel (only if we are in the same channel)
    if (voiceStore.session?.channelId === channelId) {
      const serverId = voiceStore.session?.serverId
      const peerName = (await import('./serversStore')).useServersStore()
        .members[serverId ?? '']?.[userId]?.displayName ?? userId.slice(0, 8)
      ;(await import('./notificationStore')).useNotificationStore().notify({
        type:      'join_other',
        serverId,
        channelId,
        authorId:  userId,
        titleText: `${peerName} joined voice`,
      }).catch(() => {})
    }
    if (voiceStore.session?.channelId === channelId) {
      voiceStore.updatePeer(userId, { audioEnabled: true })
      // Reply only if this is an initial announce (not a reply), to avoid a ping-pong loop.
      if (!msg.isReply) {
        sendToPeer(userId, { type: 'voice_join', channelId, serverId: voiceStore.session?.serverId, isReply: true })
      }
    }
  }

  async function handleVoiceLeave(userId: string) {
    const { useVoiceStore } = await import('./voiceStore')
    const voiceStore = useVoiceStore()
    const serverId = voiceStore.session?.serverId
    const channelId = voiceStore.session?.channelId
    voiceStore.removePeer(userId)
    voiceStore.clearPeerVoiceChannel(userId)
    // Notify: peer left voice (only meaningful if we were in the same session)
    if (serverId) {
      const peerName = (await import('./serversStore')).useServersStore()
        .members[serverId]?.[userId]?.displayName ?? userId.slice(0, 8)
      ;(await import('./notificationStore')).useNotificationStore().notify({
        type:      'leave',
        serverId,
        channelId,
        authorId:  userId,
        titleText: `${peerName} left voice`,
      }).catch(() => {})
    }
  }

  async function handleVoiceScreenShareStart(userId: string) {
    const { useVoiceStore } = await import('./voiceStore')
    useVoiceStore().updatePeer(userId, { screenSharing: true })
  }

  async function handleVoiceScreenShareStop(userId: string) {
    const { useVoiceStore } = await import('./voiceStore')
    const voiceStore = useVoiceStore()
    delete voiceStore.screenFrameUrls[userId]
    voiceStore.updatePeer(userId, { screenSharing: false })
  }

  async function handleQualityRequest(userId: string, msg: Record<string, unknown>) {
    const tier = typeof msg.tier === 'string' ? msg.tier : 'low'
    try {
      await invoke('webrtc_set_peer_quality', { peerId: userId, tier })
      logger.debug('network', `switched quality for peer ${userId} to ${tier}`)
    } catch (e) {
      logger.warn('network', 'quality switch failed:', e)
    }
  }

  async function handleVoicePeerDisconnect(userId: string) {
    const { useVoiceStore } = await import('./voiceStore')
    const voiceStore = useVoiceStore()
    voiceStore.removePeer(userId)
    voiceStore.clearPeerVoiceChannel(userId)
  }

  function handleTypingStopEvent(userId: string) {
    if (typingUsers.value[userId]) {
      clearTimeout(typingUsers.value[userId].timeout)
      delete typingUsers.value[userId]
      typingUsers.value = { ...typingUsers.value }
    }
  }

  /**
   * Returns a promise that resolves once signalingState === 'connected',
   * or rejects if the timeout elapses first.
   */
  function waitForConnected(timeoutMs = 12000): Promise<void> {
    if (signalingState.value === 'connected') return Promise.resolve()
    return new Promise((resolve, reject) => {
      const start = Date.now()
      const check = () => {
        if (signalingState.value === 'connected') return resolve()
        if (Date.now() - start >= timeoutMs) return reject(new Error('Signaling connection timed out'))
        setTimeout(check, 150)
      }
      check()
    })
  }

  /**
   * Resolves when a specific peer appears in `connectedPeers` (WebRTC connected).
   * Rejects early — instead of waiting out the full timeout — if the
   * rendezvous server reports `peer_unavailable` for this userId while we
   * wait (join fallback, network-compatibility-plan step 1.1). That rejection
   * carries the message `peer_unavailable:<userId>` so callers can show a
   * distinct "they're offline" message.
   */
  function waitForPeer(userId: string, timeoutMs = 15000): Promise<void> {
    if (connectedPeers.value.includes(userId)) return Promise.resolve()
    const start = Date.now()
    // Ignore any stale peer_unavailable report from before this wait started.
    const staleAt = _peerUnavailableAt.get(userId)
    if (staleAt !== undefined && staleAt < start) _peerUnavailableAt.delete(userId)
    return new Promise((resolve, reject) => {
      const check = () => {
        if (connectedPeers.value.includes(userId)) return resolve()
        const unavailableAt = _peerUnavailableAt.get(userId)
        if (unavailableAt !== undefined && unavailableAt >= start) {
          return reject(new Error(`peer_unavailable:${userId}`))
        }
        if (Date.now() - start >= timeoutMs) return reject(new Error('Peer connection timed out'))
        setTimeout(check, 200)
      }
      check()
    })
  }

  /**
   * Connect to a peer's LAN signal server, then initiate WebRTC.
   * Called from JoinModal (Priority 2) and mDNS auto-discover (Priority 1).
   */
  async function connectViaDirect(userId: string, addr: string, port: number): Promise<void> {
    await invoke('lan_connect_peer', { userId, endpoints: [{ addr, port }] })
  }

  /**
   * Send a `server_join_request` to a peer and wait for them to respond with
   * the full `ServerManifest`. Resolves with the manifest or rejects on timeout.
   */
  async function requestServerManifest(
    peerId: string,
    serverId: string,
    inviteToken: string,
    timeoutMs = 20000,
  ): Promise<ServerManifest> {
    logger.info('network', 'requesting manifest from', peerId, 'server:', serverId)
    // Include our identity so the owner can upsert us as a member immediately.
    const { useIdentityStore } = await import('./identityStore')
    const identityStore = useIdentityStore()

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        _pendingServerJoin = null
        reject(new Error('Server manifest request timed out'))
      }, timeoutMs)

      _pendingServerJoin = {
        resolve: (manifest) => { clearTimeout(timer); resolve(manifest) },
        reject:  (err)      => { clearTimeout(timer); reject(err)      },
      }

      const payload = {
        type:          'server_join_request',
        inviteToken,
        serverId,
        displayName:   identityStore.displayName,
        publicSignKey: identityStore.publicSignKey ?? '',
        publicDHKey:   identityStore.publicDHKey   ?? '',
      }

      // sendToPeer returns false if the data channel is not yet open in Rust (e.g. a
      // second WebRTC offer replaced the first before its DC opened, leaving the new
      // PC's DC slot temporarily null). Retry every 500 ms so the request isn't
      // silently dropped during the brief window when the DC handshake is finishing.
      const trySend = () => {
        if (!_pendingServerJoin) return   // already resolved or rejected
        if (!sendToPeer(peerId, payload)) {
          logger.debug('network', 'manifest DC not ready — retry for', peerId)
          setTimeout(trySend, 500)
        }
      }
      trySend()
    })
  }

  /** Text shown to a joiner whose open-mode join was refused by `admitMember`. */
  const JOIN_DENY_TEXT: Record<string, string> = {
    not_found:    'Server not found',
    missing_keys: 'Join request is missing identity keys',
    banned:       'You are banned from this server',
    key_conflict: 'Your identity keys do not match the keys known for your user ID',
  }

  /** Received by the server owner — validate token, send back full manifest (or queue if closed). */
  async function handleServerJoinRequest(
    fromUserId: string,
    msg: Record<string, unknown>,
  ) {
    const { useServersStore }  = await import('./serversStore')
    const { useChannelsStore } = await import('./channelsStore')
    const { useIdentityStore } = await import('./identityStore')
    const { v7: uuidv7 } = await import('uuid')

    const serversStore  = useServersStore()
    const channelsStore = useChannelsStore()
    const identityStore = useIdentityStore()

    const token    = msg.inviteToken as string
    const serverId = msg.serverId   as string

    const tokenStatus = await serversStore.validateInviteToken(token, serverId)
    if (tokenStatus !== 'ok') {
      logger.warn('network', 'join denied:', tokenStatus, 'from:', fromUserId)
      const reasonMap: Record<string, string> = {
        not_found:        'Invalid or expired invite token',
        invite_expired:   'This invite link has expired',
        invite_exhausted: 'This invite link has reached its maximum uses',
      }
      sendToPeer(fromUserId, { type: 'server_join_denied', reason: tokenStatus, error: reasonMap[tokenStatus] ?? 'Invalid token' })
      return
    }

    const server = serversStore.servers[serverId]
    if (!server) {
      sendToPeer(fromUserId, { type: 'server_join_denied', reason: 'not_found', error: 'Server not found' })
      return
    }

    const joinerDisplayName   = (msg.displayName   as string | undefined) ?? 'Player'
    const joinerPublicSignKey = (msg.publicSignKey as string | undefined) ?? ''
    const joinerPublicDHKey   = (msg.publicDHKey   as string | undefined) ?? ''

    // If the server is in closed mode — queue the request and notify the joiner
    if (server.accessMode === 'closed') {
      const req = {
        id:            uuidv7(),
        serverId,
        userId:        fromUserId,
        displayName:   joinerDisplayName,
        publicSignKey: joinerPublicSignKey,
        publicDHKey:   joinerPublicDHKey,
        requestedAt:   new Date().toISOString(),
        status:        'pending' as const,
      }
      await serversStore.queueJoinRequest(req)
      sendToPeer(fromUserId, { type: 'server_join_denied', reason: 'server_closed' })
      // Notify local admins
      const { useUIStore } = await import('./uiStore')
      useUIStore().showNotification(`${joinerDisplayName} requested to join ${server.name}`, 'info')
      return
    }

    // Open mode — admit the joiner and send the manifest immediately. admitMember
    // refuses missing keys, banned users and a key change for a known user ID,
    // and signs the admission the joiner's member_join must carry (spec 11 §4.1).
    const admit = await serversStore.admitMember({
      userId:        fromUserId,
      serverId,
      displayName:   joinerDisplayName,
      publicSignKey: joinerPublicSignKey,
      publicDHKey:   joinerPublicDHKey,
    })
    if (!admit.ok) {
      logger.warn('network', 'join denied:', admit.reason, 'from:', fromUserId)
      sendToPeer(fromUserId, { type: 'server_join_denied', reason: admit.reason, error: JOIN_DENY_TEXT[admit.reason] })
      return
    }

    const manifest: ServerManifest = {
      v:        1,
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

    sendToPeer(fromUserId, { type: 'server_manifest', manifest })
    logger.info('network', 'manifest sent to:', fromUserId, 'server:', serverId)
  }

  /** Received by the joiner — resolve the pending join promise. */
  function handleServerManifestReceived(msg: Record<string, unknown>) {
    const manifest = msg.manifest as ServerManifest | undefined
    if (!manifest || !manifest.server?.id) {
      _pendingServerJoin?.reject(new Error('Received invalid server manifest'))
      _pendingServerJoin = null
      return
    }
    _pendingServerJoin?.resolve(manifest)
    _pendingServerJoin = null
    logger.info('network', 'manifest received for server:', manifest.server?.id)
  }

  /** Received by the joiner when the admin denies (or defers) the join request. */
  async function handleServerJoinDenied(msg: Record<string, unknown>) {
    const reason = msg.reason as string | undefined
    const { useUIStore } = await import('./uiStore')
    const uiStore = useUIStore()

    if (reason === 'server_closed') {
      _pendingServerJoin?.reject(new Error('server_closed'))
      uiStore.showNotification('This server requires admin approval. Your request has been queued.', 'info')
    } else if (reason === 'invite_expired') {
      _pendingServerJoin?.reject(new Error('invite_expired'))
      uiStore.showNotification('This invite link has expired. Ask for a new one.', 'warning')
    } else if (reason === 'invite_exhausted') {
      _pendingServerJoin?.reject(new Error('invite_exhausted'))
      uiStore.showNotification('This invite link has reached its maximum uses.', 'warning')
    } else if (reason === 'request_denied') {
      uiStore.showNotification('Your join request was denied by an admin.', 'warning')
    } else {
      _pendingServerJoin?.reject(new Error(msg.error as string ?? 'Join request denied'))
      uiStore.showNotification('Join request was denied.', 'warning')
    }
    _pendingServerJoin = null
  }

  /** Guard: peers currently in the middle of a connectToPeer() call. */
  const _connectingPeers = new Set<string>()

  /** Auto-connect when mDNS discovers a peer on the same network. */
  async function handleLanPeerDiscovered(
    userId: string,
    addr: string,
    port: number,
    localUserId: string,
  ) {
    if (connectedPeers.value.includes(userId)) return
    if (_connectingPeers.has(userId)) return
    logger.info('network', 'mDNS peer discovered:', userId, `${addr}:${port}`)

    try {
      await invoke('lan_connect_peer', { userId, endpoints: [{ addr, port }] })
      // Perfect negotiation: lower userId is "impolite" and initiates.
      // Higher userId is "polite" and waits for an offer.
      if (localUserId < userId) {
        _connectingPeers.add(userId)
        try {
          await connectToPeer(userId)
        } finally {
          _connectingPeers.delete(userId)
        }
      }
    } catch (e) {
      logger.warn('network', 'LAN auto-connect failed:', e)
    }
  }

  /**
   * Trigger a fresh sync round with a peer that is already connected.
   * Useful after importing a server manifest so that messages received
   * (and dropped due to missing FK) during the initial connection can be
   * recovered by re-initiating negentropy against the now-populated DB.
   */
  function resyncPeer(peerId: string) {
    if (!connectedPeers.value.includes(peerId)) return
    startSync(peerId).catch(e => logger.warn('network', 'resync error:', e))
  }

  function getRendezvousToken() { return _rendezvousToken }
  function getTurnCredentials() { return _turnCredentials }

  return {
    signalingState,
    serverUrl,
    reconnectAttempt,
    natType,
    ownPublicAddr,
    relayCapablePeers,
    connectedPeers,
    peerConnectionTypes,
    isRelayed,
    typingUsers,
    init,
    disconnect,
    waitForConnected,
    waitForPeer,
    connectRendezvousForJoin,
    connectViaDirect,
    requestServerManifest,
    sendSignal,
    sendToPeer,
    broadcast,
    broadcastToServer,
    connectToPeer,
    sendTypingStart,
    sendTypingStop,
    getTypingUsers,
    broadcastPresence,
    broadcastProfile,
    requestProfile,
    broadcastServerAvatar,
    broadcastAttachmentWant,
    resyncPeer,
    getRendezvousToken,
    getTurnCredentials,
  }
})
