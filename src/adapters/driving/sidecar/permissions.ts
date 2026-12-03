import { randomUUID } from 'node:crypto'
import type { PermissionCallback } from '../../../application/permission-coordinator'
import type { AcpPermissionOutcome } from '../../../domain/contracts'
import { isAcpPermissionOutcome } from '../../../domain/session/permission'
import { sendError, sendNotification, sendResponse } from './rpc-output'

type PermissionCancellation = 'agent_cancelled' | 'session_cancelled' | 'connection_closed' | 'timeout'

export class SidecarPermissions {
  private readonly pending = new Map<string, {
    params: Record<string, unknown>
    finish: (outcome: AcpPermissionOutcome, reason?: PermissionCancellation) => void
  }>()

  request(
    { sessionId, toolCall, params: permParams, signal, kind, nonAutoApprovable, securityWarning }: Parameters<PermissionCallback>[0],
    timeoutMs: number,
  ): Promise<AcpPermissionOutcome> {
    if (signal.aborted) return Promise.resolve({ outcome: 'cancelled' })
    const requestId = `req_${randomUUID()}`
    return new Promise<AcpPermissionOutcome>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (outcome: AcpPermissionOutcome, reason?: PermissionCancellation) => {
        if (!this.pending.delete(requestId)) return
        if (timer !== undefined) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (reason) sendNotification('permission/cancelled', { requestId, sessionId, reason })
        resolve(outcome)
      }
      const onAbort = () => finish({ outcome: 'cancelled' },
        signal.reason === 'session_cancelled' || signal.reason === 'connection_closed' ? signal.reason : 'agent_cancelled')
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish({ outcome: 'cancelled' }, 'timeout'), timeoutMs)
        timer.unref()
      }
      this.pending.set(requestId, { params: permParams, finish })
      signal.addEventListener('abort', onAbort, { once: true })
      sendNotification('permission/request', {
        requestId,
        sessionId,
        toolCall,
        params: permParams,
        options: permParams.options,
        ...(kind ? { kind } : {}),
        ...(nonAutoApprovable ? { nonAutoApprovable: true } : {}),
        ...(securityWarning ? { securityWarning } : {}),
      })
    })
  }

  cancelAll(): void {
    for (const pending of this.pending.values()) {
      pending.finish({ outcome: 'cancelled' }, 'connection_closed')
    }
  }

  respond(id: string | number, requestId: string, outcome: unknown): void {
    const pending = this.pending.get(requestId)
    if (!pending) {
      sendError(id, -32007, `Permission request ${requestId} not found`)
      return
    }
    const selection = outcome ?? { outcome: 'cancelled' }
    if (!isAcpPermissionOutcome(selection, pending.params)) {
      sendError(id, -32602, 'Choose an option offered for this permission request or cancel it')
      return
    }
    pending.finish(selection)
    sendResponse(id, { success: true })
  }
}
