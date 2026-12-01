import { normalizeSessionUpdate, type AcpSessionEvent, type AcpSessionEventListener } from '../domain/session/session-events'
import type { ClientConfiguration } from './client-configuration'

export class ClientSessionEvents {
  private readonly eventListeners = new Map<string, Set<AcpSessionEventListener>>()

  constructor(private readonly config: Pick<ClientConfiguration, 'callbacks' | 'log'>) {}

  subscribeSession(sessionId: string, listener: AcpSessionEventListener): () => void {
    const listeners = this.eventListeners.get(sessionId) ?? new Set<AcpSessionEventListener>()
    const subscription: AcpSessionEventListener = event => listener(event)
    listeners.add(subscription)
    this.eventListeners.set(sessionId, listeners)
    return () => {
      listeners.delete(subscription)
      if (listeners.size === 0 && this.eventListeners.get(sessionId) === listeners) this.eventListeners.delete(sessionId)
    }
  }

  emit(event: AcpSessionEvent): void {
    const listeners = [this.config.callbacks.onSessionEvent, ...(this.eventListeners.get(event.sessionId) ?? [])]
    for (const listener of listeners) {
      try {
        listener?.(event)
      } catch (error) {
        this.config.log('warn', 'Session event listener failed', error)
      }
    }
  }

  onUpdate(params: Record<string, unknown>, options?: { isReplay?: boolean }): void {
    const event = normalizeSessionUpdate(params, options)
    if (event) this.emit(event)
    this.config.callbacks.onSessionUpdate?.(params)
  }

  delete(sessionId: string): void {
    this.eventListeners.delete(sessionId)
  }

  clear(): void {
    this.eventListeners.clear()
  }
}
