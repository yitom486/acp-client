import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { AcpConfigOption, AcpConfigOptionValue, AcpSessionModes } from '../../../domain/contracts'
import {
  createTurnSpendAccumulator,
  normalizeCodexRawUsage,
  resolveCodexUsageDelta,
  type AcpTurnSpend,
  type CodexRawUsage,
  type TurnSpendAccumulator,
} from '../../../domain/session/token-usage'
import {
  ACP_SDK_REQUEST_TIMEOUT_MS,
  SdkRequestTimeoutError,
  type AgentInitializeResponse,
  type AgentRpcEndpoint,
  type AgentTransportConnection,
  type AgentTransportHandlers,
  type AgentTransportPort,
  type SdkRequestActivityController,
  type SdkRequestActivityOptions,
} from '../../../ports'
import { JsonRpcResponseError, NdjsonJsonRpcPeer } from './ndjson-jsonrpc-peer'
import { createSdkRequestActivityController } from './sdk-client'

const CODEX_APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'applyPatchApproval',
  'execCommandApproval',
])

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function readNamedValues(value: unknown): Record<string, string> {
  if (!Array.isArray(value)) return {}
  return Object.fromEntries(value.flatMap((entry) => {
    const row = asRecord(entry)
    return typeof row?.name === 'string' && typeof row.value === 'string' ? [[row.name, row.value]] : []
  }))
}

function legacyHistory(error: unknown): boolean {
  return error instanceof JsonRpcResponseError && (
    error.code === -32601 || /only supports paginated threads|(?:legacy|unpaginated) thread/i.test(error.message)
  )
}

const CODEX_DEFAULT_SERVICE_TIER = 'default'

type CodexPermissionModeId = 'read-only' | 'auto' | 'full-access'
type CodexCollaborationModeId = 'default' | 'plan'

const CODEX_PERMISSION_MODES: ReadonlyArray<{
  id: CodexPermissionModeId
  name: string
  description: string
}> = [
  {
    id: 'read-only',
    name: 'Read Only',
    description: 'Read-only sandbox; asks before commands or edits',
  },
  {
    id: 'auto',
    name: 'Auto',
    description: 'Workspace write sandbox with approval prompts as needed',
  },
  {
    id: 'full-access',
    name: 'Full Access',
    description: 'Full host access without approval prompts',
  },
]

const CODEX_COLLABORATION_MODES: ReadonlyArray<{
  value: CodexCollaborationModeId
  name: string
  description: string
}> = [
  {
    value: 'default',
    name: 'Code',
    description: 'Standard execution mode',
  },
  {
    value: 'plan',
    name: 'Plan',
    description: 'Draft a step-by-step plan before making changes',
  },
]

interface CodexServiceTierEntry {
  id: string
  name: string
  description?: string
}

interface CodexModelEntry {
  id: string
  name: string
  efforts: string[]
  defaultEffort?: string
  serviceTiers?: CodexServiceTierEntry[]
  inputModalities?: string[]
  catalogId?: string
  isDefault?: boolean
}

interface CodexSessionState {
  cwd?: string
  model?: string
  effort?: string
  serviceTier?: string
  serviceTierExplicit?: boolean
  reportedServiceTier?: string
  permissionMode: CodexPermissionModeId
  permissionModeExplicit?: boolean
  collaborationMode: CodexCollaborationModeId
  collaborationModeExplicit?: boolean
}

function isCodexPermissionMode(value: unknown): value is CodexPermissionModeId {
  return value === 'read-only' || value === 'auto' || value === 'full-access'
}

function isFastServiceTier(tier: Pick<CodexServiceTierEntry, 'id' | 'name'>): boolean {
  const id = tier.id.toLowerCase()
  const name = tier.name.toLowerCase()
  return name === 'fast' || id === 'fast' || id === 'priority'
}

function findFastServiceTier(model: CodexModelEntry | undefined): CodexServiceTierEntry | undefined {
  return model?.serviceTiers?.find(isFastServiceTier)
}

function parseCodexServiceTiers(rec: Record<string, unknown>): CodexServiceTierEntry[] | undefined {
  if (Array.isArray(rec.serviceTiers) && rec.serviceTiers.length > 0) {
    const out: CodexServiceTierEntry[] = []
    for (const entry of rec.serviceTiers) {
      const tier = asRecord(entry)
      const id = asString(tier?.id)
      const name = asString(tier?.name)
      const description = asString(tier?.description)
      if (!id || !name || id === CODEX_DEFAULT_SERVICE_TIER) continue
      out.push({ id, name, ...(description ? { description } : {}) })
    }
    return out
  }
  if (Array.isArray(rec.additionalSpeedTiers) && rec.additionalSpeedTiers.length > 0) {
    const out: CodexServiceTierEntry[] = []
    for (const entry of rec.additionalSpeedTiers) {
      const id = asString(entry)
      if (!id || id === CODEX_DEFAULT_SERVICE_TIER) continue
      out.push({ id, name: id.toLowerCase() === 'fast' ? 'Fast' : id })
    }
    return out
  }
  return Array.isArray(rec.serviceTiers) || Array.isArray(rec.additionalSpeedTiers) ? [] : undefined
}

function parseCodexModelList(result: unknown): CodexModelEntry[] {
  const data = asRecord(result)?.data
  if (!Array.isArray(data)) return []
  const models: CodexModelEntry[] = []
  for (const row of data) {
    const rec = asRecord(row)
    if (!rec) continue
    const id = asString(rec.model) ?? asString(rec.id)
    if (!id) continue
    const name = asString(rec.displayName) ?? asString(rec.name) ?? id
    const rawEfforts = Array.isArray(rec.supportedReasoningEfforts)
      ? rec.supportedReasoningEfforts
      : []
    const efforts = rawEfforts
      .map((entry) => {
        if (typeof entry === 'string') return entry
        const eRec = asRecord(entry)
        return asString(eRec?.reasoningEffort) ?? asString(eRec?.value)
      })
      .filter((v): v is string => Boolean(v))
    const defaultEffort = asString(rec.defaultReasoningEffort)
    const serviceTiers = parseCodexServiceTiers(rec)
    const inputModalities = Array.isArray(rec.inputModalities)
      ? rec.inputModalities.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
        .map(m => m.trim().toLowerCase())
      : undefined
    models.push({
      id,
      name,
      efforts,
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(serviceTiers !== undefined ? { serviceTiers } : {}),
      ...(inputModalities && inputModalities.length > 0 ? { inputModalities } : {}),
      ...(asString(rec.id) ? { catalogId: asString(rec.id) } : {}),
      isDefault: rec.isDefault === true,
    })
  }
  return models
}

function inferCodexPermissionMode(source: Record<string, unknown> | undefined): CodexPermissionModeId {
  if (!source) return 'auto'
  const approvalPolicy = asString(source.approvalPolicy)
  const sandbox = asRecord(source.sandboxPolicy) ?? asRecord(source.sandbox)
  const sandboxType = asString(sandbox?.type) ?? asString(source.sandbox)
  if (
    approvalPolicy === 'never' &&
    (sandboxType === 'dangerFullAccess' || sandboxType === 'danger-full-access')
  ) {
    return 'full-access'
  }
  if (sandboxType === 'readOnly' || sandboxType === 'read-only') {
    return 'read-only'
  }
  return 'auto'
}

function resolveCodexTurnPermission(
  mode: CodexPermissionModeId,
  cwd?: string,
): Record<string, unknown> {
  if (mode === 'full-access') {
    return {
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    }
  }
  if (mode === 'read-only') {
    return {
      approvalPolicy: 'on-request',
      sandboxPolicy: { type: 'readOnly' },
    }
  }
  return {
    approvalPolicy: 'on-request',
    sandboxPolicy: {
      type: 'workspaceWrite',
      ...(cwd ? { writableRoots: [cwd] } : {}),
      networkAccess: false,
    },
  }
}

function buildCodexModes(currentModeId: CodexPermissionModeId): AcpSessionModes {
  return {
    currentModeId,
    availableModes: CODEX_PERMISSION_MODES.map((m) => ({
      id: m.id,
      name: m.name,
      description: m.description,
    })),
  }
}

function resolveEffectiveServiceTier(
  state: CodexSessionState | undefined,
  activeEntry: CodexModelEntry | undefined,
): string {
  const tier = state?.serviceTier
  if (!tier || tier === CODEX_DEFAULT_SERVICE_TIER) return CODEX_DEFAULT_SERVICE_TIER
  if (activeEntry?.serviceTiers) {
    if (activeEntry.serviceTiers.some((t) => t.id === tier)) return tier
    if (tier === state?.reportedServiceTier) return tier
    return CODEX_DEFAULT_SERVICE_TIER
  }
  return tier
}

function buildCodexConfigOptions(
  models: readonly CodexModelEntry[],
  state?: CodexSessionState,
): AcpConfigOption[] {
  const out: AcpConfigOption[] = []
  const resolvedModel =
    state?.model ??
    models.find((m) => m.isDefault)?.id ??
    models[0]?.id

  if (models.length > 0 || resolvedModel) {
    const values: AcpConfigOptionValue[] = models.map((m) => ({ value: m.id, name: m.name }))
    out.push({
      configId: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      ...(resolvedModel ? { currentValue: resolvedModel } : {}),
      ...(values.length > 0 ? { options: values } : {}),
    })
  }

  const activeEntry = models.find((m) => m.id === resolvedModel)
  const efforts = activeEntry?.efforts ?? []
  const resolvedEffort =
    state?.effort && (efforts.length === 0 || efforts.includes(state.effort))
      ? state.effort
      : activeEntry?.defaultEffort ?? state?.effort
  if (efforts.length > 0 || resolvedEffort) {
    out.push({
      configId: 'effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      ...(resolvedEffort ? { currentValue: resolvedEffort } : {}),
      ...(efforts.length > 0
        ? { options: efforts.map((e) => ({ value: e, name: e })) }
        : {}),
    })
  }

  const tiers = activeEntry?.serviceTiers ?? []
  const resolvedTier = resolveEffectiveServiceTier(state, activeEntry)
  const fastTier = findFastServiceTier(activeEntry)
  const nonFastTiers = tiers.filter((t) => !isFastServiceTier(t))
  if (tiers.length > 0) {
    if (fastTier && nonFastTiers.length === 0) {
      out.push({
        configId: 'fast',
        name: 'Fast',
        ...(fastTier.description ? { description: fastTier.description } : {}),
        type: 'boolean',
        currentValue: resolvedTier === fastTier.id,
      })
    } else {
      const options: AcpConfigOptionValue[] = [
        { value: CODEX_DEFAULT_SERVICE_TIER, name: 'Standard' },
        ...tiers.map((t) => ({
          value: t.id,
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
        })),
      ]
      if (
        resolvedTier !== CODEX_DEFAULT_SERVICE_TIER &&
        !options.some((o) => o.value === resolvedTier)
      ) {
        options.push({ value: resolvedTier, name: resolvedTier })
      }
      out.push({
        configId: 'service_tier',
        name: 'Speed',
        category: 'other',
        type: 'select',
        currentValue: resolvedTier,
        options,
      })
    }
  }

  out.push({
    configId: 'collaboration_mode',
    name: 'Collaboration',
    category: 'other',
    type: 'select',
    currentValue: state?.collaborationMode ?? 'default',
    options: CODEX_COLLABORATION_MODES.map((m) => ({
      value: m.value,
      name: m.name,
      description: m.description,
    })),
  })

  return out
}

function translatePromptBlocksToCodexInput(params: Record<string, unknown>): Record<string, unknown>[] {
  const prompt = params.prompt
  if (!Array.isArray(prompt)) return []
  const input: Record<string, unknown>[] = []
  for (const block of prompt) {
    const rec = asRecord(block)
    if (!rec) continue
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.length > 0) {
      input.push({ type: 'text', text: rec.text })
    } else if (rec.type === 'image' && typeof rec.data === 'string' && typeof rec.mimeType === 'string') {
      input.push({ type: 'image', url: `data:${rec.mimeType};base64,${rec.data}` })
    } else if (rec.type === 'audio' && typeof rec.data === 'string' && typeof rec.mimeType === 'string') {
      input.push({ type: 'audio', url: `data:${rec.mimeType};base64,${rec.data}` })
    } else if (rec.type === 'resource' && asRecord(rec.resource)?.text) {
      const resource = asRecord(rec.resource)!
      input.push({ type: 'text', text: String(resource.text) })
    }
  }
  return input
}

function mapCodexTurnStopReason(status: unknown): string {
  switch (status) {
    case 'completed':
      return 'end_turn'
    case 'interrupted':
    case 'cancelled':
      return 'cancelled'
    case 'failed':
      return 'refusal'
    default:
      return 'end_turn'
  }
}

function mapCodexApprovalOptions(params: Record<string, unknown>): Array<Record<string, unknown>> {
  const raw = Array.isArray(params.availableDecisions) ? params.availableDecisions : ['accept', 'decline', 'cancel']
  const mapped: Array<Record<string, unknown>> = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    if (entry === 'accept') {
      mapped.push({ optionId: 'accept', name: 'Approve once', kind: 'allow_once' })
    } else if (entry === 'acceptForSession') {
      mapped.push({ optionId: 'acceptForSession', name: 'Approve for session', kind: 'allow_always' })
    } else if (entry === 'decline') {
      mapped.push({ optionId: 'decline', name: 'Decline', kind: 'reject_once' })
    } else if (entry === 'cancel') {
      mapped.push({ optionId: 'cancel', name: 'Cancel', kind: 'reject_once' })
    }
  }
  if (mapped.length === 0) {
    mapped.push(
      { optionId: 'accept', name: 'Approve once', kind: 'allow_once' },
      { optionId: 'decline', name: 'Decline', kind: 'reject_once' },
    )
  }
  return mapped
}

const INLINE_BINARY_TELEMETRY_THRESHOLD = 1024

function sanitizeInlineBinaryTelemetry(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeInlineBinaryTelemetry(entry, depth + 1))
  }
  const rec = value as Record<string, unknown>
  const mimeType = asString(rec.mimeType) ?? asString(rec.mime_type) ?? 'binary'
  let changed = false
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(rec)) {
    if (
      (key === 'data' || key === 'blob') &&
      typeof entry === 'string' &&
      entry.length > INLINE_BINARY_TELEMETRY_THRESHOLD
    ) {
      out[key] = `[${mimeType} base64 omitted from telemetry: ${entry.length} chars]`
      changed = true
    } else {
      const next = sanitizeInlineBinaryTelemetry(entry, depth + 1)
      if (next !== entry) changed = true
      out[key] = next
    }
  }
  return changed ? out : value
}

function buildCodexToolRawInput(item: Record<string, unknown>, itemType: string): Record<string, unknown> {
  if (itemType === 'mcpToolCall') {
    const out: Record<string, unknown> = {
      type: item.type,
      id: item.id,
      ...(item.server !== undefined ? { server: item.server } : {}),
      ...(item.tool !== undefined ? { tool: item.tool } : {}),
      ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
    }
    return out
  }
  return sanitizeInlineBinaryTelemetry(item) as Record<string, unknown>
}

function mapCodexToolKind(itemType: string): string {
  switch (itemType) {
    case 'commandExecution':
      return 'execute'
    case 'fileChange':
      return 'edit'
    case 'mcpToolCall':
      return 'mcp'
    default:
      return 'other'
  }
}

interface ActiveTurnWaiter {
  threadId: string
  turnId?: string
  cancelRequested?: boolean
  interruptSent?: boolean
  turnSpend: TurnSpendAccumulator
  resolve: (result: { stopReason: string; turn?: unknown }) => void
  reject: (error: Error) => void
  activity?: SdkRequestActivityController
  clearTimers: () => void
}

/**
 * Native `codex app-server` transport implementing `AgentTransportPort`.
 * Translates standard ACP RPC methods & events directly to OpenAI Codex CLI's
 * native JSON-RPC protocol over stdio — zero `bunx` or ACP bridge package required.
 */
export function createCodexAppServerTransport(): AgentTransportPort {
  return {
    acceptsNativeOptions: true,
    connect({ process: managedProcess, handlers, clientInfo }): AgentTransportConnection {
      const child = managedProcess.rawHandle as ChildProcessWithoutNullStreams | undefined
      if (!child) {
        throw new Error('CodexAppServerTransport requires a Node ChildProcess handle')
      }

      let cachedModels: CodexModelEntry[] = []
      const sessionOptions = new Map<string, CodexSessionState>()
      const activeTurns = new Map<string, ActiveTurnWaiter>()
      const threadTokenTotals = new Map<string, CodexRawUsage>()
      const modelAudio = (model?: string) => {
        const entry = model
          ? cachedModels.find(m => m.id === model || m.catalogId === model)
          : cachedModels.find(m => m.isDefault)
        return entry?.inputModalities?.includes('audio')
      }

      const interruptTurn = async (active: ActiveTurnWaiter): Promise<void> => {
        active.cancelRequested = true
        if (!active.turnId || active.interruptSent) return
        active.interruptSent = true
        try {
          await peer.request('turn/interrupt', { threadId: active.threadId, turnId: active.turnId }, { timeoutMs: 5_000 })
        } catch (error) {
          active.interruptSent = false
          throw error
        }
      }

      const emitUpdate = (sessionId: string, update: Record<string, unknown>) => {
        handlers.onActivity?.(sessionId)
        handlers.onSessionUpdate({ sessionId, update })
      }

      const handleNotification = (method: string, params: Record<string, unknown>) => {
        const threadId = asString(params.threadId) ?? asString(asRecord(params.thread)?.id)
        if (method === 'serverRequest/resolved' &&
            (typeof params.requestId === 'number' || typeof params.requestId === 'string')) {
          peer.cancelIncomingRequest(params.requestId)
        }
        try {
          handlers.onNativeNotification?.({ method, params, ...(threadId ? { sessionId: threadId } : {}) })
        } catch {
          // Observers must not prevent the transport from settling turns.
        }
        if (!threadId) return

        const active = activeTurns.get(threadId)
        active?.activity?.touch()

        if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
          emitUpdate(threadId, {
            sessionUpdate: 'thread_goal',
            state: method === 'thread/goal/cleared' ? 'cleared' : 'set',
            goal: params.goal,
          })
          return
        }
        if (method === 'item/agentMessage/delta') {
          const delta = typeof params.delta === 'string' ? params.delta : undefined
          const itemId = asString(params.itemId)
          if (delta) {
            emitUpdate(threadId, {
              sessionUpdate: 'agent_message_chunk',
              ...(itemId ? { messageId: itemId } : {}),
              content: { type: 'text', text: delta },
            })
          }
          return
        }

        if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
          const delta = typeof params.delta === 'string' ? params.delta : undefined
          const itemId = asString(params.itemId)
          if (delta) {
            emitUpdate(threadId, {
              sessionUpdate: 'agent_thought_chunk',
              ...(itemId ? { messageId: itemId } : {}),
              content: { type: 'text', text: delta },
            })
          }
          return
        }

        if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
          const itemId = asString(params.itemId)
          const delta = typeof params.delta === 'string' ? params.delta : undefined
          if (itemId && delta) {
            emitUpdate(threadId, {
              sessionUpdate: 'tool_call_update',
              toolCallId: itemId,
              status: 'in_progress',
              rawOutput: { delta },
            })
          }
          return
        }

        if (method === 'item/plan/delta' || method === 'turn/plan/updated') {
          emitUpdate(threadId, {
            sessionUpdate: 'plan',
            ...params,
          })
          return
        }

        if (method === 'thread/tokenUsage/updated') {
          const usage = asRecord(params.tokenUsage) ?? asRecord(params.usage) ?? params
          const totalUsage = normalizeCodexRawUsage(usage.total)
          const lastUsage = normalizeCodexRawUsage(usage.last)
          const fallbackUsage = !totalUsage && !lastUsage ? normalizeCodexRawUsage(usage) : null
          const last = asRecord(usage.last) ?? asRecord(usage.total) ?? usage
          const total =
            typeof last.totalTokens === 'number'
              ? last.totalTokens
              : typeof last.total_tokens === 'number'
                ? last.total_tokens
                : undefined
          const rawInputTokens =
            typeof last.inputTokens === 'number'
              ? last.inputTokens
              : typeof last.input_tokens === 'number'
                ? last.input_tokens
                : undefined
          const outputTokens =
            typeof last.outputTokens === 'number'
              ? last.outputTokens
              : typeof last.output_tokens === 'number'
                ? last.output_tokens
                : undefined
          const cachedReadTokens =
            typeof last.cachedInputTokens === 'number'
              ? last.cachedInputTokens
              : typeof last.cached_input_tokens === 'number'
                ? last.cached_input_tokens
                : typeof last.cachedReadTokens === 'number'
                  ? last.cachedReadTokens
                  : undefined
          const reasoningTokens =
            typeof last.reasoningOutputTokens === 'number'
              ? last.reasoningOutputTokens
              : typeof last.reasoning_output_tokens === 'number'
                ? last.reasoning_output_tokens
                : undefined
          // OpenAI / Codex Responses API `inputTokens` already includes `cachedInputTokens`.
          // Expose `promptTokens` as the full prompt total and normalize `inputTokens` to
          // uncached input so every transport shares one invariant with Claude & Pi.
          const promptTokens = rawInputTokens
          const inputTokens =
            rawInputTokens !== undefined
              ? Math.max(0, rawInputTokens - (cachedReadTokens ?? 0))
              : undefined
          const maxTokens =
            typeof usage.modelContextWindow === 'number'
              ? usage.modelContextWindow
              : typeof usage.contextWindow === 'number'
                ? usage.contextWindow
                : undefined
          const usedTokens =
            total ?? (rawInputTokens !== undefined ? rawInputTokens + (outputTokens ?? 0) : undefined)

          const prevTotals = threadTokenTotals.get(threadId) ?? null
          const resolution = resolveCodexUsageDelta(
            totalUsage,
            lastUsage ?? fallbackUsage,
            prevTotals,
          )
          let turnSpend: AcpTurnSpend | undefined
          if (resolution) {
            if (resolution.nextTotals) {
              threadTokenTotals.set(threadId, resolution.nextTotals)
            }
            if (resolution.kind === 'event') {
              const clampedCache = Math.min(
                resolution.delta.cachedInputTokens,
                resolution.delta.inputTokens,
              )
              const stepSpend = {
                uncachedInputTokens: Math.max(0, resolution.delta.inputTokens - clampedCache),
                cachedReadTokens: clampedCache,
                outputTokens: resolution.delta.outputTokens,
                reasoningTokens: resolution.delta.reasoningOutputTokens,
              }
              if (active) {
                active.turnSpend.addStep(stepSpend)
                turnSpend = active.turnSpend.snapshot()
              } else {
                const single = createTurnSpendAccumulator(true)
                single.addStep(stepSpend)
                turnSpend = single.snapshot()
              }
            } else if (active) {
              turnSpend = active.turnSpend.snapshot()
            }
          } else if (active) {
            turnSpend = active.turnSpend.snapshot()
          }

          if (usedTokens !== undefined || maxTokens !== undefined || turnSpend !== undefined) {
            emitUpdate(threadId, {
              sessionUpdate: 'context_usage',
              ...(usedTokens !== undefined ? { usedTokens } : {}),
              ...(maxTokens !== undefined ? { maxTokens } : {}),
              ...(promptTokens !== undefined ? { promptTokens } : {}),
              ...(inputTokens !== undefined ? { inputTokens } : {}),
              ...(outputTokens !== undefined ? { outputTokens } : {}),
              ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
              ...(reasoningTokens !== undefined ? { reasoningTokens, reasoningIncludedInOutput: true } : {}),
              ...(turnSpend?.stepCount !== undefined ? { stepCount: turnSpend.stepCount } : {}),
              ...(turnSpend ? { turnSpend } : {}),
            })
          }
          return
        }

        if (method === 'account/rateLimits/updated') {
          const msg = asString(params.message) ?? asString(asRecord(params.rateLimits)?.message)
          if (msg) {
            emitUpdate(threadId, {
              sessionUpdate: 'provider_notice',
              kind: 'quota',
              message: msg,
            })
          }
          return
        }

        if (method === 'thread/compacted') {
          const summaryText = asString(params.summary) ?? asString(params.message) ?? 'Context compaction completed.'
          emitUpdate(threadId, {
            sessionUpdate: 'compaction_update',
            status: 'completed',
            summaryText,
          })
          return
        }

        if (method === 'item/started' || method === 'item/completed') {
          const item = asRecord(params.item)
          const itemType = asString(item?.type)
          const itemId = asString(item?.id)
          if (!item || !itemType || !itemId) return
          if (itemType === 'contextCompaction') {
            const isStarted = method === 'item/started'
            const failed = !isStarted && (item.status === 'failed' || Boolean(item.error))
            const errMsg = asString(asRecord(item.error)?.message) ?? asString(item.error)
            const summaryText = asString(item.summary) ?? asString(item.text)
            emitUpdate(threadId, {
              sessionUpdate: 'compaction_update',
              compactionId: itemId,
              status: isStarted ? 'in_progress' : failed ? 'failed' : 'completed',
              ...(summaryText ? { summaryText } : {}),
              ...(failed && errMsg ? { error: errMsg } : {}),
            })
            return
          }
          if (itemType === 'agentMessage') {
            const isStarted = method === 'item/started'
            const messagePhase = asString(item.phase)
            const text = typeof item.text === 'string' ? item.text : undefined
            emitUpdate(threadId, {
              sessionUpdate: 'agent_message_item',
              messageId: itemId,
              phase: isStarted ? 'started' : 'completed',
              ...(messagePhase ? { messagePhase } : {}),
              ...(text !== undefined ? { text } : {}),
            })
            return
          }
          if (itemType === 'userMessage' || itemType === 'reasoning') {
            return
          }
          const isStarted = method === 'item/started'
          const title =
            asString(item.command) ??
            asString(item.tool) ??
            asString(item.name) ??
            itemType
          emitUpdate(threadId, {
            sessionUpdate: isStarted ? 'tool_call' : 'tool_call_update',
            toolCallId: itemId,
            title,
            kind: mapCodexToolKind(itemType),
            status: isStarted
              ? 'in_progress'
              : item.status === 'failed' || item.error
                ? 'failed'
                : 'completed',
            rawInput: buildCodexToolRawInput(item, itemType),
            ...(isStarted ? {} : { rawOutput: sanitizeInlineBinaryTelemetry(item) }),
          })
          if (itemType === 'collabAgentToolCall') {
            const label = asString(item.prompt) ?? asString(item.agentNickname) ?? asString(item.tool)
            const state = isStarted
              ? 'running'
              : item.status === 'failed' || item.error
                ? 'failed'
                : 'completed'
            const errMsg = asString(asRecord(item.error)?.message) ?? asString(item.error)
            emitUpdate(threadId, {
              sessionUpdate: 'subagent_update',
              agentId: itemId,
              state,
              ...(label ? { label } : {}),
              ...(errMsg ? { error: errMsg } : {}),
            })
          }
          return
        }

        if (method === 'turn/started') {
          const turnId = asString(asRecord(params.turn)?.id)
          if (active && turnId && !active.turnId) {
            active.turnId = turnId
            if (active.cancelRequested) void interruptTurn(active).catch(() => undefined)
          }
          return
        }

        if (method === 'turn/completed') {
          const turn = asRecord(params.turn)
          if (active && (!active.turnId || asString(turn?.id) === active.turnId)) {
            activeTurns.delete(threadId)
            active.clearTimers()
            active.resolve({
              stopReason: mapCodexTurnStopReason(turn?.status),
              turn,
            })
          }
          return
        }

        if (method === 'error') {
          const errObj = asRecord(params.error)
          const errMessage =
            asString(params.message) ??
            asString(errObj?.message) ??
            'Codex app-server reported an error'
          const rawAdditional =
            asString(params.additionalDetails) ??
            asString(params.detail) ??
            asString(errObj?.additionalDetails) ??
            asString(errObj?.detail)
          const codexErrorInfo =
            asString(params.codexErrorInfo) ??
            asString(errObj?.codexErrorInfo)
          const errDetail =
            rawAdditional ??
            (codexErrorInfo && codexErrorInfo !== 'other' ? codexErrorInfo : undefined)
          if (params.willRetry === true) {
            const attemptMatch = errMessage.match(/(\d+)\s*\/\s*(\d+)/)
            const attempt =
              typeof params.attempt === 'number' && Number.isFinite(params.attempt)
                ? params.attempt
                : attemptMatch
                  ? Number(attemptMatch[1])
                  : undefined
            const maxAttempts =
              typeof params.maxAttempts === 'number' && Number.isFinite(params.maxAttempts)
                ? params.maxAttempts
                : attemptMatch
                  ? Number(attemptMatch[2])
                  : undefined
            emitUpdate(threadId, {
              sessionUpdate: 'provider_notice',
              kind: 'retry',
              message: errMessage,
              ...(errDetail ? { detail: errDetail } : {}),
              willRetry: true,
              retryAction: 'reset_pending_message',
              ...(attempt !== undefined ? { attempt } : {}),
              ...(maxAttempts !== undefined ? { maxAttempts } : {}),
              ...(codexErrorInfo ? { code: codexErrorInfo } : {}),
            })
            return
          }
          if (active) {
            activeTurns.delete(threadId)
            active.clearTimers()
            const fullError =
              errDetail && !errMessage.includes(errDetail)
                ? `${errMessage}: ${errDetail}`
                : errMessage
            active.reject(new Error(fullError))
          }
        }
      }

      const handleServerRequest = async (
        method: string,
        params: Record<string, unknown>,
        context: { id: string | number; signal: AbortSignal },
      ): Promise<unknown> => {
        if (method === 'currentTime/read') return { currentTimeAt: Math.floor(Date.now() / 1000) }
        if (method === 'mcpServer/elicitation/request') {
          const sessionId = asString(params.threadId)
          const mode = asString(params.mode) ?? ''
          const enabled = mode === 'form' ? handlers.hostCapabilities?.elicitation?.form
            : mode === 'url' ? handlers.hostCapabilities?.elicitation?.url : false
          if (enabled && handlers.onElicitation) {
            const resume = handlers.onPauseActivity?.(sessionId)
            try {
              const response = await handlers.onElicitation({
                sessionId, requestId: context.id, mode, message: asString(params.message) ?? '',
                params, signal: context.signal,
              })
              if (!context.signal.aborted) {
                return {
                  action: response.action,
                  content: response.action === 'accept' ? response.content ?? null : null,
                  _meta: response._meta ?? null,
                }
              }
            } finally {
              resume?.()
              handlers.onActivity?.(sessionId)
            }
          } else if (mode !== 'form' && mode !== 'url' && handlers.onNativeRequest) {
            const response = await handlers.onNativeRequest({ method, params, sessionId, requestId: context.id, signal: context.signal })
            if (response !== undefined && !context.signal.aborted) return response
          }
          return { action: 'cancel', content: null, _meta: null }
        }
        if (CODEX_APPROVAL_METHODS.has(method)) {
          const threadId = asString(params.threadId) ?? asString(params.conversationId)
          const itemId = asString(params.itemId) ?? asString(params.callId) ?? String(context.id)
          const title =
            asString(params.command) ?? (Array.isArray(params.command) ? params.command.join(' ') : undefined) ??
            asString(params.reason) ??
            method
          const options = mapCodexApprovalOptions(params)
          const acpParams: Record<string, unknown> = {
            sessionId: threadId,
            toolCall: {
              toolCallId: itemId,
              title,
              kind: method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval' ? 'edit' : 'execute',
              rawInput: params,
            },
            options,
          }
          const resumeActivity = handlers.onPauseActivity?.(threadId)
          const active = threadId ? activeTurns.get(threadId) : undefined
          const resumeTurn = active?.activity?.pause()
          try {
            const outcome = await handlers.onPermission({
              sessionId: threadId,
              params: acpParams,
              signal: context.signal,
            })
            const selected = !context.signal.aborted && outcome.outcome === 'selected' &&
              options.some((option) => option.optionId === outcome.optionId) ? outcome.optionId : undefined
            if (method === 'item/permissions/requestApproval') {
              const approved = selected === 'accept' || selected === 'acceptForSession'
              return { permissions: approved ? asRecord(params.permissions) ?? {} : {}, scope: selected === 'acceptForSession' ? 'session' : 'turn' }
            }
            if (method === 'applyPatchApproval' || method === 'execCommandApproval') {
              if (selected === 'accept') return { decision: 'approved' }
              if (selected === 'acceptForSession') return { decision: 'approved_for_session' }
              if (selected === 'decline') return { decision: { denied: { rejection: 'Declined by host' } } }
              return { decision: 'abort' }
            }
            return { decision: selected ?? 'cancel' }
          } finally {
            resumeTurn?.()
            resumeActivity?.()
            handlers.onActivity?.(threadId)
          }
        }

        if (method === 'item/tool/requestUserInput') {
          const threadId = asString(params.threadId)
          const itemId = asString(params.itemId) ?? String(context.id)
          const questions = Array.isArray(params.questions) ? params.questions : []
          const firstQuestion = asRecord(questions[0])
          const questionId = asString(firstQuestion?.id) ?? 'q1'
          const promptTitle =
            asString(firstQuestion?.question) ??
            asString(firstQuestion?.header) ??
            'Input requested'
          const rawOpts = Array.isArray(firstQuestion?.options) ? firstQuestion.options : []
          const options = rawOpts
            .map((opt, idx) => {
              const oRec = asRecord(opt)
              const label = asString(oRec?.label) ?? asString(oRec?.value)
              if (!label) return null
              return {
                optionId: label,
                name: label,
                kind: idx === 0 ? 'allow_once' : 'allow_once',
                ...(asString(oRec?.description) ? { description: asString(oRec?.description) } : {}),
              }
            })
            .filter(Boolean)
          const resumeActivity = handlers.onPauseActivity?.(threadId)
          const active = threadId ? activeTurns.get(threadId) : undefined
          const resumeTurn = active?.activity?.pause()
          try {
            const outcome = await handlers.onPermission({
              sessionId: threadId,
              params: {
                sessionId: threadId,
                toolCall: {
                  toolCallId: `interaction_${itemId}`,
                  title: promptTitle,
                  kind: 'other',
                  rawInput: params,
                },
                options:
                  options.length > 0
                    ? options
                    : [
                        { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
                        { optionId: 'no', name: 'No', kind: 'reject_once' },
                      ],
              },
              signal: context.signal,
              normalized: { kind: 'question', nonAutoApprovable: true },
            })
            if (outcome.outcome === 'selected') {
              if (outcome.answers && Object.keys(outcome.answers).length > 0) {
                return {
                  answers: Object.fromEntries(
                    Object.entries(outcome.answers).map(([k, v]) => [k, { answers: v }]),
                  ),
                }
              }
              if (outcome.optionId) {
                return { answers: { [questionId]: { answers: [outcome.optionId] } } }
              }
            }
            return { answers: {} }
          } finally {
            resumeTurn?.()
            resumeActivity?.()
            handlers.onActivity?.(threadId)
          }
        }

        const sessionId = asString(params.threadId)
        const resume = handlers.onPauseActivity?.(sessionId)
        try {
          const result = await handlers.onNativeRequest?.({
            method, params, sessionId, requestId: context.id, signal: context.signal,
          })
          if (result !== undefined && !context.signal.aborted) return result
          if (method === 'item/tool/call') {
            return { success: false, contentItems: [{ type: 'inputText', text: 'No host handled this dynamic tool call.' }] }
          }
          throw new JsonRpcResponseError(-32601, `No host handler for Codex request: ${method}`)
        } finally {
          resume?.()
          handlers.onActivity?.(sessionId)
        }
      }

      const peer = new NdjsonJsonRpcPeer(
        child,
        {
          onNotification: handleNotification,
          onRequest: handleServerRequest,
          onClose: (error) => {
            for (const [threadId, waiter] of activeTurns.entries()) {
              activeTurns.delete(threadId)
              waiter.clearTimers()
              waiter.reject(error)
            }
          },
        },
        {
          maxLineBytes: handlers.maxLineBytes,
          onOtherLine: handlers.onDiagnosticLine,
          onOversizedLine: handlers.onOversizedLine,
        },
      )

      const runInitialize = async (timeoutMs?: number): Promise<AgentInitializeResponse> => {
        const rawInit = await peer.request<Record<string, unknown>>(
          'initialize',
          {
            clientInfo: {
              name: clientInfo.name || 'acp-client',
              title: clientInfo.name || 'acp-client',
              version: clientInfo.version || '0.0.0',
            },
            capabilities: {
              experimentalApi: true,
              requestAttestation: false,
            },
          },
          { timeoutMs: timeoutMs ?? ACP_SDK_REQUEST_TIMEOUT_MS },
        )
        peer.notify('initialized')

        // Best-effort model list & account read after handshake.
        const [modelsResult, accountResult] = await Promise.all([
          peer.request('model/list', {}, { timeoutMs: 8_000 }).catch(() => null),
          peer.request('account/read', { refreshToken: false }, { timeoutMs: 8_000 }).catch(() => null),
        ])
        cachedModels = parseCodexModelList(modelsResult)
        const defaultAudio = modelAudio()

        const accountRec = asRecord(accountResult)
        const needsAuth =
          accountRec?.requiresOpenaiAuth === true && !accountRec?.account

        const serverInfo = asRecord(rawInit?.serverInfo) ?? asRecord(rawInit?.agentInfo)
        return {
          protocolVersion: 1,
          authMethods: needsAuth
            ? [{ id: 'chatgpt', name: 'Codex / ChatGPT Sign-in', type: 'terminal' }]
            : [],
          agentInfo: {
            name: asString(serverInfo?.name) ?? 'codex-app-server',
            version: asString(serverInfo?.version) ?? asString(rawInit?.version) ??
              asString(rawInit?.userAgent)?.match(/^[^/]+\/([^\s]+)/)?.[1],
          },
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: {
              resume: {},
              list: {},
              close: {},
              delete: {},
            },
            promptCapabilities: {
              image: true,
              ...(defaultAudio === undefined ? {} : { audio: defaultAudio }),
              embeddedContext: true,
            },
            mcpCapabilities: {
              http: true,
            },
          },
        }
      }

      const openThread = async (
        mode: 'new' | 'resume',
        params: Record<string, unknown>,
        timeoutMs?: number,
      ): Promise<Record<string, unknown>> => {
        const cwd = asString(params.cwd) ?? handlers.getWorkspaceRoot() ?? process.cwd()
        const rpcMethod = mode === 'resume' ? 'thread/resume' : 'thread/start'
        const nativeOptions = asRecord(params.nativeOptions) ?? {}
        const rpcParams: Record<string, unknown> =
          mode === 'resume'
            ? { ...nativeOptions, threadId: asString(params.sessionId), path: undefined, cwd }
            : { threadSource: 'user', historyMode: 'paginated', ...nativeOptions, cwd }
        if (Array.isArray(params.mcpServers) && params.mcpServers.length > 0) {
          const mcpConfig: Record<string, Record<string, unknown>> = Object.create(null)
          for (const entry of params.mcpServers) {
            const s = asRecord(entry)
            const name = asString(s?.name)
            if (!name || !s) continue
            if (asString(s.url)) {
              mcpConfig[name] = {
                url: asString(s.url),
                ...(Array.isArray(s.headers) ? { http_headers: readNamedValues(s.headers) } : {}),
              }
            } else if (asString(s.command)) {
              mcpConfig[name] = {
                command: asString(s.command),
                ...(Array.isArray(s.args) ? { args: s.args } : {}),
                ...(Array.isArray(s.env) ? { env: readNamedValues(s.env) } : {}),
              }
            }
          }
          if (Object.keys(mcpConfig).length > 0) {
            const config = asRecord(rpcParams.config)
            rpcParams.config = { ...config, mcp_servers: { ...asRecord(config?.mcp_servers), ...mcpConfig } }
          }
        }

        const res = asRecord(
          await peer.request(rpcMethod, rpcParams, {
            timeoutMs: timeoutMs ?? ACP_SDK_REQUEST_TIMEOUT_MS,
          }),
        )
        const threadId = asString(asRecord(res?.thread)?.id) ?? asString(res?.threadId)
        if (!threadId) {
          throw new Error(`codex app-server ${rpcMethod} returned no thread id`)
        }
        const model = asString(res?.model) ?? asString(nativeOptions.model)
        const effort = asString(res?.reasoningEffort) ?? asString(res?.effort)
        const reportedServiceTier = asString(res?.serviceTier) ?? asString(nativeOptions.serviceTier)
        const permissionMode = inferCodexPermissionMode(res) !== 'auto'
          ? inferCodexPermissionMode(res)
          : inferCodexPermissionMode(nativeOptions)
        const state: CodexSessionState = {
          cwd,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(reportedServiceTier ? { serviceTier: reportedServiceTier, reportedServiceTier } : {}),
          permissionMode,
          collaborationMode: 'default',
        }
        sessionOptions.set(threadId, state)
        return {
          sessionId: threadId,
          modes: buildCodexModes(state.permissionMode),
          configOptions: buildCodexConfigOptions(cachedModels, state),
        }
      }

      type RequestOptions = Parameters<AgentRpcEndpoint['request']>[2]

      const replayItem = (threadId: string, raw: unknown) => {
        const item = asRecord(raw)
        if (!item) return
        if (item.type === 'agentMessage' && typeof item.text === 'string') {
          emitUpdate(threadId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: item.text } })
        } else if (item.type === 'userMessage') {
          const blocks = Array.isArray(item.content) ? item.content : [{ type: 'text', text: item.text }]
          for (const block of blocks) {
            const content = asRecord(block)
            if (content?.type === 'text' && typeof content.text === 'string') {
              emitUpdate(threadId, { sessionUpdate: 'user_message_chunk', content })
            }
          }
        }
      }

      const replayHistory = async (threadId: string, options?: RequestOptions): Promise<void> => {
        let cursor: string | undefined
        const seen = new Set<string>()
        do {
          let page: Record<string, unknown> | undefined
          try {
            page = asRecord(await peer.request('thread/items/list', { threadId, sortDirection: 'asc', cursor }, options))
            if (!Array.isArray(page?.data)) throw new Error('Codex did not return an item page')
          } catch (error) {
            if (cursor || !legacyHistory(error)) throw error
            const result = asRecord(await peer.request('thread/read', { threadId, includeTurns: true }, options))
            const thread = asRecord(result?.thread) ?? result
            for (const raw of Array.isArray(thread?.turns) ? thread.turns : []) {
              const turn = asRecord(raw)
              for (const item of Array.isArray(turn?.items) ? turn.items : []) replayItem(threadId, item)
            }
            return
          }
          for (const entry of page.data as unknown[]) replayItem(threadId, asRecord(entry)?.item)
          cursor = asString(page.nextCursor)
          if (cursor && seen.has(cursor)) throw new Error('Codex returned a repeated history cursor')
          if (cursor) seen.add(cursor)
        } while (cursor)
      }

      const turnByDistance = async (threadId: string, distance: number, options?: RequestOptions): Promise<string> => {
        let cursor: string | undefined
        let remaining = distance
        const seen = new Set<string>()
        do {
          const page = asRecord(await peer.request('thread/turns/list', {
            threadId, sortDirection: 'desc', itemsView: 'notLoaded', limit: Math.min(remaining, 100), cursor,
          }, options))
          const turns = Array.isArray(page?.data) ? page.data : undefined
          if (!turns) throw new Error('Codex did not return a turn page')
          if (turns.length >= remaining) {
            const id = asString(asRecord(turns[remaining - 1])?.id)
            if (!id) throw new Error('Codex returned a turn without an ID')
            return id
          }
          remaining -= turns.length
          cursor = asString(page?.nextCursor)
          if (cursor && seen.has(cursor)) throw new Error('Codex returned a repeated turn cursor')
          if (cursor) seen.add(cursor)
        } while (cursor)
        throw new JsonRpcResponseError(-32602, 'Thread has fewer turns than requested')
      }

      const runPromptTurn = async (
        params: Record<string, unknown>,
        options?: SdkRequestActivityOptions,
      ): Promise<{ stopReason: string; turn?: unknown }> => {
        const threadId = asString(params.sessionId)
        if (!threadId) throw new Error('session/prompt requires sessionId')
        if (activeTurns.has(threadId)) {
          throw new Error(`Codex thread ${threadId} already has an active turn`)
        }

        const input = translatePromptBlocksToCodexInput(params)
        if (!input.length) throw new JsonRpcResponseError(-32602, 'Codex requires supported prompt content')
        const opts = sessionOptions.get(threadId)

        let idleTimer: ReturnType<typeof setTimeout> | undefined
        let maxTimer: ReturnType<typeof setTimeout> | undefined
        const clearTimers = () => {
          if (idleTimer !== undefined) {
            clearTimeout(idleTimer)
            idleTimer = undefined
          }
          if (maxTimer !== undefined) {
            clearTimeout(maxTimer)
            maxTimer = undefined
          }
        }

        const turnPromise = new Promise<{ stopReason: string; turn?: unknown }>((resolve, reject) => {
          const waiter: ActiveTurnWaiter = {
            threadId,
            turnSpend: createTurnSpendAccumulator(true),
            resolve,
            reject,
            activity: options?.activity,
            clearTimers,
          }
          activeTurns.set(threadId, waiter)

          const triggerTimeout = (kind: 'idle' | 'max_duration', durationMs: number) => {
            if (activeTurns.get(threadId) !== waiter) return
            clearTimers()
            void interruptTurn(waiter).catch(() => undefined)
            reject(new SdkRequestTimeoutError(kind, 'session/prompt', durationMs))
          }

          if (typeof options?.idleTimeoutMs === 'number' && options.idleTimeoutMs > 0) {
            const ms = Math.floor(options.idleTimeoutMs)
            const rearm = () => {
              if (idleTimer !== undefined) clearTimeout(idleTimer)
              idleTimer = setTimeout(() => triggerTimeout('idle', ms), ms)
              idleTimer.unref?.()
            }
            rearm()
            const originalTouch = options.activity?.touch.bind(options.activity)
            const originalPause = options.activity?.pause.bind(options.activity)
            let pausedCount = 0
            waiter.activity = {
              touch() {
                originalTouch?.()
                if (pausedCount === 0 && !waiter.cancelRequested) rearm()
              },
              pause() {
                pausedCount += 1
                if (idleTimer !== undefined) {
                  clearTimeout(idleTimer)
                  idleTimer = undefined
                }
                const releaseOuter = originalPause?.()
                let released = false
                return () => {
                  if (released) return
                  released = true
                  pausedCount = Math.max(0, pausedCount - 1)
                  releaseOuter?.()
                  if (pausedCount === 0 && !waiter.cancelRequested && activeTurns.get(threadId) === waiter) rearm()
                }
              },
            }
          }

          if (typeof options?.maxDurationMs === 'number' && options.maxDurationMs > 0) {
            const ms = Math.floor(options.maxDurationMs)
            maxTimer = setTimeout(() => triggerTimeout('max_duration', ms), ms)
            maxTimer.unref?.()
          }
        })

        const starting = activeTurns.get(threadId)!
        const resolvedModel =
          opts?.model ??
          cachedModels.find((m) => m.isDefault)?.id ??
          cachedModels[0]?.id
        const activeModelEntry = cachedModels.find((m) => m.id === resolvedModel)
        const effectiveServiceTier = opts?.serviceTierExplicit
          ? resolveEffectiveServiceTier(opts, activeModelEntry)
          : undefined
        const turnPayload: Record<string, unknown> = {
          threadId,
          input,
          ...(opts?.model ? { model: opts.model } : {}),
          ...(opts?.effort ? { effort: opts.effort } : {}),
          ...(effectiveServiceTier ? { serviceTier: effectiveServiceTier } : {}),
          ...(opts?.permissionModeExplicit
            ? resolveCodexTurnPermission(opts.permissionMode, opts.cwd)
            : {}),
          ...(opts?.collaborationModeExplicit || opts?.collaborationMode === 'plan'
            ? {
                collaborationMode: {
                  mode: opts.collaborationMode,
                  settings: {
                    ...(resolvedModel ? { model: resolvedModel } : {}),
                    reasoning_effort: opts.effort ?? null,
                    developer_instructions: null,
                  },
                },
              }
            : {}),
        }
        void peer.request('turn/start', turnPayload, { timeoutMs: ACP_SDK_REQUEST_TIMEOUT_MS }).then((response) => {
          const turnId = asString(asRecord(asRecord(response)?.turn)?.id)
          if (activeTurns.get(threadId) === starting && turnId) {
            starting.turnId = turnId
            if (starting.cancelRequested) void interruptTurn(starting).catch(() => undefined)
          }
        }).catch((error: unknown) => {
          if (activeTurns.get(threadId) !== starting) return
          activeTurns.delete(threadId)
          starting.clearTimers()
          starting.reject(error instanceof Error ? error : new Error(String(error)))
        })

        return await turnPromise
      }

      const endpoint: AgentRpcEndpoint = {
        async request<T = unknown>(
          method: string,
          params?: unknown,
          options?: { timeoutMs?: number; cancellationSignal?: AbortSignal },
        ): Promise<T> {
          const rec = asRecord(params) ?? {}
          if (method === 'initialize') {
            return (await runInitialize(options?.timeoutMs)) as T
          }
          if (method === 'session/new') {
            return (await openThread('new', rec, options?.timeoutMs)) as T
          }
          if (method === 'session/resume') {
            return (await openThread('resume', rec, options?.timeoutMs)) as T
          }
          if (method === 'session/load') {
            const opened = await openThread('resume', rec, options?.timeoutMs)
            await replayHistory(String(opened.sessionId), options)
            return opened as T
          }
          if (method === 'session/delete') {
            const threadId = asString(rec.sessionId)
            if (threadId) {
              await peer.request('thread/archive', { threadId }, { timeoutMs: options?.timeoutMs ?? 10_000 })
              sessionOptions.delete(threadId)
            }
            return {} as T
          }
          if (method === 'session/steer') {
            const threadId = asString(rec.sessionId)
            if (!threadId) throw new Error('session/steer requires sessionId')
            const active = activeTurns.get(threadId)
            if (!active?.turnId || active.cancelRequested) {
              throw new JsonRpcResponseError(-32602, 'Codex has no steerable turn in this session')
            }
            const input = translatePromptBlocksToCodexInput(rec)
            if (!input.length) throw new JsonRpcResponseError(-32602, 'Codex requires supported steering content')
            return (await peer.request(
              'turn/steer',
              {
                threadId,
                expectedTurnId: active.turnId,
                input,
              },
              options,
            )) as T
          }
          if (method === 'session/fork') {
            const threadId = asString(rec.sessionId)
            if (!threadId) throw new Error('session/fork requires sessionId')
            const lastTurnId = asString(rec.lastTurnId) ?? asString(rec.upToMessageId)
            const beforeTurnId = asString(rec.beforeTurnId)
            if (lastTurnId && beforeTurnId) throw new JsonRpcResponseError(-32602, 'Specify one fork boundary')
            const forked = asRecord(
              await peer.request(
                'thread/fork',
                {
                  threadId,
                  ...(asString(rec.cwd) ? { cwd: asString(rec.cwd) } : {}),
                  ...(lastTurnId ? { lastTurnId } : {}),
                  ...(beforeTurnId ? { beforeTurnId } : {}),
                },
                options,
              ),
            )
            const forkedId = asString(asRecord(forked?.thread)?.id) ?? asString(forked?.threadId)
            if (!forkedId) throw new Error('codex app-server thread/fork returned no thread id')
            const prevOpts = sessionOptions.get(threadId)
            const model = asString(forked?.model) ?? prevOpts?.model
            const effort = asString(forked?.reasoningEffort) ?? asString(forked?.effort) ?? prevOpts?.effort
            const serviceTier = asString(forked?.serviceTier) ?? prevOpts?.serviceTier
            const nextState: CodexSessionState = {
              cwd: asString(rec.cwd) ?? prevOpts?.cwd,
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
              ...(serviceTier ? { serviceTier } : {}),
              ...(prevOpts?.serviceTierExplicit ? { serviceTierExplicit: true } : {}),
              ...(prevOpts?.reportedServiceTier ? { reportedServiceTier: prevOpts.reportedServiceTier } : {}),
              permissionMode: prevOpts?.permissionMode ?? 'auto',
              ...(prevOpts?.permissionModeExplicit ? { permissionModeExplicit: true } : {}),
              collaborationMode: prevOpts?.collaborationMode ?? 'default',
              ...(prevOpts?.collaborationModeExplicit ? { collaborationModeExplicit: true } : {}),
            }
            sessionOptions.set(forkedId, nextState)
            return {
              sessionId: forkedId,
              modes: buildCodexModes(nextState.permissionMode),
              configOptions: buildCodexConfigOptions(cachedModels, nextState),
            } as T
          }
          if (method === 'session/rewind') {
            const threadId = asString(rec.sessionId)
            if (!threadId) throw new Error('session/rewind requires sessionId')
            const explicitTurnId = asString(rec.beforeTurnId) ?? asString(rec.checkpointId)
            if (explicitTurnId && rec.numTurns !== undefined) {
              throw new JsonRpcResponseError(-32602, 'Specify a rewind boundary or numTurns')
            }
            const numTurns = rec.numTurns ?? 1
            if (typeof numTurns !== 'number' || !Number.isSafeInteger(numTurns) || numTurns < 1) {
              throw new JsonRpcResponseError(-32602, 'numTurns must be a positive integer')
            }
            try {
              const beforeTurnId = explicitTurnId ?? await turnByDistance(threadId, numTurns, options)
              if (rec.dryRun === true) return { threadId, beforeTurnId } as T
              const response = await peer.request<T>('thread/revert', { threadId, beforeTurnId }, options)
              const returnedThread = asString(asRecord(asRecord(response)?.thread)?.id)
              if (returnedThread && returnedThread !== threadId) {
                throw new JsonRpcResponseError(-32603, 'Codex returned another thread after rewind')
              }
              return response
            } catch (error) {
              if (explicitTurnId || !legacyHistory(error)) throw error
              if (rec.dryRun === true) return { threadId, numTurns, legacy: true } as T
              return await peer.request<T>('thread/rollback', { threadId, numTurns }, options)
            }
          }
          if (method === 'logout') return await peer.request<T>('account/logout', undefined, options)
          if (method === 'session/compact') {
            const threadId = asString(rec.sessionId)
            if (!threadId) throw new Error('session/compact requires sessionId')
            return (await peer.request('thread/compact/start', { threadId }, options)) as T
          }
          if (method === 'session/list') {
            const listed = asRecord(
              await peer.request('thread/list', rec, {
                timeoutMs: options?.timeoutMs ?? ACP_SDK_REQUEST_TIMEOUT_MS,
                cancellationSignal: options?.cancellationSignal,
              }),
            )
            const rows = Array.isArray(listed?.data) ? listed.data : []
            const sessions = rows
              .map((entry) => {
                const r = asRecord(entry)
                const id = asString(r?.id) ?? asString(r?.threadId)
                if (!id) return null
                return {
                  sessionId: id,
                  cwd: asString(r?.cwd) ?? handlers.getWorkspaceRoot() ?? '',
                  title: asString(r?.name) ?? asString(r?.title) ?? null,
                  updatedAt: asString(r?.updatedAt) ??
                    (typeof r?.updatedAt === 'number' && Number.isFinite(r.updatedAt)
                      ? new Date(r.updatedAt * 1000).toISOString() : null),
                }
              })
              .filter(Boolean)
            return {
              sessions,
              nextCursor: asString(listed?.nextCursor) ?? null,
            } as T
          }
          if (method === 'session/close') {
            const threadId = asString(rec.sessionId)
            if (threadId) {
              sessionOptions.delete(threadId)
              await peer.request('thread/unsubscribe', { threadId }, { timeoutMs: options?.timeoutMs ?? 5_000 }).catch(() => undefined)
            }
            return {} as T
          }
          if (method === 'session/set_mode') {
            const threadId = asString(rec.sessionId)
            const modeId = asString(rec.modeId)
            if (!threadId || !modeId) {
              throw new JsonRpcResponseError(-32602, 'session/set_mode requires sessionId and modeId')
            }
            if (!isCodexPermissionMode(modeId)) {
              throw new JsonRpcResponseError(-32602, `Unsupported Codex mode: ${modeId}`)
            }
            const prev = sessionOptions.get(threadId) ?? {
              permissionMode: 'auto' as CodexPermissionModeId,
              collaborationMode: 'default' as CodexCollaborationModeId,
            }
            sessionOptions.set(threadId, {
              ...prev,
              permissionMode: modeId,
              permissionModeExplicit: true,
            })
            emitUpdate(threadId, { sessionUpdate: 'current_mode_update', currentModeId: modeId })
            return {} as T
          }
          if (method === 'session/set_config_option') {
            const threadId = asString(rec.sessionId)
            const configId = asString(rec.configId)
            const rawValue = rec.value
            const strValue = typeof rawValue === 'string' ? rawValue : undefined
            const boolValue =
              typeof rawValue === 'boolean'
                ? rawValue
                : strValue === 'true'
                  ? true
                  : strValue === 'false'
                    ? false
                    : undefined
            if (threadId && configId && (strValue !== undefined || boolValue !== undefined)) {
              const prev: CodexSessionState = sessionOptions.get(threadId) ?? {
                permissionMode: 'auto',
                collaborationMode: 'default',
              }
              let next: CodexSessionState = prev
              if (configId === 'model' && strValue) {
                const targetModel = cachedModels.find((m) => m.id === strValue)
                let nextEffort = prev.effort
                if (targetModel && targetModel.efforts.length > 0 && (!nextEffort || !targetModel.efforts.includes(nextEffort))) {
                  nextEffort = targetModel.defaultEffort ?? targetModel.efforts[0]
                }
                let nextServiceTier = prev.serviceTier
                if (nextServiceTier && nextServiceTier !== CODEX_DEFAULT_SERVICE_TIER && targetModel?.serviceTiers) {
                  if (!targetModel.serviceTiers.some((t) => t.id === nextServiceTier)) {
                    const targetFast = findFastServiceTier(targetModel)
                    const wasFast = nextServiceTier.toLowerCase() === 'fast' || nextServiceTier.toLowerCase() === 'priority'
                    nextServiceTier = wasFast && targetFast ? targetFast.id : CODEX_DEFAULT_SERVICE_TIER
                  }
                }
                next = {
                  ...prev,
                  model: strValue,
                  ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
                  ...(nextServiceTier !== undefined ? { serviceTier: nextServiceTier } : {}),
                }
              } else if (configId === 'effort' && strValue) {
                next = { ...prev, effort: strValue }
              } else if (configId === 'fast' && boolValue !== undefined) {
                const activeModel = cachedModels.find(
                  (m) => m.id === (prev.model ?? cachedModels.find((entry) => entry.isDefault)?.id ?? cachedModels[0]?.id),
                )
                const fastTierId = findFastServiceTier(activeModel)?.id ?? 'fast'
                next = {
                  ...prev,
                  serviceTier: boolValue ? fastTierId : CODEX_DEFAULT_SERVICE_TIER,
                  serviceTierExplicit: true,
                }
              } else if (configId === 'service_tier' && strValue) {
                next = {
                  ...prev,
                  serviceTier: strValue,
                  serviceTierExplicit: true,
                }
              } else if (configId === 'collaboration_mode' && (strValue === 'default' || strValue === 'plan')) {
                next = {
                  ...prev,
                  collaborationMode: strValue,
                  collaborationModeExplicit: true,
                }
              }
              sessionOptions.set(threadId, next)
              const configOptions = buildCodexConfigOptions(cachedModels, next)
              emitUpdate(threadId, { sessionUpdate: 'config_option_update', configOptions })
              return { configOptions } as T
            }
            return { configOptions: [] } as T
          }
          if (method === 'session/prompt') {
            return (await runPromptTurn(rec)) as T
          }
          // Pass through any native codex app-server RPC (e.g. thread/fork, thread/revert, account/rateLimits/read).
          return await peer.request<T>(method, params, options)
        },

        async requestWithActivity<T = unknown>(
          method: string,
          params: unknown,
          options?: SdkRequestActivityOptions,
        ): Promise<T> {
          if (method === 'session/prompt') {
            return (await runPromptTurn(asRecord(params) ?? {}, options)) as T
          }
          return await this.request<T>(method, params, {
            timeoutMs: options?.maxDurationMs || options?.idleTimeoutMs || ACP_SDK_REQUEST_TIMEOUT_MS,
          })
        },

        async notify(method: string, params?: unknown): Promise<void> {
          if (method === 'session/cancel') {
            const threadId = asString(asRecord(params)?.sessionId)
            const active = threadId ? activeTurns.get(threadId) : undefined
            if (active) await interruptTurn(active)
            return
          }
          peer.notify(method, params)
        },

        async closeSessions(sessionIds: Iterable<string>, timeoutMs = 2000): Promise<string[]> {
          const failed: string[] = []
          await Promise.all(
            [...new Set(sessionIds)].map(async (sessionId) => {
              sessionOptions.delete(sessionId)
              try {
                await peer.request('thread/unsubscribe', { threadId: sessionId }, { timeoutMs })
              } catch {
                failed.push(sessionId)
              }
            }),
          )
          return failed
        },

        createActivityController: createSdkRequestActivityController,
      }

      return {
        endpoint,
        rawAgent: peer,
        audioInputFor(sessionId) {
          if (sessionId && !sessionOptions.has(sessionId)) return 'unknown'
          const state = sessionId ? sessionOptions.get(sessionId)
            : sessionOptions.size === 1 ? sessionOptions.values().next().value : undefined
          if ((!sessionId && sessionOptions.size > 1) || (state && !state.model)) return 'unknown'
          const audio = modelAudio(state?.model)
          return audio === undefined ? 'unknown' : audio ? 'supported' : 'unsupported'
        },
        releaseSession(sessionId) {
          sessionOptions.delete(sessionId)
        },
        close() {
          peer.dispose()
        },
      }
    },
  }
}
