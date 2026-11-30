import { randomUUID } from 'node:crypto'
import type { ElicitationCallback } from '../../../application/elicitation-coordinator'
import type { AcpElicitationResponse } from '../../../domain/contracts'
import { isAcpElicitationResponse } from '../../../domain/session/elicitation'
import { sendError, sendNotification, sendResponse } from './rpc-output'

type ElicitationCancellation = 'agent_cancelled' | 'session_cancelled' | 'connection_closed' | 'timeout'

export class SidecarElicitations {
  private readonly pending = new Map<
    string,
    {
      finish: (response: AcpElicitationResponse, reason?: ElicitationCancellation) => void
    }
  >()

  request(
    { sessionId, requestId: agentRequestId, mode, message, params, signal }: Parameters<ElicitationCallback>[0],
    timeoutMs: number,
  ): Promise<AcpElicitationResponse> {
    if (signal.aborted) return Promise.resolve({ action: 'cancel' })
    const requestId = `elicit_${randomUUID()}`
    return new Promise<AcpElicitationResponse>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (response: AcpElicitationResponse, reason?: ElicitationCancellation) => {
        if (!this.pending.delete(requestId)) return
        if (timer !== undefined) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (reason) sendNotification('elicitation/cancelled', { requestId, sessionId, reason })
        resolve(response)
      }
      const onAbort = () =>
        finish(
          { action: 'cancel' },
          signal.reason === 'session_cancelled' || signal.reason === 'connection_closed'
            ? signal.reason
            : 'agent_cancelled',
        )
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish({ action: 'cancel' }, 'timeout'), timeoutMs)
        timer.unref()
      }
      this.pending.set(requestId, { finish })
      signal.addEventListener('abort', onAbort, { once: true })
      sendNotification('elicitation/request', {
        requestId,
        sessionId,
        agentRequestId,
        mode,
        message,
        params,
      })
    })
  }

  cancelAll(): void {
    for (const pending of this.pending.values()) {
      pending.finish({ action: 'cancel' }, 'connection_closed')
    }
  }

  respond(id: string | number, requestId: string, response: unknown): void {
    const pending = this.pending.get(requestId)
    if (!pending) {
      sendError(id, -32007, `Elicitation request ${requestId} not found`)
      return
    }
    const selection = response ?? { action: 'cancel' }
    if (!isAcpElicitationResponse(selection)) {
      sendError(id, -32602, 'Elicitation response must use action accept, decline, or cancel with valid content')
      return
    }
    pending.finish(selection)
    sendResponse(id, { success: true })
  }
}
