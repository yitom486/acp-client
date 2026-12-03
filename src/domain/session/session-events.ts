import type { AcpConfigOption, AppError } from '../contracts'
import { parseAcpConfigOptions } from './config-options'

export type AcpPromptStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled'
export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed'
export type AcpProviderNoticeKind = 'quota' | 'retry' | 'error' | 'info'

type SessionUpdateEvent = { sessionId: string; raw: Record<string, unknown>; isReplay?: boolean } & (
  | { type: 'message_delta'; role: 'user' | 'agent' | 'thought'; content: Record<string, unknown>; text?: string }
  | { type: 'tool_call'; toolCallId: string; phase: 'created' | 'updated'; status?: AcpToolCallStatus; title?: string }
  | { type: 'config_options'; options: AcpConfigOption[] }
  | { type: 'provider_notice'; kind: AcpProviderNoticeKind; message: string; detail?: string; resetsAt?: number }
  | { type: 'context_usage'; usedTokens?: number; maxTokens?: number; inputTokens?: number; outputTokens?: number; costUsd?: number }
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
    return { ...base, type: 'message_delta', role, content, text }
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
    return {
      ...base,
      type: 'provider_notice',
      kind: validKind,
      message: update.message,
      ...(typeof update.detail === 'string' ? { detail: update.detail } : {}),
      ...(typeof update.resetsAt === 'number' ? { resetsAt: update.resetsAt } : {}),
    }
  }
  if (updateType === 'context_usage') {
    return {
      ...base,
      type: 'context_usage',
      ...(typeof update?.usedTokens === 'number' ? { usedTokens: update.usedTokens } : {}),
      ...(typeof update?.maxTokens === 'number' ? { maxTokens: update.maxTokens } : {}),
      ...(typeof update?.inputTokens === 'number' ? { inputTokens: update.inputTokens } : {}),
      ...(typeof update?.outputTokens === 'number' ? { outputTokens: update.outputTokens } : {}),
      ...(typeof update?.costUsd === 'number' ? { costUsd: update.costUsd } : {}),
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

export function readPromptStopReason(raw: unknown): AcpPromptStopReason | 'unknown' {
  const reason = asRecord(raw)?.stopReason
  switch (reason) {
    case 'end_turn': case 'max_tokens': case 'max_turn_requests': case 'refusal': case 'cancelled': return reason
    default: return 'unknown'
  }
}
