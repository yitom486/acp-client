import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { PassThrough } from 'node:stream'
import type { AcpConfigOptionValue } from '../../../domain/contracts'
import { isAcpPermissionOutcome } from '../../../domain/session/permission'
import {
  createTurnSpendAccumulator,
  type AcpTurnSpend,
  type TurnSpendAccumulator,
} from '../../../domain/session/token-usage'
import {
  ACP_SDK_REQUEST_TIMEOUT_MS, SdkRequestTimeoutError,
  type AgentRpcEndpoint, type AgentTransportPort, type LaunchAgentProcessRequest,
} from '../../../ports'
import {
  buildClaudeConfigOptions, buildClaudeModes, CLAUDE_EFFORT_THINKING_TOKENS, formatClaudeRateLimitNotice,
  mapClaudeResultStopReason, parseClaudeModels, translateMcpServersToClaudeMap, translatePromptToClaudeContent,
} from './claude-stream-json-transport'
import { listClaudeDiskSessions, readClaudeTranscriptMessages, resolveClaudeTranscriptFilePath } from './claude-transcript-store'
import { JsonRpcResponseError } from './ndjson-jsonrpc-peer'
import { createSdkRequestActivityController, sdkRequestWithActivity } from './sdk-client'

type RecordValue = Record<string, unknown>
interface SessionLookup {
  dir: string
  sessionStore?: unknown
}

interface ClaudeQuery extends AsyncIterable<RecordValue> {
  initializationResult(): Promise<RecordValue>
  interrupt(): Promise<unknown>
  close(): void
  setModel(model: string): Promise<void>
  setMaxThinkingTokens(tokens: number): Promise<void>
  setPermissionMode(mode: string): Promise<void>
  rewindFiles(messageId: string, options: { dryRun?: boolean }): Promise<{ canRewind: boolean; error?: string }>
  mcpServerStatus(): Promise<unknown>
  reconnectMcpServer(name: string): Promise<void>
  toggleMcpServer(name: string, enabled: boolean): Promise<void>
  setMcpServers(servers: RecordValue): Promise<unknown>
  stopTask(taskId: string): Promise<void>
  accountInfo(): Promise<unknown>
}

/** Structural subset of the optional SDK, so core builds require no SDK installation. */
export interface ClaudeAgentSdkModule {
  query(input: { prompt: AsyncIterable<RecordValue>; options: RecordValue }): ClaudeQuery
  getSessionInfo(sessionId: string, options: SessionLookup): Promise<unknown>
  getSessionMessages(sessionId: string, options: SessionLookup): Promise<RecordValue[]>
  listSessions(options: SessionLookup & { limit?: number; offset?: number }): Promise<RecordValue[]>
  forkSession(sessionId: string, options: SessionLookup & { upToMessageId?: string }): Promise<{ sessionId: string }>
  renameSession(sessionId: string, title: string, options: SessionLookup): Promise<void>
  tagSession(sessionId: string, tag: string | null, options: SessionLookup): Promise<void>
}

const sdkPackage = '@anthropic-ai/claude-agent-sdk'

async function loadClaudeAgentSdk(): Promise<ClaudeAgentSdkModule> {
  try {
    const sdk = await import(sdkPackage) as ClaudeAgentSdkModule
    if (typeof sdk.query !== 'function' || typeof sdk.forkSession !== 'function') {
      throw new Error('Incompatible Claude Agent SDK')
    }
    return sdk
  } catch (error) {
    throw new Error(`Claude Agent SDK could not be loaded. Install ${sdkPackage}@^0.3.346 to use claude-sdk.`, { cause: error })
  }
}

function record(value: unknown): RecordValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function requiredString(value: unknown, field: string): string {
  const resolved = string(value)
  if (!resolved) throw new JsonRpcResponseError(-32602, `${field} is required`)
  return resolved
}

type TurnResult = { stopReason: string; result?: RecordValue; userMessageId?: string }

interface ClaudeTurn {
  resolve(result: TurnResult): void
  reject(error: unknown): void
  streamed: Set<string>
  tools: Set<string>
  seenMessageIds: Set<string>
  stepSpend: TurnSpendAccumulator
  userMessageId?: string
  /** Latest top-level assistant message's single-step context window usage (avoids multi-tool result.usage inflation). */
  lastAssistantContextTokens?: number
  /** Single-step prompt/cache token breakdown from the same latest top-level assistant message. */
  lastAssistantPromptTokens?: number
  lastAssistantCacheReadTokens?: number
  lastAssistantCacheWriteTokens?: number
}

interface ClaudeSession {
  cwd: string
  input: PassThrough
  query: ClaudeQuery
  abort: AbortController
  models: AcpConfigOptionValue[]
  model?: string
  effort?: string
  mode: string
  turn?: ClaudeTurn
  opening: Promise<void>
  nativeOptions: RecordValue
  mcpServers?: unknown[]
  mcpUpdate?: Promise<void>
}

interface ClaudeLaunch {
  request: LaunchAgentProcessRequest
  abort: AbortController
}

function awaitOperation<T>(
  operation: Promise<T>, method: string, timeoutMs: number, signal: AbortSignal,
  onAbort?: () => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    const abort = () => {
      finish()
      onAbort?.()
      reject(new JsonRpcResponseError(-32800, `${method} cancelled`))
    }
    const timer = timeoutMs > 0 ? setTimeout(() => {
      finish()
      onAbort?.()
      reject(new SdkRequestTimeoutError('timeout', method, timeoutMs))
    }, Math.min(timeoutMs, 2_147_483_647)) : undefined
    timer?.unref()
    operation.then((value) => { finish(); resolve(value) }, (error: unknown) => { finish(); reject(error) })
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}

export interface ClaudeAgentSdkTransportOptions {
  loadSdk?: () => Promise<ClaudeAgentSdkModule>
  /**
   * Trusted host-side resolver returning a local `claude` CLI executable path
   * passed to `@anthropic-ai/claude-agent-sdk` as `pathToClaudeCodeExecutable`.
   * Returning null/undefined lets the SDK fall back to its bundled binary.
   */
  resolveExecutable?: () => string | null | undefined
}

export function createClaudeAgentSdkTransport(
  loadSdkOrOptions?: (() => Promise<ClaudeAgentSdkModule>) | ClaudeAgentSdkTransportOptions,
): AgentTransportPort {
  const loadSdk =
    typeof loadSdkOrOptions === 'function'
      ? loadSdkOrOptions
      : loadSdkOrOptions?.loadSdk ?? loadClaudeAgentSdk
  const resolveExecutable =
    typeof loadSdkOrOptions === 'function'
      ? undefined
      : loadSdkOrOptions?.resolveExecutable

  return {
    acceptsNativeOptions: true,
    launch(request) {
      const abort = new AbortController()
      return {
        id: randomUUID(), runtimeId: request.runtime.id, executionContext: request.executionContext,
        profileTag: request.profileTag, rawHandle: { request, abort } satisfies ClaudeLaunch,
        isAlive: () => !abort.signal.aborted,
        kill: () => abort.abort(),
      }
    },
    connect({ process: managed, handlers }) {
      const { request: launch, abort: lifetime } = managed.rawHandle as ClaudeLaunch
      const sessions = new Map<string, ClaudeSession>()
      let modulePromise: Promise<ClaudeAgentSdkModule> | undefined
      const sdk = () => modulePromise ??= loadSdk()
      const env = { ...process.env, ...launch.env }
      for (const name of launch.envRemove ?? []) delete env[name]
      const isolatedConfig = (env.CLAUDE_CONFIG_DIR?.trim() ?? '') !== (process.env.CLAUDE_CONFIG_DIR?.trim() ?? '')

      function lookup(cwd: string, nativeOptions?: RecordValue): SessionLookup {
        return { dir: cwd, ...(nativeOptions?.sessionStore ? { sessionStore: nativeOptions.sessionStore } : {}) }
      }

      function mutableLookup(session: ClaudeSession): SessionLookup {
        const options = lookup(session.cwd, session.nativeOptions)
        if (isolatedConfig && !options.sessionStore) {
          throw new JsonRpcResponseError(-32601, 'Claude SDK session mutation requires a sessionStore when the agent uses an isolated CLAUDE_CONFIG_DIR')
        }
        return options
      }

      function update(sessionId: string, message: RecordValue, replay = false) {
        if (lifetime.signal.aborted) return
        if (!replay) handlers.onActivity?.(sessionId)
        handlers.onSessionUpdate({ sessionId, update: message, ...(replay ? { _meta: { isReplay: true } } : {}) })
      }

      function emitMessage(sessionId: string, frame: RecordValue, session?: ClaudeSession, replay = false) {
        const event = record(frame.event)
        const turn = session?.turn
        const uuid = string(frame.uuid)
        const parent = string(frame.parent_tool_use_id)
        const extras = { ...(uuid ? { messageId: uuid } : {}), ...(parent ? { parentToolCallId: parent } : {}) }
        const send = (message: RecordValue) => {
          if (parent) {
            update(sessionId, { sessionUpdate: 'subagent_update', agentId: parent, childUpdate: message }, replay)
          } else {
            update(sessionId, message, replay)
          }
        }
        const messageDelta = (role: string, text: unknown) => {
          if (typeof text === 'string' && text) {
            send({ sessionUpdate: `${role}_message_chunk`, content: { type: 'text', text }, ...extras })
          }
        }
        const streamKey = (role: string) => `${parent ?? ''}/${role}`
        if (frame.type === 'stream_event' && turn) {
          const delta = record(event.delta)
          const role = delta.type === 'text_delta' ? 'agent' : delta.type === 'thinking_delta' ? 'thought' : undefined
          if (role) {
            turn.streamed.add(streamKey(role))
            messageDelta(role, role === 'agent' ? delta.text : delta.thinking)
          }
          return
        }
        if (frame.type === 'user' || frame.type === 'assistant') {
          const msg = record(frame.message)
          if (frame.type === 'assistant' && turn && !parent) {
            const msgUsage = record(msg.usage)
            const stepInput = typeof msgUsage.input_tokens === 'number' ? msgUsage.input_tokens : 0
            const stepOutput = typeof msgUsage.output_tokens === 'number' ? msgUsage.output_tokens : 0
            const stepCacheRead = typeof msgUsage.cache_read_input_tokens === 'number' ? msgUsage.cache_read_input_tokens : 0
            const stepCacheCreate = typeof msgUsage.cache_creation_input_tokens === 'number' ? msgUsage.cache_creation_input_tokens : 0
            const stepTotal = stepInput + stepOutput + stepCacheRead + stepCacheCreate
            if (stepTotal > 0) {
              turn.lastAssistantContextTokens = stepTotal
              turn.lastAssistantPromptTokens = stepInput + stepCacheRead + stepCacheCreate
              turn.lastAssistantCacheReadTokens =
                typeof msgUsage.cache_read_input_tokens === 'number' ? msgUsage.cache_read_input_tokens : undefined
              turn.lastAssistantCacheWriteTokens =
                typeof msgUsage.cache_creation_input_tokens === 'number' ? msgUsage.cache_creation_input_tokens : undefined
              const msgId = string(msg.id)
              if (!msgId || !turn.seenMessageIds.has(msgId)) {
                if (msgId) turn.seenMessageIds.add(msgId)
                turn.stepSpend.addStep({
                  uncachedInputTokens: stepInput,
                  cachedReadTokens: stepCacheRead,
                  cachedWriteTokens: stepCacheCreate,
                  outputTokens: stepOutput,
                })
              }
            }
          }
          const content = msg.content
          if (typeof content === 'string') {
            if (frame.type === 'user' && replay) messageDelta('user', content)
            return
          }
          if (!Array.isArray(content)) return
          for (const item of content) {
            const block = record(item)
            if (block.type === 'text') {
              if (frame.type === 'user' ? replay : !turn?.streamed.has(streamKey('agent'))) {
                messageDelta(frame.type === 'user' ? 'user' : 'agent', block.text)
              }
            } else if (block.type === 'thinking' && !turn?.streamed.has(streamKey('thought'))) {
              messageDelta('thought', block.thinking)
            } else if (block.type === 'tool_use' && typeof block.id === 'string' && !turn?.tools.has(block.id)) {
              turn?.tools.add(block.id)
              send({ sessionUpdate: 'tool_call', toolCallId: block.id, title: block.name,
                status: 'in_progress', rawInput: block.input, ...extras })
            } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
              send({ sessionUpdate: 'tool_call_update', toolCallId: block.tool_use_id,
                status: block.is_error === true ? 'failed' : 'completed',
                rawOutput: frame.tool_use_result ?? block.content, ...extras })
            }
          }
          if (frame.type === 'assistant') {
            turn?.streamed.delete(streamKey('agent'))
            turn?.streamed.delete(streamKey('thought'))
          }
        } else if (frame.type === 'rate_limit_event') {
          const notice = formatClaudeRateLimitNotice(record(frame.rate_limit_info))
          if (notice) update(sessionId, notice, replay)
        } else if (frame.type === 'system' && typeof frame.task_id === 'string') {
          const state = frame.subtype === 'task_notification' ? frame.status : 'working'
          update(sessionId, { sessionUpdate: 'subagent_update', agentId: frame.task_id, state,
            summary: frame.summary ?? frame.description }, replay)
        } else if (frame.type === 'system' && (frame.subtype === 'compact_boundary' || frame.status === 'compacting')) {
          const completed = frame.subtype === 'compact_boundary'
          const message = completed ? 'Context compaction completed.' : 'Compacting conversation context...'
          update(sessionId, { sessionUpdate: 'provider_notice', kind: 'info', message }, replay)
          update(sessionId, {
            sessionUpdate: 'compaction_update',
            status: completed ? 'completed' : 'in_progress',
            ...(completed ? { summaryText: message } : {}),
          }, replay)
        } else if (frame.type === 'result' && session) {
          const usage = record(frame.usage)
          const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined
          const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined
          const cacheRead = typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : undefined
          const cacheCreate = typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : undefined
          const modelUsage = record(frame.modelUsage)
          let maxTokens: number | undefined
          for (const val of Object.values(modelUsage)) {
            const cw = record(val).contextWindow
            if (typeof cw === 'number' && cw > 0) {
              maxTokens = cw
              break
            }
          }
          const singleStepTurn =
            turn && turn.lastAssistantContextTokens !== undefined ? turn : undefined
          const promptTokens =
            singleStepTurn?.lastAssistantPromptTokens ??
            (inputTokens !== undefined || cacheRead !== undefined || cacheCreate !== undefined
              ? (inputTokens ?? 0) + (cacheRead ?? 0) + (cacheCreate ?? 0)
              : undefined)
          const usedTokens =
            singleStepTurn?.lastAssistantContextTokens ??
            (inputTokens !== undefined || outputTokens !== undefined
              ? (inputTokens ?? 0) + (outputTokens ?? 0) + (cacheRead ?? 0) + (cacheCreate ?? 0)
              : undefined)
          const singleStepCacheRead = singleStepTurn ? singleStepTurn.lastAssistantCacheReadTokens : cacheRead
          const singleStepCacheWrite = singleStepTurn ? singleStepTurn.lastAssistantCacheWriteTokens : cacheCreate
          const costUsd = typeof frame.total_cost_usd === 'number' ? frame.total_cost_usd : undefined
          const stepSnapshot = turn?.stepSpend.snapshot(costUsd)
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
          update(sessionId, {
            sessionUpdate: 'context_usage',
            ...(usedTokens !== undefined ? { usedTokens } : {}),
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
          session.turn = undefined
          turn?.resolve({ stopReason: mapClaudeResultStopReason(frame), result: frame, userMessageId: turn.userMessageId })
        }
      }

      function closeSession(id: string, error = new Error('Claude SDK session closed')) {
        const session = sessions.get(id)
        if (!session) return
        sessions.delete(id)
        session.turn?.reject(error)
        session.abort.abort()
        session.input.destroy()
        session.query.close()
      }

      function requireSession(id: unknown) {
        const resolved = requiredString(id, 'sessionId')
        const session = sessions.get(resolved)
        if (!session) throw new JsonRpcResponseError(-32602, `Claude SDK session is not open: ${resolved}`)
        return { id: resolved, session }
      }

      function applySessionMcp(
        session: ClaudeSession, servers: unknown[], signal: AbortSignal, reconnectUnchanged = false,
      ): Promise<void> {
        const operation = (session.mcpUpdate ?? Promise.resolve()).then(async () => {
          signal.throwIfAborted()
          const managed = translateMcpServersToClaudeMap(servers)
          if (servers.length && !managed) throw new JsonRpcResponseError(-32602, 'No usable Claude MCP server configuration')
          const response = record(await session.query.setMcpServers({
            ...record(session.nativeOptions.mcpServers), ...managed,
          }))
          const failures = Object.keys(record(response.errors))
          if (failures.length) {
            throw new JsonRpcResponseError(-32000, `Claude MCP configuration failed for: ${failures.join(', ')}`)
          }
          const previous = translateMcpServersToClaudeMap(session.mcpServers) ?? {}
          session.mcpServers = servers
          if (reconnectUnchanged && Array.isArray(response.added)) {
            for (const name of Object.keys(managed ?? {})) {
              if (Object.hasOwn(previous, name) && !response.added.includes(name)) {
                signal.throwIfAborted()
                await session.query.reconnectMcpServer(name)
              }
            }
          }
        })
        session.mcpUpdate = operation.then(() => undefined, () => undefined)
        return operation
      }

      async function replaySession(api: ClaudeAgentSdkModule, id: string, options: SessionLookup, signal: AbortSignal, timeoutMs: number) {
        if (isolatedConfig && !options.sessionStore) {
          for (const item of readClaudeTranscriptMessages(id, { cwd: options.dir, env })) {
            update(id, { sessionUpdate: item.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
              content: { type: 'text', text: item.text } }, true)
          }
          return
        }
        const frames = await awaitOperation(api.getSessionMessages(id, options), 'claude/get_session_messages', timeoutMs, signal)
        for (const frame of frames) emitMessage(id, frame, undefined, true)
      }

      async function openSession(
        params: RecordValue, mode: 'new' | 'resume' | 'load', signal: AbortSignal, timeoutMs: number,
      ): Promise<RecordValue> {
        const api = await sdk()
        signal.throwIfAborted()
        const cwd = string(params.cwd) ?? launch.cwd
        const id = mode === 'new' ? randomUUID() : requiredString(params.sessionId, 'sessionId')
        const nativeOptions = { ...record(params.nativeOptions) }
        const mcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : undefined
        const reuse = async (existing: ClaudeSession) => {
          if (existing.cwd !== cwd) throw new JsonRpcResponseError(-32602, 'Claude session belongs to another workspace')
          await existing.opening
          signal.throwIfAborted()
          if (mcpServers && (mcpServers.length || existing.mcpServers?.length)) {
            await awaitOperation(applySessionMcp(existing, mcpServers, signal, true), 'claude/mcp/set', timeoutMs, signal)
          }
          if (mode === 'load') await replaySession(api, id, lookup(cwd, existing.nativeOptions), signal, timeoutMs)
          return { sessionId: id, configOptions: buildClaudeConfigOptions(existing.models, existing.model, existing.effort) }
        }
        const existing = sessions.get(id)
        if (existing) return reuse(existing)
        const sessionLookup = lookup(cwd, nativeOptions)
        if (mode !== 'new') {
          const found = isolatedConfig && !sessionLookup.sessionStore
            ? resolveClaudeTranscriptFilePath(id, { cwd, env })
            : await awaitOperation(api.getSessionInfo(id, sessionLookup), 'claude/get_session_info', timeoutMs, signal)
          if (!found) throw new JsonRpcResponseError(-32602, `Claude SDK session not found in this workspace: ${id}`)
          const concurrent = sessions.get(id)
          if (concurrent) return reuse(concurrent)
        }
        const input = new PassThrough({ objectMode: true })
        const abort = new AbortController()
        const {
          allowDangerouslySkipPermissions: _blockedSkip,
          pathToClaudeCodeExecutable: _blockedExec,
          ...safeNativeOptions
        } = nativeOptions
        if (safeNativeOptions.permissionMode === 'bypassPermissions') {
          delete safeNativeOptions.permissionMode
        }
        let hostExecutable: string | undefined
        if (resolveExecutable) {
          try {
            const resolved = resolveExecutable()
            if (typeof resolved === 'string' && resolved.trim()) {
              hostExecutable = resolved.trim()
            }
          } catch {
            hostExecutable = undefined
          }
        } else {
          const runtimeCommand = typeof launch.runtime.command === 'string' ? launch.runtime.command.trim() : ''
          if (runtimeCommand && isAbsolute(runtimeCommand)) {
            hostExecutable = runtimeCommand
          }
        }
        let query: ClaudeQuery
        try {
          query = api.query({
            prompt: input,
            options: {
              ...safeNativeOptions,
              ...(hostExecutable ? { pathToClaudeCodeExecutable: hostExecutable } : {}),
              cwd, env, abortController: abort, includePartialMessages: true, enableFileCheckpointing: true,
              sessionId: mode === 'new' ? id : undefined,
              resume: mode === 'new' ? undefined : id,
              continue: false, forkSession: false, resumeSessionAt: undefined,
              persistSession: true,
              mcpServers: record(safeNativeOptions.mcpServers),
              stderr: launch.onStderrLine,
              canUseTool: async (toolName: string, toolInput: RecordValue,
                context: { signal: AbortSignal; toolUseID?: string }) => {
                const question = toolName === 'AskUserQuestion'
                const firstQuestion = question && Array.isArray(toolInput.questions)
                  ? record(toolInput.questions[0])
                  : undefined
                const firstQuestionText = string(firstQuestion?.question) ?? 'Question'
                const questionOptions =
                  firstQuestion && Array.isArray(firstQuestion.options)
                    ? firstQuestion.options
                        .map((entry) => {
                          const opt = record(entry)
                          const label = string(opt.label)
                          if (!label) return null
                          const description = string(opt.description)
                          return {
                            optionId: label,
                            name: label,
                            kind: 'allow_once',
                            ...(description ? { description } : {}),
                          }
                        })
                        .filter((opt): opt is { optionId: string; name: string; kind: string; description?: string } => opt !== null)
                    : []
                const options =
                  question && questionOptions.length > 0
                    ? questionOptions
                    : [
                        { optionId: 'accept', name: 'Allow once', kind: 'allow_once' },
                        { optionId: 'decline', name: 'Decline', kind: 'reject_once' },
                      ]
                const request = { sessionId: id, toolCall: { toolCallId: context.toolUseID, name: toolName,
                  title: question ? firstQuestionText : toolName, rawInput: toolInput }, options,
                  ...(question ? { questions: toolInput.questions } : {}) }
                const resume = handlers.onPauseActivity?.(id)
                try {
                  const outcome = await handlers.onPermission({ sessionId: id, params: request,
                    signal: context.signal, ...(question ? { normalized: { kind: 'question' as const, nonAutoApprovable: true } } : {}) })
                  if (!context.signal.aborted && isAcpPermissionOutcome(outcome, request) && outcome.outcome === 'selected') {
                    if (question) {
                      const answers = outcome.answers
                        ? Object.fromEntries(Object.entries(outcome.answers).map(([key, values]) => [key, values.join(', ')]))
                        : { [firstQuestionText]: outcome.optionId }
                      return { behavior: 'allow', updatedInput: { ...toolInput, answers } }
                    }
                    if (outcome.optionId === 'accept') return { behavior: 'allow', updatedInput: toolInput }
                  }
                  return { behavior: 'deny', message: 'The host declined the request.' }
                } finally {
                  resume?.()
                  handlers.onActivity?.(id)
                }
              },
              onElicitation: async (params: RecordValue, context: { signal: AbortSignal; requestId: string }) => {
                const mode = string(params.mode) ?? 'form'
                const cap = handlers.hostCapabilities?.elicitation
                if (!handlers.onElicitation || !(mode === 'form' ? cap?.form : mode === 'url' && cap?.url)) {
                  return { action: 'cancel' }
                }
                const resume = handlers.onPauseActivity?.(id)
                try {
                  return await handlers.onElicitation({
                    sessionId: id, mode, params, message: string(params.message) ?? '',
                    requestId: context.requestId, signal: context.signal,
                  })
                } finally {
                  resume?.()
                }
              },
              onUserDialog: async (params: RecordValue, context: { signal: AbortSignal; requestId: string }) => {
                const response = await handlers.onNativeRequest?.({
                  method: 'claude/user_dialog', params, sessionId: id, signal: context.signal, requestId: context.requestId,
                })
                return response ?? { behavior: 'cancelled' }
              },
            },
          })
        } catch (error) {
          input.destroy()
          abort.abort()
          throw error
        }
        const session: ClaudeSession = { cwd, input, query, abort, models: [], opening: Promise.resolve(),
          model: string(nativeOptions.model), mode: 'default', nativeOptions }
        sessions.set(id, session)
        session.opening = awaitOperation(Promise.resolve().then(() => query.initializationResult()),
          'claude/initialize_session', timeoutMs, signal)
          .then(async (init) => {
            session.models = parseClaudeModels(init.models)
            const initMode = string(init.permissionMode)
            if (initMode) session.mode = initMode
            if (mcpServers?.length) {
              await awaitOperation(applySessionMcp(session, mcpServers, signal), 'claude/mcp/set', timeoutMs, signal)
            }
            if (Array.isArray(init.commands)) {
              update(id, { sessionUpdate: 'available_commands_update', availableCommands: init.commands })
            }
          })
        void (async () => {
          try {
            for await (const frame of query) {
              if (sessions.get(id) !== session) break
              handlers.onActivity?.(id)
              try { handlers.onNativeNotification?.({ method: `claude/${frame.type}`, params: frame, sessionId: id }) } catch {}
              emitMessage(id, frame, session)
            }
            if (sessions.get(id) === session) closeSession(id)
          } catch (error) {
            if (sessions.get(id) === session) closeSession(id, error instanceof Error ? error : new Error(String(error)))
          }
        })()
        try {
          await session.opening
          if (mode === 'load') await replaySession(api, id, sessionLookup, signal, timeoutMs)
          return {
            sessionId: id,
            modes: buildClaudeModes(session.mode),
            configOptions: buildClaudeConfigOptions(session.models, session.model, session.effort),
          }
        } catch (error) {
        closeSession(id)
          throw error
        }
      }

      function sendPrompt(session: ClaudeSession, id: string, params: RecordValue, priority?: 'now'): string {
        const content = translatePromptToClaudeContent(params)
        if (!content.length) throw new JsonRpcResponseError(-32602, 'Claude SDK requires prompt content')
        const uuid = randomUUID()
        session.input.write({ type: 'user', uuid, session_id: id, parent_tool_use_id: null,
          message: { role: 'user', content }, ...(priority ? { priority } : {}) })
        return uuid
      }

      const abortAll = () => {
        for (const id of sessions.keys()) {
          try { closeSession(id) } catch { /* Continue closing remaining SDK queries. */ }
        }
      }
      lifetime.signal.addEventListener('abort', abortAll, { once: true })

      async function dispatch(method: string, params: RecordValue, signal: AbortSignal, timeoutMs: number): Promise<unknown> {
        signal.throwIfAborted()
        if (method === 'initialize') {
          await sdk()
          return {
            protocolVersion: 1, authMethods: [], agentInfo: { name: 'claude-agent-sdk' },
            agentCapabilities: { loadSession: true, promptCapabilities: { image: true },
              sessionCapabilities: { list: {}, resume: {}, close: {} }, mcpCapabilities: { http: true, sse: true } },
          }
        }
        if (method === 'session/new' || method === 'session/resume' || method === 'session/load') {
          return openSession(params, method === 'session/new' ? 'new' : method === 'session/load' ? 'load' : 'resume', signal, timeoutMs)
        }
        if (method === 'session/list') {
          const cwd = string(params.cwd) ?? launch.cwd
          const offset = Number(params.cursor ?? 0)
          if (!Number.isSafeInteger(offset) || offset < 0) throw new JsonRpcResponseError(-32602, 'Invalid Claude session cursor')
          const limit = 50
          const options = lookup(cwd, record(params.nativeOptions))
          if (isolatedConfig && !options.sessionStore) {
            const rows = listClaudeDiskSessions({ cwd, env, limit: offset + limit + 1 }).slice(offset, offset + limit + 1)
            return { sessions: rows.slice(0, limit), nextCursor: rows.length > limit ? String(offset + limit) : null }
          }
          const rows = await (await sdk()).listSessions({ ...options, offset, limit: limit + 1 })
          return { sessions: rows.slice(0, limit).map((row) => ({
            sessionId: row.sessionId, cwd: row.cwd ?? cwd, title: row.customTitle ?? row.summary ?? null,
            updatedAt: typeof row.lastModified === 'number' ? new Date(row.lastModified).toISOString() : null,
          })), nextCursor: rows.length > limit ? String(offset + limit) : null }
        }
        if (method === 'session/close') {
          closeSession(requiredString(params.sessionId, 'sessionId'))
          return {}
        }

        const { id, session } = requireSession(params.sessionId)
        const { query } = session
        switch (method) {
          case 'session/prompt':
          case 'session/compact': {
            if (session.turn) throw new JsonRpcResponseError(-32000, 'Claude SDK session already has an active turn')
            const instructions = string(params.instructions)
            const prompt = method === 'session/prompt' ? params : {
              prompt: [{ type: 'text', text: instructions ? `/compact ${instructions}` : '/compact' }],
            }
            const result = new Promise<TurnResult>((resolve, reject) => {
              session.turn = {
                resolve,
                reject,
                streamed: new Set(),
                tools: new Set(),
                seenMessageIds: new Set(),
                stepSpend: createTurnSpendAccumulator(true),
              }
              try {
                session.turn.userMessageId = sendPrompt(session, id, prompt)
              } catch (error) {
                session.turn = undefined
                reject(error)
              }
            })
            return awaitOperation(result, method, timeoutMs, signal, () => { void query.interrupt().catch(() => closeSession(id)) })
          }
          case 'session/steer':
            if (!session.turn) throw new JsonRpcResponseError(-32000, 'Claude SDK session has no active turn')
            sendPrompt(session, id, params, 'now')
            return {}
          case 'session/fork': {
            const targetCwd = string(params.cwd) ?? session.cwd
            if (targetCwd !== session.cwd) throw new JsonRpcResponseError(-32602, 'Claude SDK forks stay in the source workspace')
            await session.mcpUpdate
            signal.throwIfAborted()
            const result = await (await sdk()).forkSession(id, { ...mutableLookup(session), upToMessageId: string(params.upToMessageId) })
            return openSession({ sessionId: result.sessionId, cwd: targetCwd, nativeOptions: session.nativeOptions,
              mcpServers: session.mcpServers }, 'resume', signal, timeoutMs)
          }
          case 'session/rewind': {
            const messageId = requiredString(params.userMessageId ?? params.checkpointId, 'userMessageId')
            const result = await query.rewindFiles(messageId, { dryRun: params.dryRun === true })
            if (!result.canRewind && params.dryRun !== true) throw new JsonRpcResponseError(-32000, result.error ?? 'Claude could not rewind these files')
            return result
          }
          case 'session/set_mode': {
            const modeId = requiredString(params.modeId, 'modeId')
            await query.setPermissionMode(modeId)
            session.mode = modeId
            update(id, { sessionUpdate: 'current_mode_update', currentModeId: modeId })
            return {}
          }
          case 'session/set_config_option': {
            const value = requiredString(params.value, 'value')
            if (params.configId === 'model') {
              await query.setModel(value)
              session.model = value
            } else if (params.configId === 'effort' && Object.hasOwn(CLAUDE_EFFORT_THINKING_TOKENS, value)) {
              await query.setMaxThinkingTokens(CLAUDE_EFFORT_THINKING_TOKENS[value])
              session.effort = value
            } else throw new JsonRpcResponseError(-32602, 'Unknown Claude session option or value')
            const configOptions = buildClaudeConfigOptions(session.models, session.model, session.effort)
            update(id, { sessionUpdate: 'config_option_update', configOptions })
            return { configOptions }
          }
          case 'claude/mcp/status': return query.mcpServerStatus()
          case 'claude/mcp/reconnect': return query.reconnectMcpServer(requiredString(params.serverName, 'serverName'))
          case 'claude/mcp/toggle':
            if (typeof params.enabled !== 'boolean') throw new JsonRpcResponseError(-32602, 'enabled must be a boolean')
            return query.toggleMcpServer(requiredString(params.serverName, 'serverName'), params.enabled)
          case 'claude/mcp/set': return query.setMcpServers(record(params.servers))
          case 'claude/task/stop': return query.stopTask(requiredString(params.taskId, 'taskId'))
          case 'claude/account/read': return query.accountInfo()
          case 'claude/session/rename':
            return (await sdk()).renameSession(id, requiredString(params.title, 'title'), mutableLookup(session))
          case 'claude/session/tag':
            return (await sdk()).tagSession(id, params.tag === null ? null : requiredString(params.tag, 'tag'), mutableLookup(session))
          default: throw new JsonRpcResponseError(-32601, `Unsupported Claude Agent SDK method: ${method}`)
        }
      }

      const endpoint: AgentRpcEndpoint = {
        request<T>(method: string, params?: unknown, options?: { timeoutMs?: number; cancellationSignal?: AbortSignal }): Promise<T> {
          const timeoutMs = options?.timeoutMs ?? ACP_SDK_REQUEST_TIMEOUT_MS
          const timeout = new AbortController()
          const caller = options?.cancellationSignal
            ? AbortSignal.any([lifetime.signal, options.cancellationSignal]) : lifetime.signal
          const signal = AbortSignal.any([caller, timeout.signal])
          return awaitOperation(dispatch(method, record(params), signal, timeoutMs) as Promise<T>,
            method, timeoutMs, caller, () => timeout.abort())
        },
        requestWithActivity<T>(method: string, params: unknown, options?: Parameters<AgentRpcEndpoint['requestWithActivity']>[2]) {
          if (method !== 'session/prompt') return endpoint.request<T>(method, params)
          return sdkRequestWithActivity<T, unknown>({
            request: (name, payload, requestOptions) =>
              endpoint.request(name, payload, { ...requestOptions, timeoutMs: 0 }),
          }, method, params, options)
        },
        async notify(method, params) {
          if (method === 'session/cancel') {
            const id = string(record(params).sessionId)
            if (id) await sessions.get(id)?.query.interrupt()
          }
        },
        async closeSessions(ids) {
          const failed: string[] = []
          for (const id of new Set(ids)) {
            try { closeSession(id) } catch { failed.push(id) }
          }
          return failed
        },
        createActivityController: createSdkRequestActivityController,
      }
      return { endpoint, audioInputFor: () => 'transport-unavailable', releaseSession: closeSession, close: () => lifetime.abort() }
    },
  }
}
