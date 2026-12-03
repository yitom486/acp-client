import type { AcpPermissionOutcome } from '../domain/contracts'
import type {
  AcpNormalizedPermissionRequest,
  AcpPermissionRequestKind,
  AcpPermissionSecurityWarning,
} from '../domain/session/permission'

export type PermissionCallback = (payload: {
  sessionId?: string
  toolCall?: { id?: string; title?: string; kind?: string }
  params: Record<string, unknown>
  signal: AbortSignal
  /** Semantic classification provided by a runtime dialect (defaults to `'permission'`). */
  kind?: AcpPermissionRequestKind
  /** When true, hosts with auto-approval policies must still prompt the user. */
  nonAutoApprovable?: boolean
  /** Risk warning extracted from provider metadata (e.g. `agy.security.warning`). */
  securityWarning?: AcpPermissionSecurityWarning
}) => Promise<AcpPermissionOutcome>

/**
 * Coordinates in-flight agent permission prompts: combines agent-side abort
 * signals with client-side session cancellation / disconnect cancellation.
 */
export class PermissionCoordinator {
  private readonly pending = new Map<AbortController, string | undefined>()

  cancel(reason: string, sessionId?: string): void {
    for (const [controller, ownerSessionId] of this.pending.entries()) {
      if (sessionId === undefined || ownerSessionId === sessionId) {
        controller.abort(reason)
      }
    }
  }

  async handleRequest(
    callback: PermissionCallback | undefined,
    payload: {
      sessionId?: string
      params: Record<string, unknown>
      signal: AbortSignal
      normalized?: AcpNormalizedPermissionRequest
    },
  ): Promise<AcpPermissionOutcome> {
    const cancelled: AcpPermissionOutcome = { outcome: 'cancelled' }
    if (!callback || payload.signal.aborted) return cancelled

    const controller = new AbortController()
    const signal = AbortSignal.any([payload.signal, controller.signal])
    this.pending.set(controller, payload.sessionId)

    let resolveCancellation!: (outcome: AcpPermissionOutcome) => void
    const cancellation = new Promise<AcpPermissionOutcome>((resolve) => {
      resolveCancellation = resolve
    })
    const onAbort = () => resolveCancellation(cancelled)
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      const normalized = payload.normalized
      const effectiveParams = normalized?.params ?? payload.params
      const toolCall = (effectiveParams as { toolCall?: { id?: string; title?: string; kind?: string } })?.toolCall
      const outcome = await Promise.race([
        cancellation,
        callback({
          sessionId: payload.sessionId,
          toolCall,
          params: effectiveParams,
          signal,
          ...(normalized ? { kind: normalized.kind } : {}),
          ...(normalized?.nonAutoApprovable ? { nonAutoApprovable: true } : {}),
          ...(normalized?.securityWarning ? { securityWarning: normalized.securityWarning } : {}),
        }),
      ])
      return signal.aborted ? cancelled : outcome
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.pending.delete(controller)
    }
  }
}
