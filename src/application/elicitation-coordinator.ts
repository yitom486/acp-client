import type { AcpElicitationResponse } from '../domain/contracts'

export type ElicitationCallback = (payload: {
  sessionId?: string
  requestId?: string | number
  mode: string
  message: string
  params: Record<string, unknown>
  signal: AbortSignal
}) => Promise<AcpElicitationResponse>

/**
 * Coordinates in-flight agent elicitation requests (`elicitation/create`):
 * combines agent-side abort signals with client-side session cancellation and
 * connection teardown cancellation.
 */
export class ElicitationCoordinator {
  private readonly pending = new Map<AbortController, string | undefined>()

  cancel(reason: string, sessionId?: string): void {
    for (const [controller, ownerSessionId] of this.pending.entries()) {
      if (sessionId === undefined || ownerSessionId === sessionId) {
        controller.abort(reason)
      }
    }
  }

  async handleRequest(
    callback: ElicitationCallback | undefined,
    payload: {
      sessionId?: string
      requestId?: string | number
      mode: string
      message: string
      params: Record<string, unknown>
      signal: AbortSignal
    },
  ): Promise<AcpElicitationResponse> {
    const cancelled: AcpElicitationResponse = { action: 'cancel' }
    if (!callback || payload.signal.aborted) return cancelled

    const controller = new AbortController()
    const signal = AbortSignal.any([payload.signal, controller.signal])
    this.pending.set(controller, payload.sessionId)

    let resolveCancellation!: (response: AcpElicitationResponse) => void
    const cancellation = new Promise<AcpElicitationResponse>((resolve) => {
      resolveCancellation = resolve
    })
    const onAbort = () => resolveCancellation(cancelled)
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      const response = await Promise.race([
        cancellation,
        callback({
          sessionId: payload.sessionId,
          requestId: payload.requestId,
          mode: payload.mode,
          message: payload.message,
          params: payload.params,
          signal,
        }),
      ])
      return signal.aborted ? cancelled : response
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.pending.delete(controller)
    }
  }
}
