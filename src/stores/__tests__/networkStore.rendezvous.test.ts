/**
 * Tests for the rendezvous server client in networkStore:
 *  - session token from /auth/verify is passed for the /ws upgrade header (not the URL)
 *    and sent as Bearer on /turn/credentials; the challenge is echoed back to verify
 *  - the token is refreshed over the open socket before it expires
 *  - an expired token (401) triggers one re-authentication
 *  - reconnect after "disconnected"/"error" re-authenticates with a fresh token
 *  - disconnect() stops reconnecting
 *  - peer_unavailable replies are logged and not dispatched
 *  - a join through an invite naming a different server opens an extra
 *    connection to it, without touching the primary connection or its token
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

// ── Mocks ──────────────────────────────────────────────────────────────────

const invokeImpl = vi.fn()
vi.mock('@tauri-apps/api/core',  () => ({ invoke: (...args: unknown[]) => invokeImpl(...args) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }))

vi.mock('@/services/signalingService', () => ({
  signalingService: {
    init:       vi.fn().mockResolvedValue(undefined),
    connect:    vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    connectExtra:    vi.fn().mockResolvedValue(undefined),
    disconnectExtra: vi.fn().mockResolvedValue(undefined),
    send:       vi.fn().mockResolvedValue(undefined),
  },
}))

vi.mock('@/services/webrtcService', () => ({
  WebRTCService: { isAvailable: vi.fn().mockReturnValue(true) },
  webrtcService: {
    init:           vi.fn(),
    destroyAll:     vi.fn(),
    destroyPeer:    vi.fn(),
    setIceServers:  vi.fn().mockResolvedValue(undefined),
    sendToPeer:     vi.fn().mockReturnValue(true),
    handleOffer:    vi.fn().mockResolvedValue(undefined),
  },
}))

vi.mock('@/services/syncService', () => ({
  startSync:         vi.fn().mockResolvedValue(undefined),
  handleSyncMessage: vi.fn(),
  setSendFn:         vi.fn(),
}))

vi.mock('@/services/attachmentService', () => ({ setRequestChunksFn: vi.fn() }))

vi.mock('@/services/cryptoService', () => ({
  cryptoService: {
    sign:                vi.fn().mockReturnValue('sig'),
    signJson:            vi.fn((p: unknown) => p),
    verifyJsonSignature: vi.fn().mockReturnValue('pk'),
  },
}))

vi.mock('@/stores/identityStore', () => ({
  useIdentityStore: () => ({
    userId: 'user-alice', displayName: 'Alice', publicSignKey: 'pk-sign', publicDHKey: 'pk-dh',
  }),
}))

vi.mock('@/utils/natDetection', () => ({
  detectNATType: vi.fn().mockResolvedValue('open'),
  querySTUN:     vi.fn().mockResolvedValue(null),
}))

// ── fetch stub ─────────────────────────────────────────────────────────────

let verifyCount = 0
let turnStatuses: number[] = []
let tokenTtlSecs = 86400
const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
  const json = (status: number, body: unknown) =>
    ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response
  if (url.endsWith('/auth/challenge')) return json(200, { challenge: 'nonce' })
  if (url.endsWith('/auth/verify')) {
    return json(200, { token: `tok-${++verifyCount}`, expires_at: Math.floor(Date.now() / 1000) + tokenTtlSecs })
  }
  if (url.endsWith('/turn/credentials')) {
    const status = turnStatuses.shift() ?? 200
    return json(status, { urls: ['turn:t.example:3478'], username: 'u', credential: 'c', ttl: 3600 })
  }
  return json(404, {})
})

function callsTo(path: string) {
  return fetchMock.mock.calls.filter(([url]) => url.endsWith(path))
}

async function setupStore() {
  const { useSettingsStore } = await import('@/stores/settingsStore')
  useSettingsStore().settings.rendezvousServerUrl = 'https://rdv.example'
  const { useNetworkStore } = await import('@/stores/networkStore')
  const store = useNetworkStore()
  await store.init('user-alice')
  // init() auto-connects in the background; wait until TURN was fetched.
  await vi.waitFor(() => expect(callsTo('/turn/credentials').length).toBeGreaterThan(0))
  const { signalingService } = await import('@/services/signalingService')
  const [onMessage, onState, onExtraState] = vi.mocked(signalingService.init).mock.calls[0] as unknown as [
    (p: Record<string, unknown>) => void, (s: string) => void, (s: { url: string; state: string }) => void,
  ]
  return { store, onMessage, onState, onExtraState, signalingService }
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('networkStore rendezvous client', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.stubGlobal('fetch', fetchMock)
    invokeImpl.mockResolvedValue(undefined)
    verifyCount = 0
    turnStatuses = []
    tokenTtlSecs = 86400
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('connects /ws with the session token and sends it as Bearer for TURN', async () => {
    const { store, signalingService } = await setupStore()

    expect(store.getRendezvousToken()).toBe('tok-1')
    // Token travels separately (Authorization header in Rust), never in the URL.
    expect(signalingService.connect).toHaveBeenCalledWith('wss://rdv.example/ws', 'tok-1')

    const [turnCall] = callsTo('/turn/credentials')
    const headers = (turnCall[1] as RequestInit).headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer tok-1')
  })

  it('re-authenticates once when TURN credentials return 401', async () => {
    turnStatuses = [401, 200]
    await setupStore()
    await vi.waitFor(() => expect(callsTo('/turn/credentials')).toHaveLength(2))

    const turnCalls = callsTo('/turn/credentials')
    expect(turnCalls).toHaveLength(2)
    expect(((turnCalls[1][1] as RequestInit).headers as Record<string, string>).Authorization).toBe('Bearer tok-2')
    expect(callsTo('/auth/verify')).toHaveLength(2)
  })

  it('reconnects after "disconnected" with a fresh token', async () => {
    const { onState, signalingService } = await setupStore()
    vi.mocked(signalingService.connect).mockClear()

    onState('disconnected')

    // First backoff step is 1 s.
    await vi.waitFor(
      () => expect(signalingService.connect).toHaveBeenCalledWith('wss://rdv.example/ws', 'tok-2'),
      { timeout: 3000 },
    )
    expect(callsTo('/auth/verify')).toHaveLength(2)
  })

  it('also reconnects after "error" (e.g. rejected upgrade)', async () => {
    const { onState, signalingService } = await setupStore()
    vi.mocked(signalingService.connect).mockClear()

    onState('error')

    await vi.waitFor(() => expect(signalingService.connect).toHaveBeenCalledTimes(1), { timeout: 3000 })
  })

  it('retries through the backoff when the server is unreachable at launch', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'))
    const { useSettingsStore } = await import('@/stores/settingsStore')
    useSettingsStore().settings.rendezvousServerUrl = 'https://rdv.example'
    const { useNetworkStore } = await import('@/stores/networkStore')
    await useNetworkStore().init('user-alice')
    const { signalingService } = await import('@/services/signalingService')

    await vi.waitFor(
      () => expect(signalingService.connect).toHaveBeenCalledWith('wss://rdv.example/ws', 'tok-1'),
      { timeout: 3000 },
    )
  })

  it('does not reconnect after disconnect()', async () => {
    const { store, onState, signalingService } = await setupStore()
    vi.mocked(signalingService.connect).mockClear()

    await store.disconnect()
    onState('disconnected')
    await new Promise(r => setTimeout(r, 1500))

    expect(signalingService.connect).not.toHaveBeenCalled()
    expect(store.getRendezvousToken()).toBeNull()
  })

  it('echoes the signed challenge back to /auth/verify', async () => {
    await setupStore()
    const [verifyCall] = callsTo('/auth/verify')
    const body = JSON.parse((verifyCall[1] as RequestInit).body as string)
    expect(body.challenge).toBe('nonce')
    expect(body.signature).toBe('sig')
  })

  it('sends a fresh token over the open socket before the session expires', async () => {
    // 40 s lifetime: the refresh fires at max(30 s, 80%) = 32 s.
    tokenTtlSecs = 40
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { store, signalingService } = await setupStore()
      expect(signalingService.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'auth' }))

      await vi.advanceTimersByTimeAsync(33_000)

      await vi.waitFor(() =>
        expect(signalingService.send).toHaveBeenCalledWith({ type: 'auth', token: store.getRendezvousToken() }))
      expect(store.getRendezvousToken()).not.toBe('tok-1')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not refresh the session after disconnect()', async () => {
    tokenTtlSecs = 40
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { store, signalingService } = await setupStore()
      await store.disconnect()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(signalingService.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'auth' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('handles session control replies without dispatching them', async () => {
    const { onMessage } = await setupStore()
    const { webrtcService } = await import('@/services/webrtcService')
    for (const type of ['auth_ok', 'auth_failed', 'session_expired']) onMessage({ type })
    expect(webrtcService.handleOffer).not.toHaveBeenCalled()
  })

  it('logs peer_unavailable and does not dispatch it', async () => {
    const { logger } = await import('@/utils/logger')
    const infoSpy = vi.spyOn(logger, 'info')
    const { onMessage } = await setupStore()
    const { webrtcService } = await import('@/services/webrtcService')

    onMessage({ type: 'peer_unavailable', to: 'user-bob' })

    expect(infoSpy).toHaveBeenCalledWith('network', expect.stringContaining('peer unavailable'), 'user-bob')
    expect(webrtcService.handleOffer).not.toHaveBeenCalled()
  })

  // ── Join fallback (network-compatibility-plan step 1.1) ─────────────────

  describe('connectRendezvousForJoin', () => {
    it('is a no-op once signaling is already connected', async () => {
      const { store, onState, signalingService } = await setupStore()
      onState('connected')
      vi.mocked(signalingService.connect).mockClear()
      fetchMock.mockClear()

      await store.connectRendezvousForJoin('user-alice', 'https://other-rdv.example')

      expect(signalingService.connect).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('reuses the connection when the invite names the same server', async () => {
      const { store, onState, signalingService } = await setupStore()
      onState('connected')
      fetchMock.mockClear()

      await store.connectRendezvousForJoin('user-alice', 'https://RDV.example/', 'user-bob')

      expect(signalingService.connectExtra).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('opens an extra connection when the invite names a different server', async () => {
      const { store, onState, onExtraState, signalingService } = await setupStore()
      onState('connected')
      vi.mocked(signalingService.connect).mockClear()

      const join = store.connectRendezvousForJoin('user-alice', 'https://other-rdv.example', 'user-bob')
      await vi.waitFor(() => expect(signalingService.connectExtra).toHaveBeenCalled())
      onExtraState({ url: 'wss://other-rdv.example/ws', state: 'connected' })
      await join

      expect(callsTo('/auth/challenge').some(([url]) => url.startsWith('https://other-rdv.example'))).toBe(true)
      expect(signalingService.connectExtra).toHaveBeenCalledWith('wss://other-rdv.example/ws', 'tok-2', ['user-bob'])
      // The primary connection and its session token are untouched.
      expect(signalingService.connect).not.toHaveBeenCalled()
      expect(store.getRendezvousToken()).toBe('tok-1')
    })

    it('fails when the extra connection cannot be opened', async () => {
      const { store, onState, onExtraState, signalingService } = await setupStore()
      onState('connected')

      const join = store.connectRendezvousForJoin('user-alice', 'https://other-rdv.example', 'user-bob')
      await vi.waitFor(() => expect(signalingService.connectExtra).toHaveBeenCalled())
      onExtraState({ url: 'wss://other-rdv.example/ws', state: 'error' })

      await expect(join).rejects.toThrow("Could not reach the invite's rendezvous server")
      // An error on the extra connection never triggers the primary reconnect.
      expect(signalingService.connect).toHaveBeenCalledTimes(1)
    })

    it('times out when the extra connection never opens', async () => {
      const { store, onState } = await setupStore()
      onState('connected')

      await expect(store.connectRendezvousForJoin('user-alice', 'https://other-rdv.example', 'user-bob', 200))
        .rejects.toThrow('Signaling connection timed out')
    })

    it('fails when signing in to the invite\'s server fails', async () => {
      const { store, onState, signalingService } = await setupStore()
      onState('connected')
      fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'))

      await expect(store.connectRendezvousForJoin('user-alice', 'https://other-rdv.example', 'user-bob'))
        .rejects.toThrow('ECONNREFUSED')
      expect(signalingService.connectExtra).not.toHaveBeenCalled()
    })

    it('disconnect() closes extra connections', async () => {
      const { store, signalingService } = await setupStore()
      await store.disconnect()
      expect(signalingService.disconnectExtra).toHaveBeenCalled()
    })

    it('connects using the invite-supplied URL when nothing is configured locally', async () => {
      setActivePinia(createPinia())
      const { useSettingsStore } = await import('@/stores/settingsStore')
      useSettingsStore().settings.rendezvousServerUrl = '' // nothing configured
      const { useNetworkStore } = await import('@/stores/networkStore')
      const store = useNetworkStore()
      await store.init('user-alice')
      const { signalingService } = await import('@/services/signalingService')
      const [, onState] = vi.mocked(signalingService.init).mock.calls[0] as unknown as [
        unknown, (s: string) => void,
      ]

      const joinPromise = store.connectRendezvousForJoin('user-alice', 'https://invite-rdv.example')
      // The real Rust WS actor emits "connected" once the socket opens; simulate that
      // so waitForConnected() inside connectRendezvousForJoin resolves.
      await vi.waitFor(() => expect(signalingService.connect).toHaveBeenCalled())
      onState('connected')
      await joinPromise

      expect(callsTo('/auth/challenge').some(([url]) => url.startsWith('https://invite-rdv.example'))).toBe(true)
      expect(signalingService.connect).toHaveBeenCalledWith('wss://invite-rdv.example/ws', expect.any(String))
    })

    it('throws when neither the invite nor local settings provide a rendezvous URL', async () => {
      setActivePinia(createPinia())
      const { useSettingsStore } = await import('@/stores/settingsStore')
      useSettingsStore().settings.rendezvousServerUrl = ''
      const { useNetworkStore } = await import('@/stores/networkStore')
      const store = useNetworkStore()
      await store.init('user-alice')

      await expect(store.connectRendezvousForJoin('user-alice', undefined))
        .rejects.toThrow('No rendezvous server is available for this invite.')
    })
  })

  describe('waitForPeer', () => {
    it('rejects early with a distinct message when the peer is reported unavailable', async () => {
      const { store, onMessage } = await setupStore()

      const wait = store.waitForPeer('user-bob', 5000)
      onMessage({ type: 'peer_unavailable', to: 'user-bob' })

      await expect(wait).rejects.toThrow('peer_unavailable:user-bob')
    })

    it('ignores a stale peer_unavailable report from before the wait started', async () => {
      const { store, onMessage } = await setupStore()

      onMessage({ type: 'peer_unavailable', to: 'user-bob' })
      vi.useFakeTimers()
      try {
        // Ensure the wait's start timestamp is unambiguously after the stale report.
        await vi.advanceTimersByTimeAsync(10)
        const wait = store.waitForPeer('user-bob', 300)
        wait.catch(() => {}) // avoid unhandled rejection while advancing timers below

        await vi.advanceTimersByTimeAsync(400)

        await expect(wait).rejects.toThrow('Peer connection timed out')
      } finally {
        vi.useRealTimers()
      }
    })
  })
})
