import { normalizeSessionUpdate, type AcpSessionEvent, type AcpSessionEventListener } from '../domain/session/session-events'
import type { ClientConfiguration } from './client-configuration'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

export class ClientSessionEvents {
  private readonly eventListeners = new Map<string, Set<AcpSessionEventListener>>()

  constructor(
    private readonly config: Pick<ClientConfiguration, 'callbacks' | 'log'> &
      Partial<Pick<ClientConfiguration, 'plugin'>>,
  ) {}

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
    const dialect = this.config.plugin?.dialect
    let effectiveParams = params

    const rawUpdate = asRecord(params.update)
    if (
      dialect?.normalizeToolCallUpdate &&
      rawUpdate &&
      (rawUpdate.sessionUpdate === 'tool_call' || rawUpdate.sessionUpdate === 'tool_call_update')
    ) {
      try {
        const normalizedUpdate = dialect.normalizeToolCallUpdate(rawUpdate)
        if (normalizedUpdate && normalizedUpdate !== rawUpdate) {
          effectiveParams = { ...params, update: normalizedUpdate }
        }
      } catch (error) {
        this.config.log('warn', 'Runtime dialect normalizeToolCallUpdate failed', error)
      }
    }

    let suppressDefault = false
    let dialectEvents: AcpSessionEvent[] | undefined
    const sessionId = typeof effectiveParams.sessionId === 'string' ? effectiveParams.sessionId : undefined
    if (dialect?.transformSessionUpdate && sessionId) {
      try {
        const transformed = dialect.transformSessionUpdate({
          sessionId,
          raw: effectiveParams,
          ...(options?.isReplay ? { isReplay: true } : {}),
          now: Date.now(),
        })
        if (transformed) {
          suppressDefault = transformed.suppressDefault === true
          dialectEvents = transformed.events
        }
      } catch (error) {
        this.config.log('warn', 'Runtime dialect transformSessionUpdate failed', error)
      }
    }

    if (!suppressDefault) {
      const event = normalizeSessionUpdate(effectiveParams, options)
      if (event) this.emit(event)
    }
    if (dialectEvents) {
      for (const dialectEvent of dialectEvents) {
        this.emit(dialectEvent)
      }
    }
    this.config.callbacks.onSessionUpdate?.(effectiveParams)
  }

  delete(sessionId: string): void {
    this.eventListeners.delete(sessionId)
  }

  clear(): void {
    this.eventListeners.clear()
  }
}
