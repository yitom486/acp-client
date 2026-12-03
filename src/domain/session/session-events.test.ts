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
})
