import { describe, it, expect, vi } from 'vitest'

type Handler = (event: { payload: unknown }) => void
const handlers = new Map<string, Handler>()

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: Handler) => {
    handlers.set(name, handler)
    return () => {}
  }),
}))

import { WebRTCService } from '../webrtcService'

describe('webrtcService', () => {
  it('reports a connection type change apart from a new connection', async () => {
    const onConnected = vi.fn()
    const onTypeChanged = vi.fn()
    new WebRTCService().init('me', vi.fn(), onConnected, vi.fn(), onTypeChanged)
    await vi.waitFor(() => expect(handlers.has('webrtc_connection_type')).toBe(true))

    handlers.get('webrtc_connection_type')!({ payload: { userId: 'peer-x', connectionType: 'relay' } })
    expect(onTypeChanged).toHaveBeenCalledWith('peer-x', 'relay')
    expect(onConnected).not.toHaveBeenCalled()
  })
})
