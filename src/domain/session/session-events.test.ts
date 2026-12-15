import { describe, expect, it } from 'vitest'
import { normalizePromptResponseUsage, normalizeSessionUpdate } from './session-events'

describe('session-events context_usage & cache token normalization', () => {
  it('normalizes standard ACP usage_update into context_usage with usedTokens, maxTokens, and optional costUsd', () => {
    const raw = {
      sessionId: 'sess-agy-1',
      update: {
        sessionUpdate: 'usage_update',
        used: 12034,
        size: 1_048_576,
        cost: { amount: 0.04, currency: 'USD' },
      },
    }
    expect(normalizeSessionUpdate(raw)).toEqual({
      type: 'context_usage',
      sessionId: 'sess-agy-1',
      raw,
      usedTokens: 12034,
      maxTokens: 1_048_576,
      costUsd: 0.04,
    })
  })

  it('extracts cachedReadTokens and cachedWriteTokens from PromptResponse.usage and _meta.usage', () => {
    const raw = {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 77,
        outputTokens: 25,
        totalTokens: 12034,
        cachedReadTokens: 11904,
        cachedWriteTokens: 28,
      },
    }
    expect(normalizePromptResponseUsage('sess-oc-1', raw)).toEqual({
      type: 'context_usage',
      sessionId: 'sess-oc-1',
      raw,
      usedTokens: 12034,
      inputTokens: 77,
      outputTokens: 25,
      cachedReadTokens: 11904,
      cachedWriteTokens: 28,
      turnSpend: {
        uncachedInputTokens: 77,
        cachedReadTokens: 11904,
        cachedWriteTokens: 28,
        outputTokens: 25,
        reasoningTokens: 0,
        reasoningIncludedInOutput: false,
        accounting: 'turn_cumulative',
      },
    })

    expect(
      normalizePromptResponseUsage('sess-empty', { stopReason: 'end_turn' }),
    ).toBeUndefined()
  })

  it('preserves cachedReadTokens and cachedWriteTokens on native context_usage updates', () => {
    const raw = {
      sessionId: 'sess-claude-1',
      update: {
        sessionUpdate: 'context_usage',
        usedTokens: 460,
        maxTokens: 200000,
        inputTokens: 300,
        outputTokens: 100,
        cachedReadTokens: 50,
        cachedWriteTokens: 10,
        costUsd: 0.02,
      },
    }
    expect(normalizeSessionUpdate(raw)).toEqual({
      type: 'context_usage',
      sessionId: 'sess-claude-1',
      raw,
      usedTokens: 460,
      maxTokens: 200000,
      inputTokens: 300,
      outputTokens: 100,
      cachedReadTokens: 50,
      cachedWriteTokens: 10,
      costUsd: 0.02,
    })
  })

  it('preserves messageId, agent_message_item lifecycle, retry notice details, and promptTokens', () => {
    const deltaRaw = {
      sessionId: 'sess-codex-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg-1',
        content: { type: 'text', text: 'hello' },
      },
    }
    expect(normalizeSessionUpdate(deltaRaw)).toEqual({
      type: 'message_delta',
      sessionId: 'sess-codex-1',
      raw: deltaRaw,
      role: 'agent',
      messageId: 'msg-1',
      content: { type: 'text', text: 'hello' },
      text: 'hello',
    })

    const itemRaw = {
      sessionId: 'sess-codex-1',
      update: {
        sessionUpdate: 'agent_message_item',
        messageId: 'msg-1',
        phase: 'completed',
        messagePhase: 'final_answer',
        text: 'hello world',
      },
    }
    expect(normalizeSessionUpdate(itemRaw)).toEqual({
      type: 'message_item',
      sessionId: 'sess-codex-1',
      raw: itemRaw,
      role: 'agent',
      messageId: 'msg-1',
      phase: 'completed',
      messagePhase: 'final_answer',
      text: 'hello world',
    })

    const retryRaw = {
      sessionId: 'sess-codex-1',
      update: {
        sessionUpdate: 'provider_notice',
        kind: 'retry',
        message: 'Reconnecting... 4/5',
        detail: 'stream disconnected before completion (502: you can retry your request)',
        willRetry: true,
        retryAction: 'reset_pending_message',
        attempt: 4,
        maxAttempts: 5,
        code: 'responseStreamDisconnected',
      },
    }
    expect(normalizeSessionUpdate(retryRaw)).toEqual({
      type: 'provider_notice',
      sessionId: 'sess-codex-1',
      raw: retryRaw,
      kind: 'retry',
      message: 'Reconnecting... 4/5',
      detail: 'stream disconnected before completion (502: you can retry your request)',
      willRetry: true,
      retryAction: 'reset_pending_message',
      attempt: 4,
      maxAttempts: 5,
      code: 'responseStreamDisconnected',
    })

    const usageRaw = {
      sessionId: 'sess-codex-1',
      update: {
        sessionUpdate: 'context_usage',
        usedTokens: 191000,
        maxTokens: 272000,
        promptTokens: 190000,
        inputTokens: 3800,
        outputTokens: 1000,
        cachedReadTokens: 186200,
      },
    }
    expect(normalizeSessionUpdate(usageRaw)).toEqual({
      type: 'context_usage',
      sessionId: 'sess-codex-1',
      raw: usageRaw,
      usedTokens: 191000,
      maxTokens: 272000,
      promptTokens: 190000,
      inputTokens: 3800,
      outputTokens: 1000,
      cachedReadTokens: 186200,
    })
  })
})
