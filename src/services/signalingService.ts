/**
 * signalingService — abstracts the signaling transport layer.
 *
 * Routes through the Rust WS actor (rendezvous server) or directly
 * via WebRTC data channels (peer-relay). The WebRTC layer and
 * networkStore don't need to know which transport is active.
 */

import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

export type SignalPayload = {
  type: string
  [key: string]: unknown
}

export type SignalMessageHandler = (payload: SignalPayload) => void
export type SignalStateHandler = (state: string) => void
/** State of an extra (join-time) rendezvous connection, keyed by its /ws URL. */
export type ExtraSignalState = { url: string; state: string }
export type ExtraSignalStateHandler = (state: ExtraSignalState) => void

class SignalingService {
  private messageHandler: SignalMessageHandler | null = null
  private stateHandler: SignalStateHandler | null = null
  private extraStateHandler: ExtraSignalStateHandler | null = null
  private unlistenMessage: UnlistenFn | null = null
  private unlistenState: UnlistenFn | null = null
  private unlistenExtraState: UnlistenFn | null = null

  /**
   * Register handlers for incoming signals and state changes.
   * Must be called before connect().
   */
  async init(
    onMessage: SignalMessageHandler,
    onState: SignalStateHandler,
    onExtraState?: ExtraSignalStateHandler,
  ): Promise<void> {
    this.messageHandler = onMessage
    this.stateHandler = onState
    this.extraStateHandler = onExtraState ?? null

    // Listen to Tauri events emitted by the Rust WS actor
    this.unlistenMessage = await listen<SignalPayload>('signal_message', (event) => {
      this.messageHandler?.(event.payload)
    })

    this.unlistenState = await listen<string>('signal_state', (event) => {
      this.stateHandler?.(event.payload)
    })

    this.unlistenExtraState = await listen<ExtraSignalState>('signal_extra_state', (event) => {
      this.extraStateHandler?.(event.payload)
    })
  }

  /**
   * Connect to a signaling server via WebSocket (Rust backend). `token`, if
   * given, is sent as `Authorization: Bearer` on the upgrade request, so it
   * never appears in the URL.
   */
  async connect(url: string, token?: string): Promise<void> {
    await invoke('signal_connect', { url, token: token ?? null })
  }

  /**
   * Open an extra rendezvous connection next to the primary one, for a join
   * through an invite that names a different server. Signals to `peers` go
   * through it; its state arrives through the `onExtraState` handler.
   */
  async connectExtra(url: string, token: string, peers: string[]): Promise<void> {
    await invoke('signal_connect_extra', { url, token, peers })
  }

  /**
   * Disconnect from the signaling server.
   */
  async disconnect(): Promise<void> {
    await invoke('signal_disconnect')
  }

  /** Close every extra rendezvous connection. */
  async disconnectExtra(): Promise<void> {
    await invoke('signal_disconnect_extra')
  }

  /**
   * Send a signaling payload through the active connection.
   */
  async send(payload: SignalPayload): Promise<void> {
    await invoke('signal_send', { payload })
  }

  /**
   * Clean up event listeners.
   */
  destroy(): void {
    this.unlistenMessage?.()
    this.unlistenState?.()
    this.unlistenExtraState?.()
    this.unlistenMessage = null
    this.unlistenState = null
    this.unlistenExtraState = null
    this.messageHandler = null
    this.stateHandler = null
    this.extraStateHandler = null
  }
}

export const signalingService = new SignalingService()
