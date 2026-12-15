/**
 * Provider-normalized turn spend accounting and Codex token delta resolution.
 *
 * Separates single-step context window occupancy (`usedTokens / maxTokens`) from
 * cumulative billable token spend across all LLM API calls inside a single turn.
 */

export type AcpUsageAccounting = 'turn_cumulative' | 'snapshot'

export interface AcpTurnSpend {
  /** Cumulative uncached new input tokens across all model calls in this turn. */
  uncachedInputTokens: number
  /** Cumulative cache-read tokens across all model calls in this turn. */
  cachedReadTokens: number
  /** Cumulative cache-write / cache-creation tokens across all model calls in this turn. */
  cachedWriteTokens: number
  /** Cumulative output tokens across all model calls in this turn. */
  outputTokens: number
  /** Cumulative reasoning/thinking tokens across all model calls in this turn. */
  reasoningTokens: number
  /**
   * True when `reasoningTokens` is already included inside `outputTokens`
   * (e.g. OpenAI / Codex Responses API and Anthropic thinking), false when
   * reported as an additive bucket (e.g. OpenCode / Gemini).
   */
  reasoningIncludedInOutput: boolean
  /** Number of LLM API steps accumulated in this turn when known. */
  stepCount?: number
  /** Cumulative reported USD cost across this turn when known. */
  costUsd?: number
  /** `'turn_cumulative'` for true multi-step turn totals; `'snapshot'` for single-step fallback. */
  accounting: AcpUsageAccounting
}

export interface CodexRawUsage {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
  totalTokens: number
}

export type CodexUsageDeltaResolution =
  | { kind: 'event'; delta: CodexRawUsage; nextTotals: CodexRawUsage | null }
  | { kind: 'baseline'; nextTotals: CodexRawUsage }

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function normalizeCodexRawUsage(value: unknown): CodexRawUsage | null {
  const rec = asRecord(value)
  if (!rec) return null
  const inputTokens = nonNegInt(rec.inputTokens ?? rec.input_tokens)
  const cachedInputTokens = nonNegInt(
    rec.cachedInputTokens ?? rec.cached_input_tokens ?? rec.cachedReadTokens ?? rec.cache_read_input_tokens,
  )
  const outputTokens = nonNegInt(rec.outputTokens ?? rec.output_tokens)
  const reasoningOutputTokens = nonNegInt(
    rec.reasoningOutputTokens ?? rec.reasoning_output_tokens ?? rec.reasoningTokens ?? rec.reasoning_tokens,
  )
  const rawTotal = nonNegInt(rec.totalTokens ?? rec.total_tokens)
  const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens
  if (
    inputTokens === 0 &&
    cachedInputTokens === 0 &&
    outputTokens === 0 &&
    reasoningOutputTokens === 0 &&
    totalTokens === 0
  ) {
    return null
  }
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  }
}

function subtractCodexUsage(current: CodexRawUsage, previous: CodexRawUsage | null): CodexRawUsage {
  return {
    inputTokens: Math.max(0, current.inputTokens - (previous?.inputTokens ?? 0)),
    cachedInputTokens: Math.max(0, current.cachedInputTokens - (previous?.cachedInputTokens ?? 0)),
    outputTokens: Math.max(0, current.outputTokens - (previous?.outputTokens ?? 0)),
    reasoningOutputTokens: Math.max(
      0,
      current.reasoningOutputTokens - (previous?.reasoningOutputTokens ?? 0),
    ),
    totalTokens: Math.max(0, current.totalTokens - (previous?.totalTokens ?? 0)),
  }
}

function addCodexUsage(left: CodexRawUsage, right: CodexRawUsage): CodexRawUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningOutputTokens: left.reasoningOutputTokens + right.reasoningOutputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  }
}

function codexUsageEquals(left: CodexRawUsage, right: CodexRawUsage): boolean {
  return (
    left.inputTokens === right.inputTokens &&
    left.cachedInputTokens === right.cachedInputTokens &&
    left.outputTokens === right.outputTokens &&
    left.reasoningOutputTokens === right.reasoningOutputTokens
  )
}

function codexUsageIsMonotonic(current: CodexRawUsage, previous: CodexRawUsage): boolean {
  return (
    current.inputTokens >= previous.inputTokens &&
    current.cachedInputTokens >= previous.cachedInputTokens &&
    current.outputTokens >= previous.outputTokens &&
    current.reasoningOutputTokens >= previous.reasoningOutputTokens
  )
}

function codexUsageMagnitude(usage: CodexRawUsage): number {
  return (
    usage.inputTokens +
    usage.cachedInputTokens +
    usage.outputTokens +
    usage.reasoningOutputTokens
  )
}

function looksLikeStaleRegression(
  current: CodexRawUsage,
  previous: CodexRawUsage,
  last: CodexRawUsage,
): boolean {
  const prevMag = codexUsageMagnitude(previous)
  const currMag = codexUsageMagnitude(current)
  const lastMag = codexUsageMagnitude(last)
  if (prevMag <= 0 || currMag <= 0 || lastMag <= 0) return false
  return currMag * 100 >= prevMag * 98 || currMag + lastMag * 2 >= prevMag
}

/**
 * Resolve the billable per-step delta from Codex `tokenUsage.total` and `tokenUsage.last`.
 *
 * - Deduplicates repeated notifications with identical `total`.
 * - Ignores out-of-order stale regressions.
 * - Survives compaction/resume `total` rewrites by falling back to `last` as the billable step increment.
 */
export function resolveCodexUsageDelta(
  totalUsage: CodexRawUsage | null,
  lastUsage: CodexRawUsage | null,
  previousTotals: CodexRawUsage | null,
): CodexUsageDeltaResolution | null {
  if (totalUsage && lastUsage && previousTotals) {
    if (codexUsageEquals(totalUsage, previousTotals)) {
      return null
    }
    if (
      !codexUsageIsMonotonic(totalUsage, previousTotals) &&
      looksLikeStaleRegression(totalUsage, previousTotals, lastUsage)
    ) {
      return null
    }
    return { kind: 'event', delta: lastUsage, nextTotals: totalUsage }
  }

  if (totalUsage && lastUsage) {
    return { kind: 'event', delta: lastUsage, nextTotals: totalUsage }
  }

  if (totalUsage && previousTotals) {
    if (codexUsageEquals(totalUsage, previousTotals)) {
      return null
    }
    if (!codexUsageIsMonotonic(totalUsage, previousTotals)) {
      return { kind: 'baseline', nextTotals: totalUsage }
    }
    return {
      kind: 'event',
      delta: subtractCodexUsage(totalUsage, previousTotals),
      nextTotals: totalUsage,
    }
  }

  if (totalUsage) {
    return { kind: 'event', delta: totalUsage, nextTotals: totalUsage }
  }

  if (lastUsage && previousTotals) {
    return {
      kind: 'event',
      delta: lastUsage,
      nextTotals: addCodexUsage(previousTotals, lastUsage),
    }
  }

  if (lastUsage) {
    return { kind: 'event', delta: lastUsage, nextTotals: null }
  }

  return null
}

export interface TurnSpendStepInput {
  uncachedInputTokens?: number
  cachedReadTokens?: number
  cachedWriteTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  costUsd?: number
}

export interface TurnSpendAccumulator {
  addStep(step: TurnSpendStepInput): boolean
  snapshot(overrideCostUsd?: number): AcpTurnSpend | undefined
}

export function createTurnSpendAccumulator(
  reasoningIncludedInOutput: boolean,
): TurnSpendAccumulator {
  let uncachedInputTokens = 0
  let cachedReadTokens = 0
  let cachedWriteTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let stepCount = 0
  let costUsd = 0
  let hasCost = false

  return {
    addStep(step: TurnSpendStepInput): boolean {
      const uIn = nonNegInt(step.uncachedInputTokens)
      const cRead = nonNegInt(step.cachedReadTokens)
      const cWrite = nonNegInt(step.cachedWriteTokens)
      const out = nonNegInt(step.outputTokens)
      const reason = nonNegInt(step.reasoningTokens)
      const stepCost =
        typeof step.costUsd === 'number' && Number.isFinite(step.costUsd) && step.costUsd > 0
          ? step.costUsd
          : 0
      if (uIn === 0 && cRead === 0 && cWrite === 0 && out === 0 && reason === 0 && stepCost === 0) {
        return false
      }
      uncachedInputTokens += uIn
      cachedReadTokens += cRead
      cachedWriteTokens += cWrite
      outputTokens += out
      reasoningTokens += reason
      stepCount += 1
      if (stepCost > 0) {
        costUsd += stepCost
        hasCost = true
      }
      return true
    },

    snapshot(overrideCostUsd?: number): AcpTurnSpend | undefined {
      const resolvedCost =
        typeof overrideCostUsd === 'number' && Number.isFinite(overrideCostUsd) && overrideCostUsd > 0
          ? overrideCostUsd
          : hasCost
            ? costUsd
            : undefined
      if (
        stepCount === 0 &&
        uncachedInputTokens === 0 &&
        cachedReadTokens === 0 &&
        cachedWriteTokens === 0 &&
        outputTokens === 0 &&
        reasoningTokens === 0 &&
        resolvedCost === undefined
      ) {
        return undefined
      }
      return {
        uncachedInputTokens,
        cachedReadTokens,
        cachedWriteTokens,
        outputTokens,
        reasoningTokens,
        reasoningIncludedInOutput,
        ...(stepCount > 0 ? { stepCount } : {}),
        ...(resolvedCost !== undefined ? { costUsd: resolvedCost } : {}),
        accounting: 'turn_cumulative',
      }
    },
  }
}

export function normalizeAcpTurnSpend(value: unknown): AcpTurnSpend | undefined {
  const rec = asRecord(value)
  if (!rec) return undefined
  const accounting =
    rec.accounting === 'turn_cumulative' || rec.accounting === 'snapshot'
      ? rec.accounting
      : undefined
  if (!accounting) return undefined
  const uncachedInputTokens = nonNegInt(rec.uncachedInputTokens)
  const cachedReadTokens = nonNegInt(rec.cachedReadTokens)
  const cachedWriteTokens = nonNegInt(rec.cachedWriteTokens)
  const outputTokens = nonNegInt(rec.outputTokens)
  const reasoningTokens = nonNegInt(rec.reasoningTokens)
  const stepCount = nonNegInt(rec.stepCount)
  const costUsd =
    typeof rec.costUsd === 'number' && Number.isFinite(rec.costUsd) && rec.costUsd > 0
      ? rec.costUsd
      : undefined
  if (
    uncachedInputTokens === 0 &&
    cachedReadTokens === 0 &&
    cachedWriteTokens === 0 &&
    outputTokens === 0 &&
    reasoningTokens === 0 &&
    costUsd === undefined
  ) {
    return undefined
  }
  return {
    uncachedInputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    outputTokens,
    reasoningTokens,
    reasoningIncludedInOutput: rec.reasoningIncludedInOutput === true,
    ...(stepCount > 0 ? { stepCount } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    accounting,
  }
}
