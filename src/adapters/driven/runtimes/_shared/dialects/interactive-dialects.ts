import type { AcpSessionEvent } from '../../../../../domain/session/session-events'
import type {
  RuntimeDialectCapability,
  RuntimeDialectNotificationContext,
  RuntimeDialectRequestContext,
  RuntimeDialectSessionUpdateResult,
  RuntimeErrorClassification,
  RuntimeErrorContext,
} from '../../../../../ports'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asNonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function getTextBlock(block: unknown): string | undefined {
  const rec = asRecord(block)
  if (rec?.type !== 'content') return undefined
  const inner = asRecord(rec.content)
  return inner?.type === 'text' && typeof inner.text === 'string' ? inner.text : undefined
}

// ---------------------------------------------------------------------------
// Kimi
// ---------------------------------------------------------------------------
const KIMI_SHELL_FAILURE = /^(?:([\s\S]*)\n)?Command failed with exit code: (-?\d+)\.$/u
const KIMI_SILENT_SUCCESS = 'Command executed successfully.'
const KIMI_APPROVAL_ACTION = /^Requesting approval to (.+)$/su

export const kimiDialect: RuntimeDialectCapability = {
  normalizeToolCallUpdate(update) {
    if (update.status === 'pending' || update.status === 'in_progress') {
      if (!Array.isArray(update.content)) return undefined
      const filtered = update.content.filter((b) => getTextBlock(b) === undefined)
      if (filtered.length === update.content.length) return undefined
      return { ...update, content: filtered }
    }
    if (typeof update.rawOutput !== 'string') return undefined
    let shell: { stdout: string; exitCode: number } | null = null
    if (update.status === 'completed' && update.rawOutput === KIMI_SILENT_SUCCESS) {
      shell = { stdout: '', exitCode: 0 }
    } else if (update.status === 'failed') {
      const match = KIMI_SHELL_FAILURE.exec(update.rawOutput)
      if (match) {
        const exitCode = Number(match[2])
        const stdout = match[1] ?? ''
        shell = {
          stdout: stdout === `Process exited with code ${exitCode}` ? '' : stdout,
          exitCode,
        }
      }
    }
    if (!shell) return undefined
    const original = update.rawOutput
    return {
      ...update,
      rawOutput: shell,
      ...(Array.isArray(update.content)
        ? { content: update.content.filter((b) => getTextBlock(b) !== original) }
        : {}),
    }
  },
  transformPermissionRequest(context: RuntimeDialectRequestContext) {
    const toolCall = asRecord(context.params.toolCall)
    const content = Array.isArray(toolCall?.content) ? toolCall.content : []
    for (const block of content) {
      const text = getTextBlock(block)
      const action = text ? KIMI_APPROVAL_ACTION.exec(text)?.[1]?.trim() : undefined
      if (action) {
        return {
          kind: 'permission',
          params: {
            ...context.params,
            toolCall: {
              ...toolCall,
              title: action.slice(0, 512),
            },
          },
        }
      }
    }
    return undefined
  },
}

// ---------------------------------------------------------------------------
// Qwen Code
// ---------------------------------------------------------------------------
export const qwenCodeDialect: RuntimeDialectCapability = {
  compactCommand: '/compress',
  normalizeToolCallUpdate(update) {
    const meta = asRecord(update._meta)
    if (meta?.phase === 'preparing' && update.rawInput !== undefined) {
      const { rawInput: _placeholder, ...rest } = update
      return rest
    }
    const rawOutput = asRecord(update.rawOutput)
    if (
      rawOutput?.type !== 'shell_result' ||
      typeof rawOutput.output !== 'string' ||
      (rawOutput.exitCode !== null &&
        (typeof rawOutput.exitCode !== 'number' || !Number.isSafeInteger(rawOutput.exitCode)))
    ) {
      return undefined
    }
    return {
      ...update,
      rawOutput: {
        stdout: rawOutput.output,
        ...(typeof rawOutput.error === 'string' && rawOutput.error.length > 0
          ? { stderr: rawOutput.error }
          : {}),
        ...(rawOutput.exitCode !== null ? { exitCode: rawOutput.exitCode } : {}),
      },
      ...(Array.isArray(update.content)
        ? { content: update.content.filter((b) => getTextBlock(b) === undefined) }
        : {}),
    }
  },
  transformPermissionRequest(context: RuntimeDialectRequestContext) {
    const toolCall = asRecord(context.params.toolCall)
    const meta = asRecord(toolCall?._meta)
    if (meta?.qwenInteractionKind === 'user_question' && Array.isArray(meta.qwenQuestions)) {
      return {
        kind: 'question',
        nonAutoApprovable: true,
      }
    }
    return undefined
  },
}

// ---------------------------------------------------------------------------
// Hermes
// ---------------------------------------------------------------------------
const HERMES_TOOL_TITLE = /^([a-z][a-z0-9_]*)(?::\s+([\s\S]+)|$)/u
const HERMES_COMMAND_PREVIEW = /^\$ ([\s\S]+)$/u
const HERMES_TERMINAL_RESULT =
  /^terminal result\n(?:- \*\*output:\*\* ([\s\S]*?)\n)?- \*\*exit_code:\*\* (-?\d+)(?:\n- \*\*(?:approval|error):\*\* [^\n]*)*$/u
const HERMES_EXIT_CODE_LINE = '\n- **exit_code:** '
const HERMES_NO_PROVIDER = /^(?:\u26A0\uFE0F )?Hermes is not connected to any AI provider yet\./u
const HERMES_DECISION_REQUEST = /^(?:clarify|model-confirm)-/u

export const hermesDialect: RuntimeDialectCapability = {
  compactCommand: '/compress',
  normalizeToolCallUpdate(update) {
    const content = Array.isArray(update.content) ? update.content : []
    const firstText = content.map(getTextBlock).find((t): t is string => Boolean(t))

    if (update.status !== 'completed' && update.status !== 'failed') {
      if (update.rawInput !== undefined) return undefined
      if (update.kind === 'execute' && firstText) {
        const command = HERMES_COMMAND_PREVIEW.exec(firstText)?.[1]
        if (command) {
          return {
            ...update,
            rawInput: { command },
            content: content.filter((b) => getTextBlock(b) !== firstText),
          }
        }
      }
      const locations = Array.isArray(update.locations) ? update.locations : []
      const locPath = asString(asRecord(locations[0])?.path)
      if (locPath) {
        return { ...update, rawInput: { path: locPath } }
      }
      const target = typeof update.title === 'string' ? HERMES_TOOL_TITLE.exec(update.title)?.[2] : undefined
      return target ? { ...update, rawInput: target } : undefined
    }

    if (
      !firstText ||
      !firstText.startsWith('terminal result\n') ||
      firstText.indexOf(HERMES_EXIT_CODE_LINE) !== firstText.lastIndexOf(HERMES_EXIT_CODE_LINE)
    ) {
      return undefined
    }
    const match = HERMES_TERMINAL_RESULT.exec(firstText)
    if (!match) return undefined
    return {
      ...update,
      rawOutput: { stdout: match[1] ?? '', exitCode: Number(match[2]) },
      content: content.filter((b) => getTextBlock(b) !== firstText),
    }
  },
  transformPermissionRequest(context: RuntimeDialectRequestContext) {
    const toolCall = asRecord(context.params.toolCall)
    const id = asString(toolCall?.toolCallId) ?? asString(toolCall?.id)
    if (id && HERMES_DECISION_REQUEST.test(id)) {
      return {
        kind: 'question',
        nonAutoApprovable: true,
      }
    }
    return undefined
  },
  transformSessionUpdate(context: RuntimeDialectNotificationContext): RuntimeDialectSessionUpdateResult | undefined {
    const update = asRecord(context.raw.update)
    if (update?.sessionUpdate !== 'agent_message_chunk') return undefined
    const content = asRecord(update.content)
    if (content?.type !== 'text' || typeof content.text !== 'string') return undefined
    if (!HERMES_NO_PROVIDER.test(content.text)) return undefined
    const event: AcpSessionEvent = {
      ...(context.isReplay ? { isReplay: true as const } : {}),
      sessionId: context.sessionId,
      raw: context.raw,
      type: 'provider_notice',
      kind: 'error',
      message: content.text.trim(),
    }
    return { events: [event] }
  },
}

// ---------------------------------------------------------------------------
// Devin
// ---------------------------------------------------------------------------
const DEVIN_RATE_LIMIT =
  /\b(?:Reached free model rate limit|(?:weekly )?usage quota has been exhausted)\b/i

export function classifyDevinError(
  error: unknown,
  _context: RuntimeErrorContext,
): RuntimeErrorClassification | undefined {
  const msg = error instanceof Error ? error.message : String(error ?? '')
  const data = error && typeof error === 'object' ? (error as { data?: unknown }).data : undefined
  const combined = `${msg}\n${typeof data === 'string' ? data : JSON.stringify(data ?? '')}`
  if (DEVIN_RATE_LIMIT.test(combined)) {
    return { kind: 'rate_limited', retryable: true }
  }
  return undefined
}

export const devinDialect: RuntimeDialectCapability = {}

// ---------------------------------------------------------------------------
// DSH (DeepSeek Shell)
// ---------------------------------------------------------------------------
const DSH_AUTH_PATTERN =
  /no api key for provider route|deepseek_api_key|api key.*missing|unauthorized|authentication required|invalid api key|not signed in/i

export function classifyDshError(
  error: unknown,
  _context: RuntimeErrorContext,
): RuntimeErrorClassification | undefined {
  const msg = error instanceof Error ? error.message : String(error ?? '')
  const data = error && typeof error === 'object' ? (error as { data?: unknown }).data : undefined
  const combined = `${msg} ${typeof data === 'string' ? data : JSON.stringify(data ?? '')}`
  if (DSH_AUTH_PATTERN.test(combined)) {
    return { kind: 'auth_required', retryable: false, nextAction: 'authenticate' }
  }
  return undefined
}

export const dshDialect: RuntimeDialectCapability = {}

// ---------------------------------------------------------------------------
// Grok (xAI)
// ---------------------------------------------------------------------------
export function classifyGrokError(
  error: unknown,
  _context: RuntimeErrorContext,
): RuntimeErrorClassification | undefined {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  if (code === -32003) {
    return { kind: 'rate_limited', retryable: true }
  }
  return undefined
}

export const grokDialect: RuntimeDialectCapability = {
  transformSessionUpdate(context: RuntimeDialectNotificationContext): RuntimeDialectSessionUpdateResult | undefined {
    const update = asRecord(context.raw.update)
    if (!update) return undefined
    const base = context.isReplay
      ? { sessionId: context.sessionId, raw: context.raw, isReplay: true as const }
      : { sessionId: context.sessionId, raw: context.raw }

    if (update.sessionUpdate === 'response_completed') {
      const usage = asRecord(update.usage)
      const inputTokens = asNonNegInt(usage?.input_tokens)
      if (inputTokens === undefined) return undefined
      const outputTokens = asNonNegInt(usage?.output_tokens) ?? 0
      const cacheRead = asNonNegInt(usage?.cache_read_input_tokens) ?? 0
      const cacheCreation = asNonNegInt(usage?.cache_creation_input_tokens) ?? 0
      const event: AcpSessionEvent = {
        ...base,
        type: 'context_usage',
        usedTokens: inputTokens + outputTokens + cacheRead + cacheCreation,
        inputTokens,
        outputTokens,
      }
      return { events: [event] }
    }

    if (update.sessionUpdate === 'retry_state' && update.type === 'failed') {
      const message = asString(update.message)
      if (!message) return undefined
      const event: AcpSessionEvent = {
        ...base,
        type: 'provider_notice',
        kind: 'error',
        message,
      }
      return { events: [event] }
    }

    return undefined
  },
}
