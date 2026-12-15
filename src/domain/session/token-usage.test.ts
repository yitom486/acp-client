import { describe, expect, it } from 'vitest'
import {
  createTurnSpendAccumulator,
  normalizeAcpTurnSpend,
  normalizeCodexRawUsage,
  resolveCodexUsageDelta,
} from './token-usage'
import { normalizePromptResponseUsage, normalizeSessionUpdate } from './session-events'

describe('token-usage delta resolution & turnSpend normalization', () => {
  it('resolves multi-step Codex deltas, deduplicates identical totals, and survives compaction resets', () => {
    const step1Last = normalizeCodexRawUsage({
      inputTokens: 50_000,
      cachedInputTokens: 45_000,
      outputTokens: 1_000,
      reasoningOutputTokens: 400,
      totalTokens: 51_000,
    })!
    const step1Total = step1Last

    const r1 = resolveCodexUsageDelta(step1Total, step1Last, null)
    expect(r1?.kind).toBe('event')
    if (r1?.kind !== 'event') throw new Error('expected event')
    expect(r1.delta.inputTokens).toBe(50_000)

    // Duplicate notification with unchanged total must be skipped.
    expect(resolveCodexUsageDelta(step1Total, step1Last, r1.nextTotals)).toBeNull()

    // Step 2 adds new prompt + cache read + output.
    const step2Last = normalizeCodexRawUsage({
      inputTokens: 55_000,
      cachedInputTokens: 51_000,
      outputTokens: 1_200,
      reasoningOutputTokens: 600,
      totalTokens: 56_200,
    })!
    const step2Total = normalizeCodexRawUsage({
      inputTokens: 105_000,
      cachedInputTokens: 96_000,
      outputTokens: 2_200,
      reasoningOutputTokens: 1_000,
      totalTokens: 107_200,
    })!
    const r2 = resolveCodexUsageDelta(step2Total, step2Last, r1.nextTotals)
    expect(r2?.kind).toBe('event')
    if (r2?.kind !== 'event') throw new Error('expected event')
    expect(r2.delta.inputTokens).toBe(55_000)

    // After compaction, total resets to a much smaller number; last is still the billable step delta.
    const postCompactLast = normalizeCodexRawUsage({
      inputTokens: 12_000,
      cachedInputTokens: 8_000,
      outputTokens: 500,
      reasoningOutputTokens: 100,
      totalTokens: 12_500,
    })!
    const r3 = resolveCodexUsageDelta(postCompactLast, postCompactLast, r2.nextTotals)
    expect(r3?.kind).toBe('event')
    if (r3?.kind !== 'event') throw new Error('expected event')
    expect(r3.delta.inputTokens).toBe(12_000)

    const acc = createTurnSpendAccumulator(true)
    for (const d of [r1.delta, r2.delta, r3.delta]) {
      const clampedCache = Math.min(d.cachedInputTokens, d.inputTokens)
      acc.addStep({
        uncachedInputTokens: d.inputTokens - clampedCache,
        cachedReadTokens: clampedCache,
        outputTokens: d.outputTokens,
        reasoningTokens: d.reasoningOutputTokens,
      })
    }
    expect(acc.snapshot()).toEqual({
      uncachedInputTokens: 5_000 + 4_000 + 4_000,
      cachedReadTokens: 45_000 + 51_000 + 8_000,
      cachedWriteTokens: 0,
      outputTokens: 1_000 + 1_200 + 500,
      reasoningTokens: 400 + 600 + 100,
      reasoningIncludedInOutput: true,
      stepCount: 3,
      accounting: 'turn_cumulative',
    })
  })

  it('forwards turnSpend through context_usage and builds turnSpend from PromptResponse.usage', () => {
    const turnSpend = normalizeAcpTurnSpend({
      uncachedInputTokens: 1200,
      cachedReadTokens: 80000,
      cachedWriteTokens: 4000,
      outputTokens: 900,
      reasoningTokens: 300,
      reasoningIncludedInOutput: true,
      stepCount: 4,
      costUsd: 0.042,
      accounting: 'turn_cumulative',
    })
    const ev = normalizeSessionUpdate({
      sessionId: 's1',
      update: {
        sessionUpdate: 'context_usage',
        usedTokens: 25000,
        maxTokens: 200000,
        turnSpend,
      },
    })
    expect(ev?.type).toBe('context_usage')
    if (ev?.type === 'context_usage') {
      expect(ev.usedTokens).toBe(25000)
      expect(ev.turnSpend).toEqual(turnSpend)
    }

    const promptUsage = normalizePromptResponseUsage('s2', {
      usage: {
        inputTokens: 1500,
        cachedReadTokens: 12000,
        cachedWriteTokens: 500,
        outputTokens: 600,
        thoughtTokens: 200,
        totalTokens: 14800,
      },
    })
    expect(promptUsage?.type).toBe('context_usage')
    if (promptUsage?.type === 'context_usage') {
      expect(promptUsage.turnSpend).toEqual({
        uncachedInputTokens: 1500,
        cachedReadTokens: 12000,
        cachedWriteTokens: 500,
        outputTokens: 600,
        reasoningTokens: 200,
        reasoningIncludedInOutput: false,
        accounting: 'turn_cumulative',
      })
    }
  })
})
