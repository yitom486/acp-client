import type { AcpPermissionMode, AcpNormalizedPermissionRequest } from '../domain/session/permission'
import { singleUseAllowId } from '../domain/session/permission'

export function eligibleForApproval(params: Record<string, unknown>, normalized?: AcpNormalizedPermissionRequest): boolean {
  return (!normalized || (normalized.kind === 'permission' && !normalized.nonAutoApprovable && !normalized.securityWarning))
    && (params.kind === undefined || params.kind === 'permission')
    && (params.nonAutoApprovable === undefined || params.nonAutoApprovable === false) && params.securityWarning == null
}

// Compare the entire structured request except for the per-invocation ID.
// Missing structured identity, large inputs and non-JSON data require human review.
function requestKey(params: Record<string, unknown>): string | undefined {
  const call = params.toolCall as Record<string, unknown> | undefined
  if (typeof call?.name !== 'string' || !call.name.trim() || call.rawInput == null) return
  const { toolCallId: _, ...tool } = call
  try {
    const key = JSON.stringify({ ...params, toolCall: tool })
    return key.length <= 4096 ? key : undefined
  } catch {
    return
  }
}

export class SessionApprovals {
  private readonly remembered = new Set<string>()
  constructor(readonly mode: AcpPermissionMode = 'manual') {}

  evaluate(params: Record<string, unknown>) {
    if (this.mode === 'manual' || !params.toolCall || typeof params.toolCall !== 'object' || Array.isArray(params.toolCall)) return
    const tool = params.toolCall as Record<string, unknown>
    if (![tool.toolCallId, tool.id, tool.name].some(value => typeof value === 'string' && value.trim())) return
    const optionId = singleUseAllowId(params)
    if (!optionId) return
    if (this.mode === 'auto') return { optionId, granted: true }
    const key = requestKey(params)
    if (!key) return
    return {
      optionId,
      granted: this.remembered.has(key),
      remember: () => {
        if (this.remembered.size < 128) this.remembered.add(key)
      },
    }
  }
}
