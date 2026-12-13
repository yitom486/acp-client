import type {
  AcpNormalizedPermissionRequest,
  AcpPermissionSecurityWarning,
} from '../../../../domain/session/permission'
import type { AcpSessionEvent } from '../../../../domain/session/session-events'
import type {
  RuntimeDialectCapability,
  RuntimeDialectNotificationContext,
  RuntimeDialectRequestContext,
  RuntimeDialectSessionUpdateResult,
  RuntimeErrorClassification,
  RuntimeErrorContext,
} from '../../../../ports'
import { antigravityModelVariantFamilies } from './model-families'
import { childSessionUpdate } from '../_shared/child-session-update'

const SECURITY_WARNING_MAX_CHARS = 512
const MAX_QUOTA_NOTICE_LENGTH = 2_048
const MAX_EXECUTOR_NOTICE_LENGTH = 16_384

const QUOTA_NOTICE_LEAD =
  /^\u26a0 (?:Individual quota reached|You have exhausted your (?:quota|capacity) on this model)\b/
const RETRY_NOTICE = /^\s*\u26a0 (Model produced invalid output\.)\s*$/
const TURN_FAILURE_NOTICE =
  /^(?:API key not valid\. Please pass a valid API key\.|Agent execution error: failed to create Gemini client: [^\n]*|Agent connection was lost and could not be re-established: Failed to rebuild agent: [\s\S]*)$/
const BLANK_LINE = /\r?\n[ \t]*\r?\n/
const GOOGLE_RPC_STATUS_ERROR =
  /^\u26a0 (?:CANCELLED|UNKNOWN|INVALID_ARGUMENT|DEADLINE_EXCEEDED|NOT_FOUND|ALREADY_EXISTS|PERMISSION_DENIED|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|ABORTED|OUT_OF_RANGE|UNIMPLEMENTED|INTERNAL|UNAVAILABLE|DATA_LOSS|UNAUTHENTICATED) \(code (?:[45]\d{2}|[1-9]|1[0-6])\)(?::(?: |$|\r?\n)|$)/
const EXECUTOR_OR_REQUEST_ERROR =
  /^\u26a0 (?:(?:agent executor error|failed to construct executor|request failed \(code [45]\d{2}\)|request failed with status [45]\d{2}):(?: |$|\r?\n)|request failed with empty body \(code [45]\d{2}\)$)/
const EXECUTOR_API_ERROR =
  /^(\u26a0 agent executor error: [^\n]*?Error (\d{3}), Message: ([^\n]*?)), Status: ([A-Z_]+)(?:, Details: ([^\n]*))?$/
const KEY_REASON = /\breason:API_KEY_[A-Z_]+/
const UNKNOWN_PLACEHOLDER_MODEL_KEY = /\bunknown model key MODEL_PLACEHOLDER_[A-Za-z0-9_]+\b/
const CORRUPTED_THOUGHT_SIGNATURE_CODE = /\b(?:INVALID_ARGUMENT|code 400|Error 400)\b/
const QUOTA_WORDS =
  /\b(?:Individual quota reached|You have exhausted your (?:quota|capacity) on this model|RESOURCE_EXHAUSTED|quota exceeded)\b/i

const RESET_LEAD = /\b(?:resets? (?:in|after)|retry in)\s+/i
const RESET_PART =
  /^(\d{1,9}(?:\.\d{1,12})?)\s*(milliseconds?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])(?:\s*,)?(?:\s*and)?\s*/i
const UNIT_MS: Record<string, number> = { ms: 1, d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 }
const MAX_RESET_PARTS = 6

const POISONED_MODEL_MESSAGE =
  'Antigravity lost its model configuration and reset this session. Send your message again to continue.'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function asSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

function clampText(value: string, maxChars: number): string {
  return value.length > maxChars ? value.slice(0, maxChars) : value
}

function unitMs(unit: string): number {
  const lower = unit.toLowerCase()
  if (lower === 'ms' || lower.startsWith('milli')) return UNIT_MS.ms
  if (lower.startsWith('mi') || lower === 'm') return UNIT_MS.m
  return UNIT_MS[lower[0] ?? 's'] ?? UNIT_MS.s
}

/** Parse relative wait durations such as `"Resets in 2h30m0s."` into milliseconds. */
export function parseAntigravityResetWaitMs(text: string): number | undefined {
  const lead = RESET_LEAD.exec(text)
  if (!lead) return undefined
  let rest = text.slice(lead.index + lead[0].length)
  let total = 0
  let parts = 0
  for (let part = RESET_PART.exec(rest); part && parts < MAX_RESET_PARTS; part = RESET_PART.exec(rest)) {
    total += Number(part[1]) * unitMs(part[2])
    parts += 1
    rest = rest.slice(part[0].length)
  }
  return parts > 0 && Number.isFinite(total) && total > 0 ? total : undefined
}

/** Extract `option._meta['agy.security.warning']` from permission request options. */
export function extractAntigravitySecurityWarning(
  params: Record<string, unknown>,
): AcpPermissionSecurityWarning | undefined {
  const options = params.options
  if (!Array.isArray(options)) return undefined
  for (const option of options) {
    const meta = asRecord(asRecord(option)?._meta)
    const warning = asRecord(meta?.['agy.security.warning'])
    if (!warning) continue
    const title = asNonEmptyString(warning.title)
    const message = asNonEmptyString(warning.message)
    if (!title && !message) continue
    return {
      ...(title ? { title: clampText(title, SECURITY_WARNING_MAX_CHARS) } : {}),
      ...(message ? { message: clampText(message, SECURITY_WARNING_MAX_CHARS) } : {}),
    }
  }
  return undefined
}

/** Classify `agy acp` permission requests (question prompts + security warning metadata). */
export function transformAntigravityPermissionRequest(
  context: RuntimeDialectRequestContext,
): AcpNormalizedPermissionRequest | undefined {
  const toolCall = asRecord(context.params.toolCall)
  const toolCallId = asNonEmptyString(toolCall?.toolCallId) ?? asNonEmptyString(toolCall?.id)
  const securityWarning = extractAntigravitySecurityWarning(context.params)

  if (toolCallId?.startsWith('interaction_')) {
    return {
      kind: 'question',
      nonAutoApprovable: true,
      ...(securityWarning ? { securityWarning } : {}),
    }
  }

  if (securityWarning) {
    return {
      kind: 'permission',
      securityWarning,
    }
  }

  return undefined
}

/** Normalize `agy acp` command tool input/output field aliases while preserving raw keys. */
export function normalizeAntigravityToolCallUpdate(
  update: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const rawInput = asRecord(update.rawInput)
  const rawOutput = asRecord(update.rawOutput)

  let nextInput: Record<string, unknown> | undefined
  if (rawInput) {
    const command =
      asNonEmptyString(rawInput.command) ??
      asNonEmptyString(rawInput.CommandLine) ??
      asNonEmptyString(rawInput.command_line) ??
      asNonEmptyString(rawInput.commandLine)
    const cwd =
      asNonEmptyString(rawInput.cwd) ??
      asNonEmptyString(rawInput.Cwd) ??
      asNonEmptyString(rawInput.WorkingDirectory) ??
      asNonEmptyString(rawInput.working_dir) ??
      asNonEmptyString(rawInput.workingDir)

    const needsCommand = command !== undefined && rawInput.command !== command
    const needsCwd = cwd !== undefined && rawInput.cwd !== cwd
    if (needsCommand || needsCwd) {
      nextInput = {
        ...rawInput,
        ...(command !== undefined ? { command } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
      }
    }
  }

  let nextOutput: Record<string, unknown> | undefined
  if (rawOutput) {
    const stdout =
      typeof rawOutput.stdout === 'string'
        ? rawOutput.stdout
        : typeof rawOutput.combinedOutput === 'string'
          ? rawOutput.combinedOutput
          : typeof rawOutput.combined_output === 'string'
            ? rawOutput.combined_output
            : undefined
    const exitCode = asSafeInt(rawOutput.exitCode) ?? asSafeInt(rawOutput.exit_code)

    const needsStdout = stdout !== undefined && rawOutput.stdout !== stdout
    const needsExitCode = exitCode !== undefined && rawOutput.exitCode !== exitCode
    if (needsStdout || needsExitCode) {
      nextOutput = {
        ...rawOutput,
        ...(stdout !== undefined ? { stdout } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      }
    }
  }

  if (!nextInput && !nextOutput) return undefined
  return {
    ...update,
    ...(nextInput ? { rawInput: nextInput } : {}),
    ...(nextOutput ? { rawOutput: nextOutput } : {}),
  }
}

function isQuotaNotice(text: string): boolean {
  if (text.length > MAX_QUOTA_NOTICE_LENGTH) return false
  const line = text.trim()
  return !line.includes('\n') && QUOTA_NOTICE_LEAD.test(line)
}

function isCorruptedThoughtSignature(text: string): boolean {
  return text.includes('Corrupted thought signature') && CORRUPTED_THOUGHT_SIGNATURE_CODE.test(text)
}

function isProviderFailureNotice(text: string): boolean {
  const notice = text.trim()
  if (!notice.startsWith('\u26a0 ') || BLANK_LINE.test(notice)) return false
  return GOOGLE_RPC_STATUS_ERROR.test(notice) || EXECUTOR_OR_REQUEST_ERROR.test(notice)
}

function parseExecutorError(notice: string): { message: string; detail: string } | undefined {
  if (UNKNOWN_PLACEHOLDER_MODEL_KEY.test(notice)) {
    return { message: POISONED_MODEL_MESSAGE, detail: notice }
  }
  if (notice.length > MAX_EXECUTOR_NOTICE_LENGTH) return undefined
  const match = EXECUTOR_API_ERROR.exec(notice)
  if (!match) return undefined
  const [, lead, code, rawMessage, status, details] = match
  const trimmedMessage = rawMessage.trim()
  const keyRejected = details !== undefined && KEY_REASON.test(details)
  const message = !trimmedMessage
    ? `Google returned error ${code} (${status}).`
    : keyRejected
      ? `Google rejected the API key: ${trimmedMessage}`
      : `Google returned an error: ${trimmedMessage}`
  const detail = [
    lead,
    `Status: ${status}`,
    ...(details === undefined ? [] : [`Details: ${details}`]),
  ].join('\n')
  return { message, detail }
}

/** Extract structured `provider_notice` events from `agy acp` warning text chunks. */
export function transformAntigravitySessionUpdate(
  context: RuntimeDialectNotificationContext,
): RuntimeDialectSessionUpdateResult | undefined {
  const update = asRecord(context.raw.update)
  if (!update || update.sessionUpdate !== 'agent_message_chunk') return undefined
  const content = asRecord(update.content)
  if (!content || content.type !== 'text' || typeof content.text !== 'string') return undefined

  const text = content.text
  const trimmed = text.trim()
  if (!trimmed) return undefined

  const base = context.isReplay
    ? { sessionId: context.sessionId, raw: context.raw, isReplay: true as const }
    : { sessionId: context.sessionId, raw: context.raw }

  const retryMatch = RETRY_NOTICE.exec(text)
  if (retryMatch) {
    const event: AcpSessionEvent = {
      ...base,
      type: 'provider_notice',
      kind: 'retry',
      message: retryMatch[1],
    }
    return { events: [event] }
  }

  if (isQuotaNotice(text)) {
    const waitMs = parseAntigravityResetWaitMs(trimmed)
    const event: AcpSessionEvent = {
      ...base,
      type: 'provider_notice',
      kind: 'quota',
      message: trimmed.replace(/^\u26a0\s*/, ''),
      ...(waitMs !== undefined ? { resetsAt: Math.round(context.now + waitMs) } : {}),
    }
    return { events: [event] }
  }

  if (
    isProviderFailureNotice(trimmed) ||
    TURN_FAILURE_NOTICE.test(trimmed) ||
    (trimmed.startsWith('\u26a0 ') && isCorruptedThoughtSignature(trimmed))
  ) {
    const parsed = parseExecutorError(trimmed)
    const event: AcpSessionEvent = {
      ...base,
      type: 'provider_notice',
      kind: 'error',
      message: parsed?.message ?? trimmed.replace(/^\u26a0\s*/, ''),
      ...(parsed?.detail ? { detail: parsed.detail } : {}),
    }
    return { events: [event] }
  }

  return undefined
}

/** Classify `agy acp` JSON-RPC / API errors into structured runtime error categories. */
export function classifyAntigravityError(
  error: unknown,
  _context: RuntimeErrorContext,
): RuntimeErrorClassification | undefined {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  const data = error && typeof error === 'object' ? (error as { data?: unknown }).data : undefined
  const rawMessage = error instanceof Error ? error.message : String(error ?? '')
  const combined =
    typeof data === 'string' && data.trim()
      ? `${rawMessage}\n${data}`
      : data && typeof data === 'object'
        ? `${rawMessage}\n${JSON.stringify(data)}`
        : rawMessage

  if (code === -32000 || /\bAPI key not valid\b/i.test(combined) || KEY_REASON.test(combined)) {
    return { kind: 'auth_required', code: 'UNAUTHORIZED', retryable: false, nextAction: 'authenticate' }
  }

  if (QUOTA_WORDS.test(combined)) {
    return { kind: 'rate_limited', retryable: false }
  }

  if (
    isCorruptedThoughtSignature(combined) ||
    combined.includes('Failed to rebuild agent:') ||
    UNKNOWN_PLACEHOLDER_MODEL_KEY.test(combined)
  ) {
    return { kind: 'transient', retryable: true }
  }

  return undefined
}

export const antigravityCliDialect: RuntimeDialectCapability = {
  compactCommand: '/compact',
  extensionNotifications: {
    'antigravity/session/child_update': childSessionUpdate,
  },
  transformPermissionRequest: transformAntigravityPermissionRequest,
  transformSessionUpdate: transformAntigravitySessionUpdate,
  normalizeToolCallUpdate: normalizeAntigravityToolCallUpdate,
  modelVariantFamilies: antigravityModelVariantFamilies,
}
