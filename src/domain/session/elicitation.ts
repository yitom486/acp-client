import type { AcpElicitationResponse, AcpElicitationValue } from '../contracts'

function isElicitationValue(value: unknown): value is AcpElicitationValue {
  if (typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every((item) => typeof item === 'string')
  return false
}

/**
 * Validates that a host-provided elicitation response matches ACP v1
 * `CreateElicitationResponse` semantics (`accept` | `decline` | `cancel`).
 */
export function isAcpElicitationResponse(value: unknown): value is AcpElicitationResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.action === 'decline' || record.action === 'cancel') {
    return true
  }
  if (record.action === 'accept') {
    if (record.content === undefined || record.content === null) return true
    if (typeof record.content !== 'object' || Array.isArray(record.content)) return false
    return Object.values(record.content as Record<string, unknown>).every(isElicitationValue)
  }
  return false
}
