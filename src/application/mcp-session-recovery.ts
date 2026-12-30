import { requestSessionWithResources } from './session-open'
import { McpDiscoveryTimeoutError, type AcpMcpHealthMonitor } from '../domain/transport/connection-health'
import type { RuntimeErrorClassifier } from '../ports'

export class AcpMcpRecoveryCancelledError extends Error {}
class RecoveryInvariantError extends Error {}

export interface AcpMcpRecoveryEvent {
  type: 'started' | 'failed' | 'discovered' | 'cancelled'
  sessionId: string
  method?: string
}

export interface AcpMcpProcessRestartInput {
  sessionId: string
  cwd: string
  mcpServers: unknown[]
  sessionMeta?: Record<string, unknown>
  monitor: AcpMcpHealthMonitor
  signal: AbortSignal
}

export interface AcpMcpRecoveryOptions {
  request: AcpMcpRecoveryRequest
  getCapabilities: () => { resume: boolean; load: boolean }
  isConnected: () => boolean
  isBusy?: (sessionId: string) => boolean
  onSuppressUpdates?: (suppress: boolean, sessionId?: string) => void
  onEvent?: (event: AcpMcpRecoveryEvent) => void
  classifyError?: RuntimeErrorClassifier
  onRestartProcess?: (input: AcpMcpProcessRestartInput) => Promise<void>
  discoveryTimeoutMs?: number
  requestTimeoutMs?: number
}

export type AcpMcpRecoveryRequest = (method: string, params: unknown, signal?: AbortSignal) => Promise<unknown>

export interface AcpMcpSessionBinding {
  sessionId: string
  cwd: string
  mcpServers: unknown[]
  sessionMeta?: Record<string, unknown>
  monitor: AcpMcpHealthMonitor
}
interface Binding extends AcpMcpSessionBinding { disconnects: number }

/** One manager per ACP connection owner. Does not own MCP transports or send prompts. */
export class AcpMcpSessionRecovery {
  private readonly sessions = new Map<string, Binding>()
  private generation = 0
  private suppressingSessionId?: string
  private active?: { sessionId: string; controller: AbortController; promise: Promise<void> }

  constructor(private readonly options: AcpMcpRecoveryOptions) {}

  get isRecovering(): boolean { return Boolean(this.active) }

  register(input: AcpMcpSessionBinding): void {
    if (this.active) throw new Error('MCP recovery is in progress; wait before opening a session')
    if (!input.sessionId.trim() || !input.mcpServers.length) throw new Error('MCP recovery requires a session id and servers')
    this.sessions.set(input.sessionId, {
      ...input,
      mcpServers: structuredClone(input.mcpServers),
      sessionMeta: input.sessionMeta ? structuredClone(input.sessionMeta) : undefined,
      disconnects: input.monitor.disconnects,
    })
  }

  cancel(sessionId?: string): void {
    if (sessionId === undefined || this.active?.sessionId === sessionId) this.active?.controller.abort()
  }

  unregister(sessionId: string): void {
    this.cancel(sessionId)
    this.sessions.delete(sessionId)
  }

  reset(): void {
    ++this.generation
    this.cancel()
    this.active = undefined
    this.sessions.clear()
    if (this.suppressingSessionId !== undefined) {
      const sid = this.suppressingSessionId
      this.suppressingSessionId = undefined
      this.options.onSuppressUpdates?.(false, sid)
    }
  }

  ensureReady(sessionId: string): Promise<void> {
    if (this.active) {
      return this.active.sessionId === sessionId ? this.active.promise
        : Promise.reject(new Error('Another session is recovering MCP tools; retry shortly'))
    }
    const binding = this.sessions.get(sessionId)
    if (!binding || binding.monitor.disconnects <= binding.disconnects) return Promise.resolve()
    // Some runtimes reconnect and list tools themselves, e.g. after a history rewind.
    // A second resume can leave us waiting for a discovery that already happened.
    if (binding.monitor.hasDiscoveredClient && binding.monitor.needsRecovery?.(binding.disconnects) === false) {
      binding.disconnects = binding.monitor.disconnects
      return Promise.resolve()
    }
    const controller = new AbortController()
    const generation = this.generation
    // Publish the reservation before starting callbacks or RPC (including synchronous reentry).
    const promise = Promise.resolve().then(() => this.recover(binding, controller, generation))
    const active = { sessionId, controller, promise }
    this.active = active
    void promise.finally(() => { if (this.active === active) this.active = undefined }).catch(() => undefined)
    return promise
  }

  private emit(event: AcpMcpRecoveryEvent): void {
    try { this.options.onEvent?.(event) } catch { /* Diagnostics must not change recovery. */ }
  }

  private async recover(binding: Binding, controller: AbortController, generation: number): Promise<void> {
    const { sessionId, monitor } = binding
    const valid = () => {
      if (controller.signal.aborted || generation !== this.generation || !this.options.isConnected()) {
        throw new AcpMcpRecoveryCancelledError('MCP recovery cancelled or ACP connection changed')
      }
    }
    const confirmDiscovery = (after: number, method: string) => {
      valid()
      // The new transport can close between the discovery callback and this continuation.
      if (monitor.discoveries <= after) throw new Error('MCP tools were not rediscovered during recovery')
      if (!monitor.hasDiscoveredClient || monitor.needsRecovery?.(binding.disconnects)) {
        throw new Error('MCP transport closed again during recovery')
      }
      binding.disconnects = monitor.disconnects
      this.emit({ type: 'discovered', sessionId, method })
    }
    let suppressed = false
    try {
      valid()
      if (this.options.isBusy?.(sessionId)) throw new Error('Agent is processing a prompt; retry MCP recovery shortly')
      const caps = this.options.getCapabilities()
      const methods = [...(caps.resume ? ['session/resume'] : []), ...(caps.load ? ['session/load'] : [])]
      if (!methods.length) throw new Error('MCP disconnected and the agent cannot restore this session; reconnect the agent')
      this.emit({ type: 'started', sessionId })
      suppressed = true
      this.suppressingSessionId = sessionId
      this.options.onSuppressUpdates?.(true, sessionId)
      let sawDiscoveryTimeout = false
      for (const method of methods) {
        valid()
        const after = monitor.discoveries
        try {
          const opened = await requestSessionWithResources(
            (rpc, params) => this.boundedRequest(rpc, params, controller.signal),
            method,
            { sessionId, cwd: binding.cwd, mcpServers: structuredClone(binding.mcpServers) },
            binding.sessionMeta ? structuredClone(binding.sessionMeta) : undefined,
            this.options.classifyError,
          )
          valid()
          if (typeof opened.result.sessionId === 'string' && opened.result.sessionId !== sessionId) {
            throw new RecoveryInvariantError('Agent restored a different session; reconnect the original session')
          }
          if (binding.sessionMeta?.toolsMode === 'ptc' && !opened.nativeSessionAccepted) {
            throw new RecoveryInvariantError('Agent rejected Code mode during recovery; reconnect the agent')
          }
          const timeoutMs = this.options.discoveryTimeoutMs ?? 10_000
          await this.bounded(
            (signal) => monitor.waitForDiscovery(after, signal, timeoutMs),
            controller.signal,
            timeoutMs,
            () => new McpDiscoveryTimeoutError('Timed out waiting for the agent to rediscover MCP tools'),
          )
          confirmDiscovery(after, method)
          return
        } catch (error) {
          valid()
          if (error instanceof McpDiscoveryTimeoutError) sawDiscoveryTimeout = true
          this.emit({ type: 'failed', sessionId, method })
          if (error instanceof RecoveryInvariantError) throw error
          if (method === methods.at(-1)) {
            if (sawDiscoveryTimeout && this.options.onRestartProcess) {
              const beforeRestart = monitor.discoveries
              await this.options.onRestartProcess({
                sessionId,
                cwd: binding.cwd,
                mcpServers: structuredClone(binding.mcpServers),
                sessionMeta: binding.sessionMeta ? structuredClone(binding.sessionMeta) : undefined,
                monitor,
                signal: controller.signal,
              })
              confirmDiscovery(beforeRestart, 'cold-restart')
              return
            }
            throw new Error(`MCP recovery failed; reconnect the agent: ${error instanceof Error ? error.message : 'unknown error'}`)
          }
        }
      }
    } catch (error) {
      if (error instanceof AcpMcpRecoveryCancelledError) this.emit({ type: 'cancelled', sessionId })
      throw error
    } finally {
      if (suppressed && generation === this.generation) {
        this.suppressingSessionId = undefined
        this.options.onSuppressUpdates?.(false, sessionId)
      }
    }
  }

  private boundedRequest(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    return this.bounded(
      (requestSignal) => this.options.request(method, params, requestSignal), signal,
      this.options.requestTimeoutMs ?? 120_000, () => new Error('ACP MCP recovery request timed out'),
    )
  }

  private bounded<T>(operation: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, timeoutMs: number, createTimeoutError: () => Error): Promise<T> {
    return new Promise((resolve, reject) => {
      const controller = new AbortController()
      let settled = false
      const finish = (callback: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        callback()
      }
      const abort = () => finish(() => {
        controller.abort()
        reject(new AcpMcpRecoveryCancelledError('MCP recovery cancelled'))
      })
      const timer = setTimeout(() => finish(() => {
        controller.abort()
        reject(createTimeoutError())
      }), timeoutMs)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) { abort(); return }
      Promise.resolve().then(() => {
        if (controller.signal.aborted) throw new AcpMcpRecoveryCancelledError('MCP recovery cancelled')
        return operation(controller.signal)
      }).then(
        (result) => finish(() => resolve(result)),
        (error) => finish(() => reject(error)),
      )
    })
  }
}
