import type { AcpConfigOption, AppError } from '../contracts'
import { parseAcpConfigOptions } from './config-options'
import { normalizeAcpTurnSpend, type AcpTurnSpend } from './token-usage'

export type AcpPromptStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled'
export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed'
export type AcpProviderNoticeKind = 'quota' | 'retry' | 'error' | 'info'
export type AcpRetryAction = 'reset_pending_message' | 'none'

type SessionUpdateEvent = { sessionId: string; raw: Record<string, unknown>; isReplay?: boolean } & (
  | {
      type: 'message_delta'
      role: 'user' | 'agent' | 'thought'
      content: Record<string, unknown>
      text?: string
      messageId?: string
    }
  | {
      type: 'message_item'
      role: 'agent'
      messageId: string
      phase: 'started' | 'completed'
      messagePhase?: string
      text?: string
    }
  | { type: 'tool_call'; toolCallId: string; phase: 'created' | 'updated'; status?: AcpToolCallStatus; title?: string }
  | { type: 'config_options'; options: AcpConfigOption[] }
  | {
      type: 'provider_notice'
      kind: AcpProviderNoticeKind
      message: string
      detail?: string
      resetsAt?: number
      willRetry?: boolean
      retryAction?: AcpRetryAction
      attempt?: number
      maxAttempts?: number
      code?: string
    }
  | {
      type: 'context_usage'
      usedTokens?: number
      maxTokens?: number
      promptTokens?: number
      inputTokens?: number
      outputTokens?: number
      cachedReadTokens?: number
      cachedWriteTokens?: number
      reasoningTokens?: number
      reasoningIncludedInOutput?: boolean
      stepCount?: number
      costUsd?: number
      /** Authoritative cumulative spend across all LLM steps in the current turn. */
      turnSpend?: AcpTurnSpend
    }
  | { type: 'plan_proposed'; text?: string }
  | { type: 'thread_goal'; state: 'set' | 'cleared'; goal?: Record<string, unknown> }
  | { type: 'subagent_update'; agentId: string; state?: string; label?: string; summary?: string; error?: string;
      parentAgentId?: string; childUpdate?: Record<string, unknown>; started?: boolean; tokens?: number }
  | { type: 'update'; updateType: string }
)

export type AcpSessionEvent = SessionUpdateEvent
  | { type: 'prompt_finished'; sessionId: string; stopReason: AcpPromptStopReason | 'unknown'; raw: unknown }
  | { type: 'prompt_failed'; sessionId: string; error: AppError }

export type AcpSessionEventListener = (event: AcpSessionEvent) => void

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

export function normalizeSessionUpdate(
  raw: Record<string, unknown>,
  options?: { isReplay?: boolean },
): AcpSessionEvent | undefined {
  const { sessionId } = raw
  const update = asRecord(raw.update)
  const updateType = update?.sessionUpdate
  if (typeof sessionId !== 'string' || typeof updateType !== 'string') return undefined
  const base = options?.isReplay
    ? { sessionId, raw, isReplay: true as const }
    : { sessionId, raw }
  const role = updateType === 'agent_message_chunk' ? 'agent'
    : updateType === 'user_message_chunk' ? 'user'
    : updateType === 'agent_thought_chunk' ? 'thought' : undefined
  const content = asRecord(update?.content)
  if (role && content) {
    const text = content.type === 'text' && typeof content.text === 'string' ? content.text : undefined
    const messageId = typeof update?.messageId === 'string' && update.messageId ? update.messageId : undefined
    return { ...base, type: 'message_delta', role, content, text, ...(messageId ? { messageId } : {}) }
  }
  if (
    updateType === 'agent_message_item' &&
    typeof update?.messageId === 'string' &&
    update.messageId &&
    (update?.phase === 'started' || update?.phase === 'completed')
  ) {
    return {
      ...base,
      type: 'message_item',
      role: 'agent',
      messageId: update.messageId,
      phase: update.phase,
      ...(typeof update.messagePhase === 'string' && update.messagePhase ? { messagePhase: update.messagePhase } : {}),
      ...(typeof update.text === 'string' ? { text: update.text } : {}),
    }
  }
  if ((updateType === 'tool_call' || updateType === 'tool_call_update') && typeof update?.toolCallId === 'string') {
    const status = update.status
    return {
      ...base,
      type: 'tool_call',
      phase: updateType === 'tool_call' ? 'created' : 'updated',
      toolCallId: update.toolCallId,
      status: status === 'pending' || status === 'in_progress' || status === 'completed' || status === 'failed'
        ? status : undefined,
      title: typeof update.title === 'string' ? update.title : undefined,
    }
  }
  if (updateType === 'config_option_update') {
    return { ...base, type: 'config_options', options: parseAcpConfigOptions(update?.configOptions) }
  }
  if (updateType === 'provider_notice' && typeof update?.message === 'string') {
    const kind = update.kind
    const validKind: AcpProviderNoticeKind =
      kind === 'quota' || kind === 'retry' || kind === 'error' || kind === 'info' ? kind : 'info'
    const retryAction: AcpRetryAction | undefined =
      update.retryAction === 'reset_pending_message' || update.retryAction === 'none'
        ? update.retryAction
        : undefined
    return {
      ...base,
      type: 'provider_notice',
      kind: validKind,
      message: update.message,
      ...(typeof update.detail === 'string' ? { detail: update.detail } : {}),
      ...(typeof update.resetsAt === 'number' ? { resetsAt: update.resetsAt } : {}),
      ...(typeof update.willRetry === 'boolean' ? { willRetry: update.willRetry } : {}),
      ...(retryAction ? { retryAction } : {}),
      ...(typeof update.attempt === 'number' && Number.isFinite(update.attempt) ? { attempt: update.attempt } : {}),
      ...(typeof update.maxAttempts === 'number' && Number.isFinite(update.maxAttempts)
        ? { maxAttempts: update.maxAttempts }
        : {}),
      ...(typeof update.code === 'string' && update.code ? { code: update.code } : {}),
    }
  }
  if (updateType === 'usage_update') {
    const usedTokens = typeof update?.used === 'number' ? update.used : undefined
    const maxTokens = typeof update?.size === 'number' ? update.size : undefined
    const cost = asRecord(update?.cost)
    const costUsd =
      typeof cost?.amount === 'number' && (cost.currency === undefined || cost.currency === 'USD')
        ? cost.amount
        : undefined
    const meta = asRecord(update?._meta)
    const promptTokens =
      typeof update?.promptTokens === 'number'
        ? update.promptTokens
        : typeof meta?.promptTokens === 'number'
          ? meta.promptTokens
          : undefined
    const cachedReadTokens =
      typeof update?.cachedReadTokens === 'number'
        ? update.cachedReadTokens
        : typeof meta?.cachedReadTokens === 'number'
          ? meta.cachedReadTokens
          : undefined
    const cachedWriteTokens =
      typeof update?.cachedWriteTokens === 'number'
        ? update.cachedWriteTokens
        : typeof meta?.cachedWriteTokens === 'number'
          ? meta.cachedWriteTokens
          : undefined
    if (usedTokens !== undefined || maxTokens !== undefined || costUsd !== undefined) {
      return {
        ...base,
        type: 'context_usage',
        ...(usedTokens !== undefined ? { usedTokens } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        ...(promptTokens !== undefined ? { promptTokens } : {}),
        ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
        ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
      }
    }
  }
  if (updateType === 'context_usage') {
    const turnSpend = normalizeAcpTurnSpend(update?.turnSpend)
    return {
      ...base,
      type: 'context_usage',
      ...(typeof update?.usedTokens === 'number' ? { usedTokens: update.usedTokens } : {}),
      ...(typeof update?.maxTokens === 'number' ? { maxTokens: update.maxTokens } : {}),
      ...(typeof update?.promptTokens === 'number' ? { promptTokens: update.promptTokens } : {}),
      ...(typeof update?.inputTokens === 'number' ? { inputTokens: update.inputTokens } : {}),
      ...(typeof update?.outputTokens === 'number' ? { outputTokens: update.outputTokens } : {}),
      ...(typeof update?.cachedReadTokens === 'number' ? { cachedReadTokens: update.cachedReadTokens } : {}),
      ...(typeof update?.cachedWriteTokens === 'number' ? { cachedWriteTokens: update.cachedWriteTokens } : {}),
      ...(typeof update?.reasoningTokens === 'number' ? { reasoningTokens: update.reasoningTokens } : {}),
      ...(typeof update?.reasoningIncludedInOutput === 'boolean'
        ? { reasoningIncludedInOutput: update.reasoningIncludedInOutput }
        : {}),
      ...(typeof update?.stepCount === 'number' ? { stepCount: update.stepCount } : {}),
      ...(typeof update?.costUsd === 'number' ? { costUsd: update.costUsd } : {}),
      ...(turnSpend ? { turnSpend } : {}),
    }
  }
  if (updateType === 'plan_proposed') {
    return {
      ...base,
      type: 'plan_proposed',
      ...(typeof update?.text === 'string' ? { text: update.text } : {}),
    }
  }
  if (updateType === 'thread_goal' && (update?.state === 'set' || update?.state === 'cleared')) {
    const goal = asRecord(update.goal)
    return { ...base, type: 'thread_goal', state: update.state, ...(goal ? { goal } : {}) }
  }
  if (updateType === 'subagent_update' && typeof update?.agentId === 'string') {
    const childUpdate = asRecord(update.childUpdate)
    return {
      ...base,
      type: 'subagent_update',
      agentId: update.agentId,
      ...(typeof update.state === 'string' ? { state: update.state } : {}),
      ...(typeof update.label === 'string' ? { label: update.label } : {}),
      ...(typeof update.summary === 'string' ? { summary: update.summary } : {}),
      ...(typeof update.error === 'string' ? { error: update.error } : {}),
      ...(typeof update.parentAgentId === 'string' ? { parentAgentId: update.parentAgentId } : {}),
      ...(childUpdate ? { childUpdate } : {}),
      ...(update.started === true ? { started: true } : {}),
      ...(typeof update.tokens === 'number' ? { tokens: update.tokens } : {}),
    }
  }
  return { ...base, type: 'update', updateType }
}

export function normalizePromptResponseUsage(
  sessionId: string,
  raw: unknown,
): AcpSessionEvent | undefined {
  const response = asRecord(raw)
  const usage = asRecord(response?.usage) ?? asRecord(asRecord(response?._meta)?.usage)
  if (!usage) return undefined
  const usedTokens =
    typeof usage.totalTokens === 'number'
      ? usage.totalTokens
      : typeof usage.total_tokens === 'number'
        ? usage.total_tokens
        : undefined
  const promptTokens =
    typeof usage.promptTokens === 'number'
      ? usage.promptTokens
      : typeof usage.prompt_tokens === 'number'
        ? usage.prompt_tokens
        : undefined
  const inputTokens =
    typeof usage.inputTokens === 'number'
      ? usage.inputTokens
      : typeof usage.input_tokens === 'number'
        ? usage.input_tokens
        : undefined
  const outputTokens =
    typeof usage.outputTokens === 'number'
      ? usage.outputTokens
      : typeof usage.output_tokens === 'number'
        ? usage.output_tokens
        : undefined
  const cachedReadTokens =
    typeof usage.cachedReadTokens === 'number'
      ? usage.cachedReadTokens
      : typeof usage.cache_read_input_tokens === 'number'
        ? usage.cache_read_input_tokens
        : undefined
  const cachedWriteTokens =
    typeof usage.cachedWriteTokens === 'number'
      ? usage.cachedWriteTokens
      : typeof usage.cache_creation_input_tokens === 'number'
        ? usage.cache_creation_input_tokens
        : undefined
  const reasoningTokens =
    typeof usage.reasoningTokens === 'number'
      ? usage.reasoningTokens
      : typeof usage.reasoning_tokens === 'number'
        ? usage.reasoning_tokens
        : typeof usage.thoughtTokens === 'number'
          ? usage.thoughtTokens
          : typeof usage.thought_tokens === 'number'
            ? usage.thought_tokens
            : undefined
  const costRec = asRecord(usage.cost)
  const costUsd =
    typeof usage.costUsd === 'number'
      ? usage.costUsd
      : typeof usage.cost_usd === 'number'
        ? usage.cost_usd
        : typeof costRec?.amount === 'number'
          ? costRec.amount
          : undefined
  if (
    usedTokens === undefined &&
    promptTokens === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedReadTokens === undefined &&
    cachedWriteTokens === undefined &&
    reasoningTokens === undefined &&
    costUsd === undefined
  ) {
    return undefined
  }
  const cRead = Math.max(0, Math.floor(cachedReadTokens ?? 0))
  const cWrite = Math.max(0, Math.floor(cachedWriteTokens ?? 0))
  const out = Math.max(0, Math.floor(outputTokens ?? 0))
  const reason = Math.max(0, Math.floor(reasoningTokens ?? 0))
  const rawIn = Math.max(0, Math.floor(inputTokens ?? 0))
  const pTokens = Math.max(0, Math.floor(promptTokens ?? 0))
  const tot = Math.max(0, Math.floor(usedTokens ?? 0))
  let uncachedIn = 0
  if (rawIn > 0) {
    if (cRead > 0) {
      const exclusivePrompt = pTokens > 0 && Math.abs(rawIn + cRead + cWrite - pTokens) <= 1
      const exclusiveTotal = tot > 0 && Math.abs(rawIn + cRead + cWrite + out + reason - tot) <= 1
      if (exclusivePrompt || exclusiveTotal) {
        uncachedIn = rawIn
      } else {
        const inclusive =
          (pTokens > 0 && rawIn >= cRead && rawIn >= pTokens) ||
          (tot > 0 && rawIn >= cRead && rawIn + cRead > tot)
        uncachedIn = inclusive ? Math.max(0, rawIn - cRead) : rawIn
      }
    } else {
      uncachedIn = rawIn
    }
  } else if (pTokens > 0) {
    uncachedIn = Math.max(0, pTokens - cRead - cWrite)
  }
  // If totalTokens matches input+output without adding reasoning, reasoning is already inside output.
  const reasoningIncludedInOutput =
    reason > 0 &&
    tot > 0 &&
    Math.abs(uncachedIn + cRead + cWrite + out - tot) <= 1 &&
    Math.abs(uncachedIn + cRead + cWrite + out + reason - tot) > 1
  const turnSpend: AcpTurnSpend | undefined =
    uncachedIn > 0 || cRead > 0 || cWrite > 0 || out > 0 || reason > 0 || (costUsd !== undefined && costUsd > 0)
      ? {
          uncachedInputTokens: uncachedIn,
          cachedReadTokens: cRead,
          cachedWriteTokens: cWrite,
          outputTokens: out,
          reasoningTokens: reason,
          reasoningIncludedInOutput,
          ...(costUsd !== undefined && costUsd > 0 ? { costUsd } : {}),
          accounting: 'turn_cumulative',
        }
      : undefined
  return {
    type: 'context_usage',
    sessionId,
    raw: response!,
    ...(usedTokens !== undefined ? { usedTokens } : {}),
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(reason > 0 ? { reasoningIncludedInOutput } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(turnSpend ? { turnSpend } : {}),
  }
}

export function readPromptStopReason(raw: unknown): AcpPromptStopReason | 'unknown' {
  const reason = asRecord(raw)?.stopReason
  switch (reason) {
    case 'end_turn': case 'max_tokens': case 'max_turn_requests': case 'refusal': case 'cancelled': return reason
    default: return 'unknown'
  }
}
