import type { AcpSessionEvent } from '../../../../domain/session/session-events'
import type {
  RuntimeDialectCapability,
  RuntimeDialectNotificationContext,
  RuntimeDialectSessionUpdateResult,
  RuntimeErrorClassification,
  RuntimeErrorContext,
} from '../../../../ports'
import { childSessionUpdate } from './child-session-update'

const NON_RESET_QUOTA_FAILURES = [
  /\b(?:insufficient (?:balance|account funds)|credit limit exceeded|payment required|account invoice is overdue|billing_error)\b/i,
  /\bplease add or update your payment method to continue\b/i,
  /\byour current subscription plan does not yet include access to\b/i,
]

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * Normalize OpenCode command `rawOutput` / `rawOutput.metadata` (`output` & `exit`)
 * into shared `stdout` and `exitCode` fields while preserving raw keys.
 */
export function normalizeOpencodeToolCallUpdate(
  update: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const rawOutput = asRecord(update.rawOutput)
  if (!rawOutput) return undefined
  const metadata = asRecord(rawOutput.metadata)

  const output =
    typeof rawOutput.output === 'string'
      ? rawOutput.output
      : typeof metadata?.output === 'string'
        ? metadata.output
        : undefined
  const exitCode =
    typeof metadata?.exit === 'number' && Number.isSafeInteger(metadata.exit)
      ? metadata.exit
      : undefined

  const hasSharedOutput =
    rawOutput.stdout !== undefined ||
    rawOutput.stderr !== undefined ||
    rawOutput.output_for_prompt !== undefined
  const hasSharedExitCode = rawOutput.exitCode !== undefined || rawOutput.exit_code !== undefined

  const addStdout = output !== undefined && !hasSharedOutput
  const addExitCode = exitCode !== undefined && !hasSharedExitCode
  if (!addStdout && !addExitCode) return undefined

  return {
    ...update,
    rawOutput: {
      ...rawOutput,
      ...(addStdout ? { stdout: output } : {}),
      ...(addExitCode ? { exitCode } : {}),
    },
  }
}

/**
 * Extract structured `provider_notice` events from OpenCode `_meta` markers
 * (`opencode/retry` and `opencode/compaction`).
 */
export function transformOpencodeSessionUpdate(
  context: RuntimeDialectNotificationContext,
): RuntimeDialectSessionUpdateResult | undefined {
  const update = asRecord(context.raw.update)
  const meta = asRecord(update?._meta)
  if (!update || !meta) return undefined

  const base = context.isReplay
    ? { sessionId: context.sessionId, raw: context.raw, isReplay: true as const }
    : { sessionId: context.sessionId, raw: context.raw }

  const retry = asRecord(meta['opencode/retry'])
  if (retry) {
    const errRec = asRecord(retry.error)
    const msg = asNonEmptyString(errRec?.message) ?? 'OpenCode is retrying the provider request.'
    const attempt = typeof retry.attempt === 'number' ? retry.attempt : undefined
    const event: AcpSessionEvent = {
      ...base,
      type: 'provider_notice',
      kind: 'retry',
      message: attempt !== undefined ? `${msg} (attempt ${attempt})` : msg,
    }
    return { events: [event] }
  }

  const compaction = asRecord(meta['opencode/compaction'])
  if (compaction && typeof compaction.status === 'string') {
    if (compaction.status === 'failed') {
      const errRec = asRecord(compaction.error)
      const errMsg = asNonEmptyString(errRec?.message) ?? 'Context compaction failed.'
      const event: AcpSessionEvent = {
        ...base,
        type: 'provider_notice',
        kind: 'error',
        message: errMsg,
      }
      return { events: [event] }
    }
    if (compaction.status === 'started' || compaction.status === 'completed') {
      const event: AcpSessionEvent = {
        ...base,
        type: 'provider_notice',
        kind: 'info',
        message:
          compaction.status === 'started'
            ? 'Context compaction started.'
            : 'Context compaction completed.',
      }
      return { events: [event] }
    }
  }

  return undefined
}

export function classifyOpencodeError(
  error: unknown,
  _context: RuntimeErrorContext,
): RuntimeErrorClassification | undefined {
  const data = error && typeof error === 'object' ? asRecord((error as { data?: unknown }).data) : undefined
  const message = error instanceof Error ? error.message : String(error ?? '')
  const errorName = asNonEmptyString(data?.errorName)
  const status = typeof data?.status === 'number' ? data.status : undefined

  if (
    (errorName === 'provider.quota' || errorName === 'provider.rate-limit') &&
    status !== 402 &&
    !NON_RESET_QUOTA_FAILURES.some((pattern) => pattern.test(message))
  ) {
    return { kind: 'rate_limited', retryable: true }
  }

  if (errorName === 'provider.transport' || errorName === 'provider.timeout') {
    return { kind: 'transient', retryable: true }
  }

  return undefined
}

export const opencodeDialect: RuntimeDialectCapability = {
  clientMetadata: { 'opencode/child-session-updates': true },
  extensionNotifications: {
    'opencode/session/child_update': childSessionUpdate,
    '_opencode/session/child_update': childSessionUpdate,
  },
  compactCommand: '/compact',
  normalizeToolCallUpdate: normalizeOpencodeToolCallUpdate,
  transformSessionUpdate: transformOpencodeSessionUpdate,
}
