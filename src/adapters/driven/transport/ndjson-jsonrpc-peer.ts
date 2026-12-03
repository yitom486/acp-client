import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { NdjsonGuardTransform, type NdjsonGuardOptions } from './ndjson-guard-transform'

export class JsonRpcResponseError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'JsonRpcResponseError'
    this.code = code
    this.data = data
  }
}

export const DEFAULT_MAX_QUEUED_WRITE_BYTES = 16 * 1024 * 1024
export const DEFAULT_MAX_INCOMING_RPC_REQUESTS = 64

export interface NdjsonJsonRpcPeerHandlers {
  onNotification?: (method: string, params: Record<string, unknown>) => void
  onRequest?: (
    method: string,
    params: Record<string, unknown>,
    context: { id: string | number; signal: AbortSignal },
  ) => Promise<unknown>
  onClose?: (error: Error) => void
  maxQueuedWriteBytes?: number
  maxIncomingRequests?: number
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
}

/**
 * Lightweight bidirectional NDJSON JSON-RPC peer over a child process's stdio.
 * Reuses `NdjsonGuardTransform` for noise diversion & oversized line protection,
 * and preserves child stdio fds on `dispose()` for warm process reuse.
 */
export class NdjsonJsonRpcPeer {
  private readonly guard: NdjsonGuardTransform
  private readonly pending = new Map<string, PendingCall>()
  private readonly incomingControllers = new Map<string, AbortController>()
  private nextRequestId = 1
  private closed = false
  private lineBuffer = ''

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly handlers: NdjsonJsonRpcPeerHandlers = {},
    guardOptions?: NdjsonGuardOptions,
  ) {
    this.guard = new NdjsonGuardTransform(guardOptions)
    this.guard.setEncoding('utf8')
    this.child.stdout.pipe(this.guard)

    this.guard.on('data', (chunk: string) => {
      this.lineBuffer += chunk
      while (true) {
        const nl = this.lineBuffer.indexOf('\n')
        if (nl === -1) break
        const line = this.lineBuffer.slice(0, nl)
        this.lineBuffer = this.lineBuffer.slice(nl + 1)
        if (line) this.handleLine(line)
      }
    })

    const onStreamClosed = (reason: string) => {
      this.settleClosed(new Error(reason))
    }

    this.guard.on('end', () => onStreamClosed('Agent stdout closed'))
    this.guard.on('error', (error) =>
      this.settleClosed(error instanceof Error ? error : new Error(String(error))),
    )
    this.child.once('exit', (code, signal) => {
      onStreamClosed(`Agent process exited (code: ${code}, signal: ${signal})`)
    })
  }

  private writeFrame(frame: Record<string, unknown>): void {
    if (this.closed) {
      throw new Error('JSON-RPC peer is closed')
    }
    const payload = `${JSON.stringify(frame)}\n`
    const maxBytes = this.handlers.maxQueuedWriteBytes ?? DEFAULT_MAX_QUEUED_WRITE_BYTES
    const queued = typeof this.child.stdin.writableLength === 'number' ? this.child.stdin.writableLength : 0
    if (maxBytes > 0 && queued + Buffer.byteLength(payload, 'utf8') > maxBytes) {
      throw new Error(`JSON-RPC stdin write queue exceeded ${maxBytes} bytes`)
    }
    this.child.stdin.write(payload)
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(line)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      message = parsed as Record<string, unknown>
    } catch {
      return
    }

    const hasId = typeof message.id === 'string' || typeof message.id === 'number'
    const hasMethod = typeof message.method === 'string'

    if (hasMethod && hasId) {
      void this.handleIncomingRequest(
        message.id as string | number,
        message.method as string,
        (message.params && typeof message.params === 'object' && !Array.isArray(message.params)
          ? (message.params as Record<string, unknown>)
          : {}),
      )
      return
    }

    if (hasMethod) {
      const params =
        message.params && typeof message.params === 'object' && !Array.isArray(message.params)
          ? (message.params as Record<string, unknown>)
          : {}
      try {
        this.handlers.onNotification?.(message.method as string, params)
      } catch {
        // Notification listeners must not crash peer dispatch.
      }
      return
    }

    if (hasId) {
      const key = String(message.id)
      const pending = this.pending.get(key)
      if (!pending) return
      this.pending.delete(key)
      if (pending.timer !== undefined) clearTimeout(pending.timer)
      pending.cleanupAbort?.()

      if (message.error && typeof message.error === 'object') {
        const errObj = message.error as { code?: unknown; message?: unknown; data?: unknown }
        const code = typeof errObj.code === 'number' ? errObj.code : -32000
        const msg = typeof errObj.message === 'string' ? errObj.message : 'JSON-RPC request failed'
        pending.reject(new JsonRpcResponseError(code, msg, errObj.data))
        return
      }
      pending.resolve(message.result)
    }
  }

  private async handleIncomingRequest(
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const maxIncoming = this.handlers.maxIncomingRequests ?? DEFAULT_MAX_INCOMING_RPC_REQUESTS
    if (maxIncoming > 0 && this.incomingControllers.size >= maxIncoming) {
      if (!this.closed) {
        this.writeFrame({
          id,
          error: { code: -32000, message: `Too many concurrent incoming requests (limit: ${maxIncoming})` },
        })
      }
      return
    }
    const key = String(id)
    const controller = new AbortController()
    this.incomingControllers.set(key, controller)
    try {
      if (!this.handlers.onRequest) {
        if (!this.closed) {
          this.writeFrame({ id, error: { code: -32601, message: `Method not found: ${method}` } })
        }
        return
      }
      const result = await this.handlers.onRequest(method, params, { id, signal: controller.signal })
      if (!this.closed && !controller.signal.aborted) {
        this.writeFrame({ id, result: result === undefined ? {} : result })
      }
    } catch (error) {
      if (!this.closed && !controller.signal.aborted) {
        const code = error instanceof JsonRpcResponseError ? error.code : -32000
        const message = error instanceof Error ? error.message : String(error)
        this.writeFrame({ id, error: { code, message } })
      }
    } finally {
      if (this.incomingControllers.get(key) === controller) this.incomingControllers.delete(key)
    }
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; cancellationSignal?: AbortSignal },
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`JSON-RPC peer closed before sending ${method}`))
    }
    if (options?.cancellationSignal?.aborted) {
      return Promise.reject(new Error(`Request cancelled: ${method}`))
    }

    const id = this.nextRequestId++
    const key = String(id)

    return new Promise<T>((resolve, reject) => {
      const entry: PendingCall = {
        resolve: resolve as (value: unknown) => void,
        reject,
      }

      const fail = (error: Error) => {
        if (!this.pending.delete(key)) return
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        entry.cleanupAbort?.()
        reject(error)
      }

      if (typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          fail(new Error(`JSON-RPC request timed out after ${options.timeoutMs}ms: ${method}`))
        }, Math.floor(options.timeoutMs))
        entry.timer.unref?.()
      }

      if (options?.cancellationSignal) {
        const onAbort = () => fail(new Error(`Request cancelled: ${method}`))
        options.cancellationSignal.addEventListener('abort', onAbort, { once: true })
        entry.cleanupAbort = () => options.cancellationSignal?.removeEventListener('abort', onAbort)
      }

      this.pending.set(key, entry)
      try {
        this.writeFrame({
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        })
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return
    this.writeFrame({
      method,
      ...(params !== undefined ? { params } : {}),
    })
  }

  cancelIncomingRequest(id: string | number): void {
    const key = String(id)
    const controller = this.incomingControllers.get(key)
    if (!controller) return
    this.incomingControllers.delete(key)
    controller.abort('agent_cancelled')
  }

  private settleClosed(error: Error): void {
    if (this.closed) return
    this.closed = true
    for (const controller of this.incomingControllers.values()) {
      controller.abort('connection_closed')
    }
    this.incomingControllers.clear()
    for (const [key, entry] of this.pending.entries()) {
      this.pending.delete(key)
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      entry.cleanupAbort?.()
      entry.reject(error)
    }
    try {
      this.handlers.onClose?.(error)
    } catch {
      // Ignore close listener failures.
    }
  }

  /** Detach from child stdio without destroying child fds (supports warm process reuse). */
  dispose(): void {
    this.settleClosed(new Error('JSON-RPC peer disposed'))
    try {
      this.child.stdout.unpipe(this.guard)
    } catch {
      // Ignore unpipe races.
    }
    try {
      this.guard.destroy()
    } catch {
      // Ignore destroy races.
    }
  }
}
