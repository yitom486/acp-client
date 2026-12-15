import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import type { AcpConfigOption, AcpConfigOptionValue, AcpSessionModes } from '../../../domain/contracts'
import {
  createTurnSpendAccumulator,
  type AcpTurnSpend,
  type TurnSpendAccumulator,
} from '../../../domain/session/token-usage'
import {
  ACP_SDK_REQUEST_TIMEOUT_MS,
  SdkRequestTimeoutError,
  type AgentInitializeResponse,
  type AgentRpcEndpoint,
  type AgentTransportConnection,
  type AgentTransportPort,
  type SdkRequestActivityController,
  type SdkRequestActivityOptions,
} from '../../../ports'
import {
  deleteClaudeDiskSession,
  listClaudeDiskSessions,
  readClaudeTranscriptMessages,
} from './claude-transcript-store'
import { NdjsonGuardTransform } from './ndjson-guard-transform'
import { createSdkRequestActivityController } from './sdk-client'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

interface PendingControlCall {
  resolve: (value: Record<string, unknown>) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

interface ActiveTurnState {
  sessionId: string
  streamedTextInTurn: boolean
  streamedThoughtInTurn: boolean
  emittedToolIds: Set<string>
  seenMessageIds: Set<string>
  stepSpend: TurnSpendAccumulator
  /** Latest top-level assistant message's single-step context window usage (avoids multi-tool result.usage inflation). */
  lastAssistantContextTokens?: number
  /** Single-step prompt/cache token breakdown from the same latest top-level assistant message. */
  lastAssistantPromptTokens?: number
  lastAssistantCacheReadTokens?: number
  lastAssistantCacheWriteTokens?: number
  resolve: (result: { stopReason: string; result?: unknown }) => void
  reject: (error: Error) => void
  activity?: SdkRequestActivityController
  clearTimers: () => void
}

export function parseClaudeModels(raw: unknown): AcpConfigOptionValue[] {
  if (!Array.isArray(raw)) return []
  const out: AcpConfigOptionValue[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ value: item.trim(), name: item.trim() })
      continue
    }
    const rec = asRecord(item)
    if (!rec) continue
    const value = asString(rec.value) ?? asString(rec.id) ?? asString(rec.model)
    if (!value) continue
    const name = asString(rec.displayName) ?? asString(rec.name) ?? value
    const description = asString(rec.description)
    out.push({ value, name, ...(description ? { description } : {}) })
  }
  return out
}

const CLAUDE_MAX_QUEUED_WRITE_BYTES = 16 * 1024 * 1024

export const CLAUDE_EFFORT_THINKING_TOKENS: Readonly<Record<string, number>> = {
  off: 0,
  low: 4_000,
  medium: 10_000,
  high: 32_000,
  max: 64_000,
}

export const CLAUDE_PERMISSION_MODES: ReadonlyArray<{
  id: string
  name: string
  description: string
}> = [
  {
    id: 'default',
    name: 'Default',
    description: 'Ask before running commands or editing files',
  },
  {
    id: 'acceptEdits',
    name: 'Accept Edits',
    description: 'Auto-approve file edits; ask before running commands',
  },
  {
    id: 'plan',
    name: 'Plan',
    description: 'Read-only planning mode; draft a plan before acting',
  },
  {
    id: 'bypassPermissions',
    name: 'Full Access',
    description: 'Bypass permission prompts when permitted by Claude CLI',
  },
]

export function buildClaudeModes(currentModeId?: string): AcpSessionModes {
  const availableModes = CLAUDE_PERMISSION_MODES.map((m) => ({
    id: m.id,
    name: m.name,
    description: m.description,
  }))
  const resolved =
    currentModeId && availableModes.some((m) => m.id === currentModeId)
      ? currentModeId
      : 'default'
  return {
    currentModeId: resolved,
    availableModes,
  }
}

export function parseClaudeCommands(
  raw: unknown,
): Array<{ name: string; description?: string }> {
  if (!Array.isArray(raw)) return []
  const out: Array<{ name: string; description?: string }> = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.push({ name: item.trim() })
      continue
    }
    const rec = asRecord(item)
    const name = asString(rec?.name)
    if (!name) continue
    const description = asString(rec?.description)
    out.push({ name, ...(description ? { description } : {}) })
  }
  return out
}

const CLAUDE_RATE_LIMIT_LABELS: Readonly<Record<string, string>> = {
  five_hour: '5h limit',
  seven_day: 'Weekly limit',
  seven_day_opus: 'Weekly Opus limit',
  seven_day_sonnet: 'Weekly Sonnet limit',
  overage: 'Extra usage',
}

export function formatClaudeRateLimitNotice(
  info: Record<string, unknown> | undefined,
): Record<string, unknown> | null {
  if (!info) return null
  const status = asString(info.status)
  if (status !== 'rejected' && status !== 'allowed_warning') return null
  const limitType = asString(info.rateLimitType)
  const label = (limitType && CLAUDE_RATE_LIMIT_LABELS[limitType]) ?? limitType ?? 'Claude usage'
  const rawReset = typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt) && info.resetsAt > 0
    ? info.resetsAt
    : undefined
  const resetsAtMs = rawReset ? (rawReset > 1e12 ? rawReset : Math.round(rawReset * 1000)) : undefined
  const message =
    status === 'rejected'
      ? `Claude ${label} reached.`
      : `Claude ${label} is nearing its limit.`
  return {
    sessionUpdate: 'provider_notice',
    kind: 'quota',
    message,
    ...(resetsAtMs ? { resetsAt: resetsAtMs } : {}),
  }
}

export function buildClaudeConfigOptions(
  models: readonly AcpConfigOptionValue[],
  currentModel?: string,
  currentEffort?: string,
): AcpConfigOption[] {
  const out: AcpConfigOption[] = []
  if (models.length > 0 || currentModel) {
    out.push({
      configId: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      ...(currentModel ? { currentValue: currentModel } : models[0] ? { currentValue: models[0].value } : {}),
      ...(models.length > 0 ? { options: [...models] } : {}),
    })
  }
  out.push({
    configId: 'effort',
    name: 'Thinking budget',
    category: 'thought_level',
    type: 'select',
    currentValue: currentEffort ?? 'medium',
    options: Object.keys(CLAUDE_EFFORT_THINKING_TOKENS).map((v) => ({ value: v, name: v })),
  })
  return out
}

export function translateMcpServersToClaudeMap(rawServers: unknown): Record<string, Record<string, unknown>> | null {
  if (!Array.isArray(rawServers) || rawServers.length === 0) return null
  const out: Record<string, Record<string, unknown>> = {}
  for (const entry of rawServers) {
    const rec = asRecord(entry)
    const name = asString(rec?.name)
    if (!name || !rec) continue
    if (asString(rec.url)) {
      const headers: Record<string, string> = {}
      if (Array.isArray(rec.headers)) {
        for (const h of rec.headers) {
          const hRec = asRecord(h)
          const k = asString(hRec?.name)
          const v = typeof hRec?.value === 'string' ? hRec.value : undefined
          if (k && v !== undefined) headers[k] = v
        }
      }
      out[name] = {
        type: rec.type === 'sse' ? 'sse' : 'http',
        url: asString(rec.url),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      }
    } else if (asString(rec.command)) {
      const env: Record<string, string> = {}
      if (Array.isArray(rec.env)) {
        for (const e of rec.env) {
          const eRec = asRecord(e)
          const k = asString(eRec?.name)
          const v = typeof eRec?.value === 'string' ? eRec.value : undefined
          if (k && v !== undefined) env[k] = v
        }
      }
      out[name] = {
        type: 'stdio',
        command: asString(rec.command),
        ...(Array.isArray(rec.args) ? { args: rec.args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
      }
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

export function translatePromptToClaudeContent(params: Record<string, unknown>): Record<string, unknown>[] {
  const prompt = params.prompt
  if (!Array.isArray(prompt)) return []
  const content: Record<string, unknown>[] = []
  for (const block of prompt) {
    const rec = asRecord(block)
    if (!rec) continue
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.length > 0) {
      content.push({ type: 'text', text: rec.text })
    } else if (rec.type === 'image' && typeof rec.data === 'string' && typeof rec.mimeType === 'string') {
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: rec.mimeType,
          data: rec.data,
        },
      })
    } else if (rec.type === 'resource' && asRecord(rec.resource)?.text) {
      content.push({ type: 'text', text: String(asRecord(rec.resource)!.text) })
    }
  }
  return content
}

export function mapClaudeResultStopReason(frame: Record<string, unknown>): string {
  const subtype = asString(frame.subtype)
  if (subtype === 'success') return 'end_turn'
  if (subtype === 'error_max_turns') return 'max_turn_requests'
  if (subtype === 'interrupted' || frame.interrupted === true) return 'cancelled'
  return frame.is_error === true ? 'refusal' : 'end_turn'
}

/**
 * Native Claude Code CLI `stream-json` bidirectional transport implementing `AgentTransportPort`.
 * Speaks Claude Code's native `--input-format stream-json --output-format stream-json` control
 * protocol over stdio directly to the host `claude` binary — zero `bunx` or ACP bridge required.
 */
export function createClaudeStreamJsonTransport(): AgentTransportPort {
  return {
    connect({ process: managedProcess, handlers }): AgentTransportConnection {
      const child = managedProcess.rawHandle as ChildProcessWithoutNullStreams | undefined
      if (!child) {
        throw new Error('ClaudeStreamJsonTransport requires a Node ChildProcess handle')
      }

      const pendingControls = new Map<string, PendingControlCall>()
      const inboundControllers = new Map<string, AbortController>()
      let activeSessionId = `claude-${randomUUID()}`
      let currentModel: string | undefined
      let currentEffort: string | undefined
      let currentMode = 'default'
      let supportedModels: AcpConfigOptionValue[] = []
      let initCommands: Array<{ name: string; description?: string }> = []
      let claudeVersion: string | undefined
      let activeTurn: ActiveTurnState | null = null
      let closed = false
      let lineBuffer = ''

      const writeFrame = (frame: Record<string, unknown>): void => {
        if (closed) throw new Error('Claude stream-json transport is closed')
        const payload = `${JSON.stringify(frame)}\n`
        const queued = typeof child.stdin.writableLength === 'number' ? child.stdin.writableLength : 0
        if (queued + Buffer.byteLength(payload, 'utf8') > CLAUDE_MAX_QUEUED_WRITE_BYTES) {
          throw new Error(`Claude stdin write queue exceeded ${CLAUDE_MAX_QUEUED_WRITE_BYTES} bytes`)
        }
        child.stdin.write(payload)
      }

      const emitUpdate = (sessionId: string, update: Record<string, unknown>) => {
        handlers.onActivity?.(sessionId)
        handlers.onSessionUpdate({ sessionId, update })
      }

      const sendControlRequest = (
        request: Record<string, unknown>,
        timeoutMs = ACP_SDK_REQUEST_TIMEOUT_MS,
      ): Promise<Record<string, unknown>> => {
        if (closed) {
          return Promise.reject(new Error('Claude stream-json transport is closed'))
        }
        const requestId = randomBytes(8).toString('hex')
        return new Promise<Record<string, unknown>>((resolve, reject) => {
          const entry: PendingControlCall = { resolve, reject }
          if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
            entry.timer = setTimeout(() => {
              if (!pendingControls.delete(requestId)) return
              reject(
                new Error(
                  `Claude control request timed out after ${timeoutMs}ms: ${String(request.subtype ?? 'unknown')}`,
                ),
              )
            }, Math.floor(timeoutMs))
            entry.timer.unref?.()
          }
          pendingControls.set(requestId, entry)
          try {
            writeFrame({ type: 'control_request', request_id: requestId, request })
          } catch (error) {
            pendingControls.delete(requestId)
            if (entry.timer !== undefined) clearTimeout(entry.timer)
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        })
      }

      const handleInboundControlRequest = async (frame: Record<string, unknown>) => {
        const requestId = asString(frame.request_id)
        const request = asRecord(frame.request)
        if (!requestId || !request) return
        const subtype = asString(request.subtype)
        const controller = new AbortController()
        inboundControllers.set(requestId, controller)

        const replySuccess = (response: Record<string, unknown>) => {
          if (closed || controller.signal.aborted) return
          writeFrame({
            type: 'control_response',
            response: { subtype: 'success', request_id: requestId, response },
          })
        }

        const replyError = (errorMessage: string) => {
          if (closed || controller.signal.aborted) return
          writeFrame({
            type: 'control_response',
            response: { subtype: 'error', request_id: requestId, error: errorMessage },
          })
        }

        try {
          if (subtype === 'can_use_tool') {
            const toolName = asString(request.tool_name) ?? 'tool'
            const toolUseId = asString(request.tool_use_id) ?? requestId
            const input = asRecord(request.input) ?? {}
            const sessionId = activeTurn?.sessionId ?? activeSessionId

            const resumeActivity = handlers.onPauseActivity?.(sessionId)
            const resumeTurn = activeTurn?.activity?.pause()
            try {
              if (toolName === 'AskUserQuestion' && Array.isArray(input.questions) && input.questions.length > 0) {
                const firstQ = asRecord(input.questions[0])
                const questionText = asString(firstQ?.question) ?? 'Question'
                const rawOpts = Array.isArray(firstQ?.options) ? firstQ.options : []
                const options = rawOpts
                  .map((o) => {
                    const oRec = asRecord(o)
                    const label = asString(oRec?.label)
                    if (!label) return null
                    return {
                      optionId: label,
                      name: label,
                      kind: 'allow_once',
                      ...(asString(oRec?.description) ? { description: asString(oRec?.description) } : {}),
                    }
                  })
                  .filter(Boolean)
                const outcome = await handlers.onPermission({
                  sessionId,
                  params: {
                    sessionId,
                    toolCall: {
                      toolCallId: `interaction_${toolUseId}`,
                      name: toolName,
                      title: questionText,
                      kind: 'other',
                      rawInput: input,
                    },
                    options:
                      options.length > 0
                        ? options
                        : [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }],
                  },
                  signal: controller.signal,
                })
                if (outcome.outcome === 'selected') {
                  const formattedAnswers =
                    outcome.answers && Object.keys(outcome.answers).length > 0
                      ? Object.fromEntries(
                          Object.entries(outcome.answers).map(([k, v]) => [k, v.join(', ')]),
                        )
                      : outcome.optionId
                        ? { [questionText]: outcome.optionId }
                        : {}
                  replySuccess({
                    behavior: 'allow',
                    updatedInput: {
                      ...input,
                      answers: formattedAnswers,
                    },
                    toolUseID: toolUseId,
                  })
                } else {
                  replySuccess({
                    behavior: 'deny',
                    message: 'Question dismissed by user',
                    toolUseID: toolUseId,
                  })
                }
                return
              }

              const outcome = await handlers.onPermission({
                sessionId,
                params: {
                  sessionId,
                  toolCall: {
                    toolCallId: toolUseId,
                    name: toolName,
                    title: toolName,
                    kind: toolName.toLowerCase() === 'bash' ? 'execute' : 'other',
                    rawInput: input,
                  },
                  options: [
                    { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
                  ],
                },
                signal: controller.signal,
              })
              if (outcome.outcome === 'selected' && outcome.optionId === 'allow') {
                replySuccess({
                  behavior: 'allow',
                  updatedInput: input,
                  toolUseID: toolUseId,
                })
              } else {
                replySuccess({
                  behavior: 'deny',
                  message: 'Permission denied by user',
                  toolUseID: toolUseId,
                })
              }
            } finally {
              resumeTurn?.()
              resumeActivity?.()
              handlers.onActivity?.(sessionId)
            }
            return
          }

          if (subtype === 'elicitation') {
            replySuccess({ action: 'decline' })
            return
          }

          replyError(`Unsupported Claude control request subtype: ${subtype ?? 'unknown'}`)
        } catch (error) {
          replyError(error instanceof Error ? error.message : String(error))
        } finally {
          inboundControllers.delete(requestId)
        }
      }

      const handleFrame = (frame: Record<string, unknown>) => {
        const type = asString(frame.type)
        if (!type) return

        const frameSessionId = asString(frame.session_id)
        if (frameSessionId) {
          activeSessionId = frameSessionId
        }
        const sessionId = activeTurn?.sessionId ?? activeSessionId

        if (type === 'control_response') {
          const response = asRecord(frame.response)
          const requestId = asString(response?.request_id)
          if (!response || !requestId) return
          const pending = pendingControls.get(requestId)
          if (!pending) return
          pendingControls.delete(requestId)
          if (pending.timer !== undefined) clearTimeout(pending.timer)
          if (response.subtype === 'success') {
            pending.resolve(asRecord(response.response) ?? {})
          } else {
            pending.reject(
              new Error(asString(response.error) ?? 'Claude control request failed'),
            )
          }
          return
        }

        if (type === 'control_request') {
          void handleInboundControlRequest(frame)
          return
        }

        if (type === 'control_cancel_request') {
          const requestId = asString(frame.request_id)
          if (requestId) {
            inboundControllers.get(requestId)?.abort('agent_cancelled')
            inboundControllers.delete(requestId)
          }
          return
        }

        activeTurn?.activity?.touch()

        if (type === 'rate_limit_event') {
          const notice = formatClaudeRateLimitNotice(asRecord(frame.rate_limit_info))
          if (notice) emitUpdate(sessionId, notice)
          return
        }

        if (type === 'system') {
          if (frame.subtype === 'init') {
            const model = asString(frame.model)
            if (model) currentModel = model
            const ver = asString(frame.claude_code_version)
            if (ver) claudeVersion = ver
            const mode = asString(frame.permissionMode)
            if (mode && mode !== currentMode) {
              currentMode = mode
              emitUpdate(sessionId, {
                sessionUpdate: 'current_mode_update',
                currentModeId: mode,
              })
            }
            if (Array.isArray(frame.slash_commands) && frame.slash_commands.length > 0) {
              const availableCommands = parseClaudeCommands(frame.slash_commands)
              if (availableCommands.length > 0) {
                emitUpdate(sessionId, {
                  sessionUpdate: 'available_commands_update',
                  availableCommands,
                })
              }
            }
            return
          }
          if (
            frame.subtype === 'task_started' ||
            frame.subtype === 'task_progress' ||
            frame.subtype === 'task_notification'
          ) {
            const agentId = asString(frame.task_id) ?? asString(frame.tool_use_id) ?? 'subagent'
            const label = asString(frame.description) ?? asString(frame.task_type)
            const summary = asString(frame.summary)
            const rawStatus = asString(frame.status)
            const state =
              frame.subtype === 'task_started' || frame.subtype === 'task_progress'
                ? 'running'
                : rawStatus === 'failed'
                  ? 'failed'
                  : rawStatus === 'stopped'
                    ? 'cancelled'
                    : 'completed'
            emitUpdate(sessionId, {
              sessionUpdate: 'subagent_update',
              agentId,
              state,
              ...(label ? { label } : {}),
              ...(summary ? { summary } : {}),
            })
            return
          }
          if (frame.subtype === 'compact_boundary' || frame.status === 'compacting') {
            const completed = frame.subtype === 'compact_boundary'
            const message = completed
              ? 'Context compaction completed.'
              : 'Compacting conversation context...'
            emitUpdate(sessionId, {
              sessionUpdate: 'provider_notice',
              kind: 'info',
              message,
            })
            emitUpdate(sessionId, {
              sessionUpdate: 'compaction_update',
              status: completed ? 'completed' : 'in_progress',
              ...(completed ? { summaryText: message } : {}),
            })
            return
          }
          return
        }

        if (type === 'stream_event') {
          const event = asRecord(frame.event)
          const eventType = asString(event?.type)
          if (eventType === 'content_block_delta') {
            const delta = asRecord(event?.delta)
            const deltaType = asString(delta?.type)
            if (deltaType === 'text_delta' && typeof delta?.text === 'string' && delta.text.length > 0) {
              if (activeTurn) activeTurn.streamedTextInTurn = true
              emitUpdate(sessionId, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: delta.text },
              })
            } else if (
              deltaType === 'thinking_delta' &&
              typeof delta?.thinking === 'string' &&
              delta.thinking.length > 0
            ) {
              if (activeTurn) activeTurn.streamedThoughtInTurn = true
              emitUpdate(sessionId, {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: delta.thinking },
              })
            }
            return
          }
          if (eventType === 'content_block_start') {
            const block = asRecord(event?.content_block)
            if (block?.type === 'tool_use') {
              const toolId = asString(block.id)
              const toolName = asString(block.name) ?? 'tool'
              if (toolId) {
                activeTurn?.emittedToolIds.add(toolId)
                emitUpdate(sessionId, {
                  sessionUpdate: 'tool_call',
                  toolCallId: toolId,
                  title: toolName,
                  name: toolName,
                  kind: toolName.toLowerCase() === 'bash' ? 'execute' : 'other',
                  status: 'in_progress',
                  rawInput: block.input,
                })
              }
            }
          }
          return
        }

        if (type === 'assistant') {
          const message = asRecord(frame.message)
          if (activeTurn && !frame.parent_tool_use_id) {
            const msgUsage = asRecord(message?.usage)
            const stepInput = typeof msgUsage?.input_tokens === 'number' ? msgUsage.input_tokens : 0
            const stepOutput = typeof msgUsage?.output_tokens === 'number' ? msgUsage.output_tokens : 0
            const stepCacheRead = typeof msgUsage?.cache_read_input_tokens === 'number' ? msgUsage.cache_read_input_tokens : 0
            const stepCacheCreate = typeof msgUsage?.cache_creation_input_tokens === 'number' ? msgUsage.cache_creation_input_tokens : 0
            const stepTotal = stepInput + stepOutput + stepCacheRead + stepCacheCreate
            if (stepTotal > 0) {
              activeTurn.lastAssistantContextTokens = stepTotal
              activeTurn.lastAssistantPromptTokens = stepInput + stepCacheRead + stepCacheCreate
              activeTurn.lastAssistantCacheReadTokens =
                typeof msgUsage?.cache_read_input_tokens === 'number' ? msgUsage.cache_read_input_tokens : undefined
              activeTurn.lastAssistantCacheWriteTokens =
                typeof msgUsage?.cache_creation_input_tokens === 'number' ? msgUsage.cache_creation_input_tokens : undefined
              const msgId = asString(message?.id)
              if (!msgId || !activeTurn.seenMessageIds.has(msgId)) {
                if (msgId) activeTurn.seenMessageIds.add(msgId)
                activeTurn.stepSpend.addStep({
                  uncachedInputTokens: stepInput,
                  cachedReadTokens: stepCacheRead,
                  cachedWriteTokens: stepCacheCreate,
                  outputTokens: stepOutput,
                })
              }
            }
          }
          const content = message?.content
          if (!Array.isArray(content)) return
          for (const rawBlock of content) {
            const block = asRecord(rawBlock)
            if (!block) continue
            if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
              if (!activeTurn?.streamedTextInTurn) {
                emitUpdate(sessionId, {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: block.text },
                })
              }
            } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
              if (!activeTurn?.streamedThoughtInTurn) {
                emitUpdate(sessionId, {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: block.thinking },
                })
              }
            } else if (block.type === 'tool_use') {
              const toolId = asString(block.id)
              const toolName = asString(block.name) ?? 'tool'
              if (toolId && !activeTurn?.emittedToolIds.has(toolId)) {
                activeTurn?.emittedToolIds.add(toolId)
                emitUpdate(sessionId, {
                  sessionUpdate: 'tool_call',
                  toolCallId: toolId,
                  title: toolName,
                  name: toolName,
                  kind: toolName.toLowerCase() === 'bash' ? 'execute' : 'other',
                  status: 'in_progress',
                  rawInput: block.input,
                })
              }
            }
          }
          return
        }

        if (type === 'user') {
          const message = asRecord(frame.message)
          const content = message?.content
          if (!Array.isArray(content)) return
          for (const rawBlock of content) {
            const block = asRecord(rawBlock)
            if (!block || block.type !== 'tool_result') continue
            const toolId = asString(block.tool_use_id)
            if (!toolId) continue
            emitUpdate(sessionId, {
              sessionUpdate: 'tool_call_update',
              toolCallId: toolId,
              status: block.is_error === true ? 'failed' : 'completed',
              rawOutput: block.content,
            })
          }
          return
        }

        if (type === 'result') {
          const usage = asRecord(frame.usage)
          const inputTokens = typeof usage?.input_tokens === 'number' ? usage.input_tokens : undefined
          const outputTokens = typeof usage?.output_tokens === 'number' ? usage.output_tokens : undefined
          const cacheRead = typeof usage?.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : undefined
          const cacheCreate = typeof usage?.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : undefined
          const costUsd = typeof frame.total_cost_usd === 'number' ? frame.total_cost_usd : undefined
          const modelUsage = asRecord(frame.modelUsage)
          let maxTokens: number | undefined
          if (modelUsage) {
            for (const val of Object.values(modelUsage)) {
              const cw = asRecord(val)?.contextWindow
              if (typeof cw === 'number' && cw > 0) {
                maxTokens = cw
                break
              }
            }
          }
          if (inputTokens !== undefined || outputTokens !== undefined || costUsd !== undefined) {
            const singleStepTurn =
              activeTurn && activeTurn.lastAssistantContextTokens !== undefined ? activeTurn : undefined
            const promptTokens =
              singleStepTurn?.lastAssistantPromptTokens ??
              (inputTokens !== undefined || cacheRead !== undefined || cacheCreate !== undefined
                ? (inputTokens ?? 0) + (cacheRead ?? 0) + (cacheCreate ?? 0)
                : undefined)
            const usedTokens =
              singleStepTurn?.lastAssistantContextTokens ??
              (inputTokens ?? 0) + (outputTokens ?? 0) + (cacheRead ?? 0) + (cacheCreate ?? 0)
            const singleStepCacheRead = singleStepTurn ? singleStepTurn.lastAssistantCacheReadTokens : cacheRead
            const singleStepCacheWrite = singleStepTurn ? singleStepTurn.lastAssistantCacheWriteTokens : cacheCreate
            const stepSnapshot = activeTurn?.stepSpend.snapshot(costUsd)
            const hasResultSpend =
              (inputTokens ?? 0) > 0 ||
              (outputTokens ?? 0) > 0 ||
              (cacheRead ?? 0) > 0 ||
              (cacheCreate ?? 0) > 0 ||
              (costUsd ?? 0) > 0
            const turnSpend: AcpTurnSpend | undefined = hasResultSpend
              ? {
                  uncachedInputTokens: Math.max(0, Math.floor(inputTokens ?? 0)),
                  cachedReadTokens: Math.max(0, Math.floor(cacheRead ?? 0)),
                  cachedWriteTokens: Math.max(0, Math.floor(cacheCreate ?? 0)),
                  outputTokens: Math.max(0, Math.floor(outputTokens ?? 0)),
                  reasoningTokens: 0,
                  reasoningIncludedInOutput: true,
                  ...(stepSnapshot?.stepCount ? { stepCount: stepSnapshot.stepCount } : {}),
                  ...(costUsd !== undefined && costUsd > 0 ? { costUsd } : {}),
                  accounting: 'turn_cumulative',
                }
              : stepSnapshot
            emitUpdate(sessionId, {
              sessionUpdate: 'context_usage',
              usedTokens,
              ...(maxTokens !== undefined ? { maxTokens } : {}),
              ...(promptTokens !== undefined ? { promptTokens } : {}),
              ...(inputTokens !== undefined ? { inputTokens } : {}),
              ...(outputTokens !== undefined ? { outputTokens } : {}),
              ...(singleStepCacheRead !== undefined ? { cachedReadTokens: singleStepCacheRead } : {}),
              ...(singleStepCacheWrite !== undefined ? { cachedWriteTokens: singleStepCacheWrite } : {}),
              ...(turnSpend?.stepCount !== undefined ? { stepCount: turnSpend.stepCount } : {}),
              ...(costUsd !== undefined ? { costUsd } : {}),
              ...(turnSpend ? { turnSpend } : {}),
            })
          }
          if (activeTurn) {
            const finished = activeTurn
            activeTurn = null
            finished.clearTimers()
            finished.resolve({
              stopReason: mapClaudeResultStopReason(frame),
              result: frame,
            })
          }
        }
      }

      const guard = new NdjsonGuardTransform({
        maxLineBytes: handlers.maxLineBytes,
        onOtherLine: handlers.onDiagnosticLine,
        onOversizedLine: handlers.onOversizedLine,
        acceptObject: (obj) => typeof obj.type === 'string',
      })
      guard.setEncoding('utf8')
      child.stdout.pipe(guard)

      guard.on('data', (chunk: string) => {
        lineBuffer += chunk
        while (true) {
          const nl = lineBuffer.indexOf('\n')
          if (nl === -1) break
          const line = lineBuffer.slice(0, nl)
          lineBuffer = lineBuffer.slice(nl + 1)
          if (!line) continue
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>
            handleFrame(parsed)
          } catch {
            // Already validated by NdjsonGuardTransform.
          }
        }
      })

      const settleClosed = (error: Error) => {
        if (closed) return
        closed = true
        for (const controller of inboundControllers.values()) {
          controller.abort('connection_closed')
        }
        inboundControllers.clear()
        for (const [id, entry] of pendingControls.entries()) {
          pendingControls.delete(id)
          if (entry.timer !== undefined) clearTimeout(entry.timer)
          entry.reject(error)
        }
        if (activeTurn) {
          const turn = activeTurn
          activeTurn = null
          turn.clearTimers()
          turn.reject(error)
        }
      }

      guard.on('end', () => settleClosed(new Error('Claude stdout closed')))
      guard.on('error', (error) =>
        settleClosed(error instanceof Error ? error : new Error(String(error))),
      )
      child.once('exit', (code, signal) =>
        settleClosed(new Error(`Claude process exited (code: ${code}, signal: ${signal})`)),
      )

      const runPromptTurn = async (
        params: Record<string, unknown>,
        options?: SdkRequestActivityOptions,
      ): Promise<{ stopReason: string; result?: unknown }> => {
        const sessionId = asString(params.sessionId) ?? activeSessionId
        if (activeTurn) {
          throw new Error(`Claude session ${sessionId} already has an active turn`)
        }
        const content = translatePromptToClaudeContent(params)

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

        const turnPromise = new Promise<{ stopReason: string; result?: unknown }>((resolve, reject) => {
          const state: ActiveTurnState = {
            sessionId,
            streamedTextInTurn: false,
            streamedThoughtInTurn: false,
            emittedToolIds: new Set(),
            seenMessageIds: new Set(),
            stepSpend: createTurnSpendAccumulator(true),
            resolve,
            reject,
            activity: options?.activity,
            clearTimers,
          }
          activeTurn = state

          const triggerTimeout = (kind: 'idle' | 'max_duration', durationMs: number) => {
            if (activeTurn !== state) return
            activeTurn = null
            clearTimers()
            void sendControlRequest({ subtype: 'interrupt' }, 5_000).catch(() => undefined)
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
            state.activity = {
              touch() {
                originalTouch?.()
                if (pausedCount === 0) rearm()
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
                  if (pausedCount === 0 && activeTurn === state) rearm()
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

        try {
          writeFrame({
            type: 'user',
            message: { role: 'user', content },
            session_id: sessionId,
          })
        } catch (error) {
          clearTimers()
          activeTurn = null
          throw error
        }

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
            const initRes = await sendControlRequest(
              { subtype: 'initialize' },
              options?.timeoutMs ?? ACP_SDK_REQUEST_TIMEOUT_MS,
            )
            supportedModels = parseClaudeModels(initRes.models)
            initCommands = parseClaudeCommands(initRes.commands)
            const initModel = asString(initRes.model)
            if (initModel) currentModel = initModel
            const initMode = asString(initRes.permissionMode)
            if (initMode) currentMode = initMode
            const response: AgentInitializeResponse = {
              protocolVersion: 1,
              authMethods: [],
              agentInfo: {
                name: 'claude-code',
                version: claudeVersion ?? asString(initRes.version),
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
                  embeddedContext: true,
                },
                mcpCapabilities: {
                  http: true,
                },
              },
            }
            return response as T
          }

          if (method === 'session/list') {
            const cwd = asString(rec.cwd) ?? handlers.getWorkspaceRoot() ?? process.cwd()
            const sessions = listClaudeDiskSessions({ cwd })
            return { sessions, nextCursor: null } as T
          }

          if (method === 'session/delete') {
            const targetId = asString(rec.sessionId)
            const cwd = asString(rec.cwd) ?? handlers.getWorkspaceRoot() ?? process.cwd()
            if (targetId) {
              deleteClaudeDiskSession(targetId, { cwd })
            }
            return {} as T
          }

          if (method === 'session/new' || method === 'session/resume' || method === 'session/load') {
            const requestedId = asString(rec.sessionId)
            if (requestedId) {
              activeSessionId = requestedId
            }
            if (method === 'session/load' && requestedId) {
              const cwd = asString(rec.cwd) ?? handlers.getWorkspaceRoot() ?? process.cwd()
              const messages = readClaudeTranscriptMessages(requestedId, { cwd })
              for (const item of messages) {
                emitUpdate(activeSessionId, {
                  sessionUpdate: item.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
                  content: { type: 'text', text: item.text },
                })
              }
            }
            const mcpMap = translateMcpServersToClaudeMap(rec.mcpServers)
            if (mcpMap) {
              await sendControlRequest(
                { subtype: 'mcp_set_servers', servers: mcpMap },
                Math.min(options?.timeoutMs ?? 15_000, 15_000),
              ).catch(() => undefined)
            }
            if (initCommands.length > 0) {
              emitUpdate(activeSessionId, {
                sessionUpdate: 'available_commands_update',
                availableCommands: initCommands,
              })
            }
            return {
              sessionId: activeSessionId,
              modes: buildClaudeModes(currentMode),
              configOptions: buildClaudeConfigOptions(supportedModels, currentModel, currentEffort),
            } as T
          }

          if (method === 'session/set_mode') {
            const modeId = asString(rec.modeId)
            if (!modeId) {
              throw new Error('session/set_mode requires modeId')
            }
            await sendControlRequest(
              { subtype: 'set_permission_mode', mode: modeId },
              options?.timeoutMs ?? ACP_SDK_REQUEST_TIMEOUT_MS,
            )
            currentMode = modeId
            emitUpdate(asString(rec.sessionId) ?? activeSessionId, {
              sessionUpdate: 'current_mode_update',
              currentModeId: modeId,
            })
            return {} as T
          }

          if (method === 'session/set_config_option') {
            const configId = asString(rec.configId)
            const value = typeof rec.value === 'string' ? rec.value : undefined
            if (configId === 'model' && value) {
              await sendControlRequest(
                { subtype: 'set_model', model: value },
                options?.timeoutMs ?? ACP_SDK_REQUEST_TIMEOUT_MS,
              )
              currentModel = value
              const configOptions = buildClaudeConfigOptions(supportedModels, currentModel, currentEffort)
              emitUpdate(activeSessionId, { sessionUpdate: 'config_option_update', configOptions })
              return { configOptions } as T
            }
            if (configId === 'effort' && value) {
              const mapped =
                CLAUDE_EFFORT_THINKING_TOKENS[value] ??
                (Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : undefined)
              if (mapped !== undefined) {
                await sendControlRequest(
                  { subtype: 'set_max_thinking_tokens', max_thinking_tokens: mapped },
                  options?.timeoutMs ?? ACP_SDK_REQUEST_TIMEOUT_MS,
                )
                currentEffort = value
                const configOptions = buildClaudeConfigOptions(supportedModels, currentModel, currentEffort)
                emitUpdate(activeSessionId, { sessionUpdate: 'config_option_update', configOptions })
                return { configOptions } as T
              }
            }
            return { configOptions: buildClaudeConfigOptions(supportedModels, currentModel, currentEffort) } as T
          }

          if (method === 'session/steer') {
            const sessionId = asString(rec.sessionId) ?? activeSessionId
            const content = translatePromptToClaudeContent(rec)
            writeFrame({
              type: 'user',
              message: { role: 'user', content },
              session_id: sessionId,
            })
            return { injected: true } as T
          }

          if (method === 'session/fork') {
            const sessionId = asString(rec.sessionId) ?? activeSessionId
            const forked = await sendControlRequest(
              {
                subtype: 'fork_session',
                session_id: sessionId,
                ...(asString(rec.upToMessageId) ? { up_to_message_id: asString(rec.upToMessageId) } : {}),
              },
              options?.timeoutMs ?? ACP_SDK_REQUEST_TIMEOUT_MS,
            )
            const forkedId = asString(forked.session_id) ?? asString(forked.sessionId)
            if (!forkedId) throw new Error('Claude fork_session returned no session_id')
            activeSessionId = forkedId
            return {
              sessionId: forkedId,
              modes: buildClaudeModes(currentMode),
              configOptions: buildClaudeConfigOptions(supportedModels, currentModel, currentEffort),
            } as T
          }

          if (method === 'session/rewind') {
            const userMessageId = asString(rec.userMessageId) ?? asString(rec.checkpointId)
            return (await sendControlRequest(
              {
                subtype: 'rewind_files',
                ...(userMessageId ? { user_message_id: userMessageId } : {}),
                ...(typeof rec.dryRun === 'boolean' ? { dry_run: rec.dryRun } : {}),
              },
              options?.timeoutMs ?? ACP_SDK_REQUEST_TIMEOUT_MS,
            )) as T
          }

          if (method === 'session/compact') {
            const sessionId = asString(rec.sessionId) ?? activeSessionId
            const instructions = asString(rec.instructions)
            const commandText = instructions ? `/compact ${instructions}` : '/compact'
            return (await runPromptTurn({
              sessionId,
              prompt: [{ type: 'text', text: commandText }],
            })) as T
          }

          if (method === 'session/prompt') {
            return (await runPromptTurn(rec)) as T
          }

          if (method === 'session/close') {
            return {} as T
          }

          // Pass through native Claude control requests via `control/<subtype>`.
          if (method.startsWith('control/')) {
            const subtype = method.slice('control/'.length)
            return (await sendControlRequest(
              { ...rec, subtype },
              options?.timeoutMs ?? ACP_SDK_REQUEST_TIMEOUT_MS,
            )) as T
          }

          throw new Error(`Unsupported Claude stream-json method: ${method}`)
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

        async notify(method: string): Promise<void> {
          if (method === 'session/cancel') {
            await sendControlRequest({ subtype: 'interrupt' }, 5_000).catch(() => undefined)
          }
        },

        async closeSessions(): Promise<string[]> {
          return []
        },

        createActivityController: createSdkRequestActivityController,
      }

      return {
        endpoint,
        // This RPC encoder has no audio block. Do not infer the model's modalities from that.
        audioInputFor: () => 'transport-unavailable',
        close() {
          settleClosed(new Error('Claude stream-json transport closed'))
          try {
            child.stdout.unpipe(guard)
          } catch {
            // Ignore unpipe races.
          }
          try {
            guard.destroy()
          } catch {
            // Ignore destroy races.
          }
        },
      }
    },
  }
}
