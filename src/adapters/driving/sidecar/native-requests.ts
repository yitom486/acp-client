import { randomUUID } from 'node:crypto'
import type { AcpNativeRequest } from '../../../ports'
import { sendError, sendNotification, sendResponse } from './rpc-output'

export class SidecarNativeRequests {
  private readonly pending = new Map<string, (value: unknown, reason?: string) => void>()

  request({ signal, requestId: providerRequestId, ...request }: AcpNativeRequest, timeoutMs: number): Promise<unknown> {
    if (signal.aborted) return Promise.resolve(undefined)
    const requestId = randomUUID()
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const settle = (result: unknown, reason?: string) => {
        if (!this.pending.delete(requestId)) return
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (reason) sendNotification('agent/native_request_cancelled', { requestId, reason })
        resolve(result)
      }
      const onAbort = () => settle(undefined, 'agent_cancelled')
      this.pending.set(requestId, settle)
      signal.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs > 0) {
        timer = setTimeout(() => settle(undefined, 'timeout'), timeoutMs)
        timer.unref()
      }
      sendNotification('agent/native_request', { ...request, requestId, providerRequestId })
    })
  }

  respond(id: string | number, requestId: string, result: unknown): void {
    const settle = this.pending.get(requestId)
    if (!settle) {
      sendError(id, -32007, 'Native agent request is no longer pending')
      return
    }
    settle(result)
    sendResponse(id, { success: true })
  }

  cancelAll(): void {
    for (const settle of this.pending.values()) settle(undefined, 'connection_closed')
  }
}
