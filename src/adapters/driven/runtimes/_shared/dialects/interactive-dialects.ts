import { RequestError } from '@agentclientprotocol/sdk'
import type { AcpSessionEvent } from '../../../../../domain/session/session-events'
import type {
  RuntimeDialectCapability,
  RuntimeDialectExtensionRequestContext,
  RuntimeDialectNotificationContext,
  RuntimeDialectRequestContext,
  RuntimeDialectSessionUpdateResult,
  RuntimeErrorClassification,
  RuntimeErrorContext,
} from '../../../../../ports'
import { answersForQuestion, questionPermissionParams, readDialectQuestions } from '../dialect-questions'
import { isAcpPermissionOutcome } from '../../../../../domain/session/permission'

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
function readQwenQuestions(params: Record<string, unknown>) {
  const meta = asRecord(asRecord(params.toolCall)?._meta)
  return meta?.qwenInteractionKind === 'user_question' && Array.isArray(meta.qwenQuestions)
    ? meta.qwenQuestions
    : undefined
}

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
    const questions = readQwenQuestions(context.params)
    if (!questions) return undefined
    const semantics = { kind: 'question' as const, nonAutoApprovable: true }
    try {
      return { ...semantics, params: questionPermissionParams(context.params, readDialectQuestions(questions, 'qwen')) }
    } catch {
      return semantics
    }
  },
  encodePermissionReply(params, outcome) {
    const questions = readQwenQuestions(params)
    if (!questions) return undefined
    const submit = { outcome: 'selected' as const, optionId: 'proceed_once' }
    const cancelled = { outcome: { outcome: 'cancelled' as const } }
    if (outcome.outcome !== 'selected' || !outcome.answers || !isAcpPermissionOutcome(submit, params)) return cancelled
    try {
      const answers = readDialectQuestions(questions, 'qwen').map((question, index) => [
        question.id,
        answersForQuestion(outcome, question, index)
          .map((value) => question.options.find((option) => option.id === value)?.label ?? value)
          .map((value) => value.trim()).filter(Boolean).join(', '),
      ])
      if (answers.some(([, answer]) => !answer)) return cancelled
      return { outcome: submit, answers: Object.fromEntries(answers) }
    } catch {
      return cancelled
    }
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

async function grokQuestion({ params, askQuestion }: RuntimeDialectExtensionRequestContext): Promise<unknown> {
  if (typeof params.sessionId !== 'string' || typeof params.toolCallId !== 'string') {
    throw RequestError.invalidParams(undefined, 'Grok question requires a session and tool call')
  }
  const questions = readDialectQuestions(params.questions, 'grok')
  const outcome = await askQuestion(questionPermissionParams(params, questions))
  if (outcome.outcome === 'cancelled') return outcome
  const answers: Array<[string, string | string[]]> = []
  const annotations: Array<[string, { notes: string }]> = []
  for (const [index, question] of questions.entries()) {
    const selections = [...new Set(answersForQuestion(outcome, question, index))]
    const labels: string[] = []
    const freeText: string[] = []
    for (const selection of selections) {
      const option = question.options.find(({ id, label }) => id === selection || label === selection)
      if (option) labels.push(option.label)
      else if (selection.trim()) freeText.push(selection.trim())
    }
    if (!question.multiSelect && labels.length > 1) {
      throw RequestError.invalidParams(undefined, 'Select at most one option for this Grok question')
    }
    if (freeText.length) {
      annotations.push([question.question, { notes: freeText.join(', ') }])
      if (!labels.length) labels.push('Other')
    }
    if (labels.length) answers.push([question.question, question.multiSelect ? labels : labels[0]])
  }
  return {
    outcome: 'accepted',
    answers: Object.fromEntries(answers),
    ...(annotations.length ? { annotations: Object.fromEntries(annotations) } : {}),
  }
}

async function grokElicit({ params, elicit }: RuntimeDialectExtensionRequestContext): Promise<unknown> {
  if (typeof params.serverName !== 'string' || typeof params.message !== 'string') {
    throw RequestError.invalidParams(undefined, 'Invalid Grok MCP elicitation')
  }
  const message = params.serverName ? `${params.serverName}: ${params.message}` : params.message
  const answer = await elicit({ ...params, message, mode: params.mode ?? 'form' })
  return {
    outcome: answer.action,
    ...(answer.action === 'accept' && answer.content !== undefined ? { content: answer.content } : {}),
  }
}

function grokPlan({ params, emitUpdate }: RuntimeDialectExtensionRequestContext): unknown {
  if (params.planContent != null && typeof params.planContent !== 'string') {
    throw RequestError.invalidParams(undefined, 'Invalid Grok plan')
  }
  if (!emitUpdate({ sessionUpdate: 'plan_proposed', text: params.planContent })) {
    throw RequestError.invalidParams(undefined, 'Cannot associate the Grok plan with a session')
  }
  return { outcome: 'abandoned', feedback: 'The plan was shown to the user. Wait for their feedback.' }
}

function grokSessionNotification(params: Record<string, unknown>): Record<string, unknown> | undefined {
  return typeof params.sessionId === 'string' && asRecord(params.update) ? params : undefined
}

export const grokDialect: RuntimeDialectCapability = {
  extensionElicitationCompleteMethods: ['x.ai/mcp/elicit_complete', '_x.ai/mcp/elicit_complete'],
  extensionRequests: {
    'x.ai/ask_user_question': grokQuestion,
    '_x.ai/ask_user_question': grokQuestion,
    'x.ai/mcp/elicit': grokElicit,
    '_x.ai/mcp/elicit': grokElicit,
    'x.ai/exit_plan_mode': grokPlan,
    '_x.ai/exit_plan_mode': grokPlan,
  },
  extensionNotifications: {
    'x.ai/session_notification': grokSessionNotification,
    '_x.ai/session_notification': grokSessionNotification,
    'x.ai/session/update': grokSessionNotification,
    '_x.ai/session/update': grokSessionNotification,
    'x.ai/task_backgrounded': grokSessionNotification,
    '_x.ai/task_backgrounded': grokSessionNotification,
    'x.ai/task_completed': grokSessionNotification,
    '_x.ai/task_completed': grokSessionNotification,
  },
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
      const cacheRead = asNonNegInt(usage?.cache_read_input_tokens)
      const cacheCreation = asNonNegInt(usage?.cache_creation_input_tokens)
      const event: AcpSessionEvent = {
        ...base,
        type: 'context_usage',
        usedTokens: inputTokens + outputTokens + (cacheRead ?? 0) + (cacheCreation ?? 0),
        inputTokens,
        outputTokens,
        ...(cacheRead !== undefined ? { cachedReadTokens: cacheRead } : {}),
        ...(cacheCreation !== undefined ? { cachedWriteTokens: cacheCreation } : {}),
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
