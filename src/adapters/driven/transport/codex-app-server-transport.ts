import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { AcpConfigOption, AcpConfigOptionValue } from '../../../domain/contracts'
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
import { NdjsonJsonRpcPeer } from './ndjson-jsonrpc-peer'
import { createSdkRequestActivityController } from './sdk-client'

const CODEX_APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
])

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

interface CodexModelEntry {
  id: string
  name: string
  efforts: string[]
  isDefault?: boolean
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
    models.push({ id, name, efforts, isDefault: rec.isDefault === true })
  }
  return models
}

function buildCodexConfigOptions(
  models: readonly CodexModelEntry[],
  currentModel?: string,
  currentEffort?: string,
): AcpConfigOption[] {
  const out: AcpConfigOption[] = []
  const resolvedModel =
    currentModel ??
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
  if (efforts.length > 0 || currentEffort) {
    out.push({
      configId: 'effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      ...(currentEffort ? { currentValue: currentEffort } : {}),
      ...(efforts.length > 0
        ? { options: efforts.map((e) => ({ value: e, name: e })) }
        : {}),
    })
  }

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
    connect({ process: managedProcess, handlers, clientInfo }): AgentTransportConnection {
      const child = managedProcess.rawHandle as ChildProcessWithoutNullStreams | undefined
      if (!child) {
        throw new Error('CodexAppServerTransport requires a Node ChildProcess handle')
      }

      let cachedModels: CodexModelEntry[] = []
      const sessionOptions = new Map<string, { model?: string; effort?: string }>()
      const activeTurns = new Map<string, ActiveTurnWaiter>()

      const emitUpdate = (sessionId: string, update: Record<string, unknown>) => {
        handlers.onActivity?.(sessionId)
        handlers.onSessionUpdate({ sessionId, update })
      }

      const handleNotification = (method: string, params: Record<string, unknown>) => {
        const threadId = asString(params.threadId) ?? asString(asRecord(params.thread)?.id)
        if (!threadId) return

        const active = activeTurns.get(threadId)
        active?.activity?.touch()

        if (method === 'item/agentMessage/delta') {
          const delta = typeof params.delta === 'string' ? params.delta : undefined
          if (delta) {
            emitUpdate(threadId, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: delta },
            })
          }
          return
        }

        if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
          const delta = typeof params.delta === 'string' ? params.delta : undefined
          if (delta) {
            emitUpdate(threadId, {
              sessionUpdate: 'agent_thought_chunk',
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
          const last = asRecord(usage.last) ?? asRecord(usage.total) ?? usage
          const total =
            typeof last.totalTokens === 'number'
              ? last.totalTokens
              : typeof last.total_tokens === 'number'
                ? last.total_tokens
                : undefined
          const inputTokens =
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
          const maxTokens =
            typeof usage.modelContextWindow === 'number'
              ? usage.modelContextWindow
              : typeof usage.contextWindow === 'number'
                ? usage.contextWindow
                : undefined
          const usedTokens =
            total ?? (inputTokens !== undefined ? inputTokens + (outputTokens ?? 0) : undefined)
          if (usedTokens !== undefined || maxTokens !== undefined) {
            emitUpdate(threadId, {
              sessionUpdate: 'context_usage',
              ...(usedTokens !== undefined ? { usedTokens } : {}),
              ...(maxTokens !== undefined ? { maxTokens } : {}),
              ...(inputTokens !== undefined ? { inputTokens } : {}),
              ...(outputTokens !== undefined ? { outputTokens } : {}),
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

        if (method === 'item/started' || method === 'item/completed') {
          const item = asRecord(params.item)
          const itemType = asString(item?.type)
          const itemId = asString(item?.id)
          if (!item || !itemType || !itemId) return
          if (itemType === 'agentMessage' || itemType === 'userMessage' || itemType === 'reasoning') {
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
            rawInput: item,
            ...(isStarted ? {} : { rawOutput: item }),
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
          }
          return
        }

        if (method === 'turn/completed') {
          const turn = asRecord(params.turn)
          if (active) {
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
          const errMessage =
            asString(params.message) ??
            asString(asRecord(params.error)?.message) ??
            'Codex app-server reported an error'
          if (params.willRetry === true) {
            emitUpdate(threadId, {
              sessionUpdate: 'provider_notice',
              kind: 'retry',
              message: errMessage,
            })
            return
          }
          if (active) {
            activeTurns.delete(threadId)
            active.clearTimers()
            active.reject(new Error(errMessage))
          }
        }
      }

      const handleServerRequest = async (
        method: string,
        params: Record<string, unknown>,
        context: { id: string | number; signal: AbortSignal },
      ): Promise<unknown> => {
        if (CODEX_APPROVAL_METHODS.has(method)) {
          const threadId = asString(params.threadId)
          const itemId = asString(params.itemId) ?? String(context.id)
          const title =
            asString(params.command) ??
            asString(params.reason) ??
            method
          const options = mapCodexApprovalOptions(params)
          const acpParams: Record<string, unknown> = {
            sessionId: threadId,
            toolCall: {
              toolCallId: itemId,
              title,
              kind: method === 'item/fileChange/requestApproval' ? 'edit' : 'execute',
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
            if (outcome.outcome === 'selected' && outcome.optionId) {
              return { decision: outcome.optionId }
            }
            return { decision: 'cancel' }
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

        throw new Error(`Unsupported codex app-server request: ${method}`)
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

        const accountRec = asRecord(accountResult)
        const needsAuth =
          accountRec?.requiresOpenaiAuth === true && !accountRec?.account

        const serverInfo = asRecord(rawInit?.serverInfo) ?? asRecord(rawInit?.agentInfo)
        return {
          protocolVersion: 1,
          authMethods: needsAuth
            ? [{ id: 'chatgpt', name: 'Codex / ChatGPT Sign-in' }]
            : [],
          agentInfo: {
            name: asString(serverInfo?.name) ?? 'codex-app-server',
            version: asString(serverInfo?.version) ?? asString(rawInit?.version),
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
              audio: false,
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
        const rpcParams: Record<string, unknown> =
          mode === 'resume'
            ? { threadId: asString(params.sessionId), cwd }
            : { cwd, threadSource: 'user' }
        if (Array.isArray(params.mcpServers) && params.mcpServers.length > 0) {
          const mcpConfig: Record<string, Record<string, unknown>> = {}
          for (const entry of params.mcpServers) {
            const s = asRecord(entry)
            const name = asString(s?.name)
            if (!name || !s) continue
            if (asString(s.url)) {
              mcpConfig[name] = {
                url: asString(s.url),
                ...(Array.isArray(s.headers) ? { headers: s.headers } : {}),
              }
            } else if (asString(s.command)) {
              mcpConfig[name] = {
                command: asString(s.command),
                ...(Array.isArray(s.args) ? { args: s.args } : {}),
                ...(Array.isArray(s.env) ? { env: s.env } : {}),
              }
            }
          }
          if (Object.keys(mcpConfig).length > 0) {
            rpcParams.config = { mcp_servers: mcpConfig }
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
        const model = asString(res?.model)
        const effort = asString(res?.reasoningEffort) ?? asString(res?.effort)
        sessionOptions.set(threadId, { model, effort })
        return {
          sessionId: threadId,
          configOptions: buildCodexConfigOptions(cachedModels, model, effort),
        }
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
            resolve,
            reject,
            activity: options?.activity,
            clearTimers,
          }
          activeTurns.set(threadId, waiter)

          const triggerTimeout = (kind: 'idle' | 'max_duration', durationMs: number) => {
            if (!activeTurns.delete(threadId)) return
            clearTimers()
            if (waiter.turnId) {
              void peer.request('turn/interrupt', { threadId, turnId: waiter.turnId }, { timeoutMs: 5_000 }).catch(() => undefined)
            }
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
                  if (pausedCount === 0 && activeTurns.has(threadId)) rearm()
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
          const startRes = asRecord(
            await peer.request(
              'turn/start',
              {
                threadId,
                input,
                ...(opts?.model ? { model: opts.model } : {}),
                ...(opts?.effort ? { effort: opts.effort } : {}),
              },
              { timeoutMs: ACP_SDK_REQUEST_TIMEOUT_MS },
            ),
          )
          const turnId = asString(asRecord(startRes?.turn)?.id)
          const waiter = activeTurns.get(threadId)
          if (waiter && turnId) {
            waiter.turnId = turnId
          }
        } catch (error) {
          const waiter = activeTurns.get(threadId)
          if (waiter) {
            activeTurns.delete(threadId)
            waiter.clearTimers()
          }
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
            const threadId = asString(opened.sessionId)
            if (threadId) {
              const threadData = asRecord(
                await peer
                  .request('thread/read', { threadId, includeTurns: true }, { timeoutMs: options?.timeoutMs ?? 15_000 })
                  .catch(() => null),
              )
              const thread = asRecord(threadData?.thread) ?? threadData
              const turns = Array.isArray(thread?.turns) ? thread.turns : []
              for (const rawTurn of turns) {
                const items = Array.isArray(asRecord(rawTurn)?.items) ? (asRecord(rawTurn)!.items as unknown[]) : []
                for (const rawItem of items) {
                  const item = asRecord(rawItem)
                  const type = asString(item?.type)
                  const text = asString(item?.text)
                  if (type === 'userMessage' && text) {
                    emitUpdate(threadId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } })
                  } else if (type === 'agentMessage' && text) {
                    emitUpdate(threadId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
                  }
                }
              }
            }
            return opened as T
          }
          if (method === 'session/delete') {
            const threadId = asString(rec.sessionId)
            if (threadId) {
              sessionOptions.delete(threadId)
              await peer.request('thread/archive', { threadId }, { timeoutMs: options?.timeoutMs ?? 10_000 })
            }
            return {} as T
          }
          if (method === 'session/steer') {
            const threadId = asString(rec.sessionId)
            if (!threadId) throw new Error('session/steer requires sessionId')
            const active = activeTurns.get(threadId)
            const input = translatePromptBlocksToCodexInput(rec)
            return (await peer.request(
              'turn/steer',
              {
                threadId,
                ...(active?.turnId ? { expectedTurnId: active.turnId } : {}),
                input,
              },
              options,
            )) as T
          }
          if (method === 'session/fork') {
            const threadId = asString(rec.sessionId)
            if (!threadId) throw new Error('session/fork requires sessionId')
            const forked = asRecord(
              await peer.request(
                'thread/fork',
                {
                  threadId,
                  ...(asString(rec.cwd) ? { cwd: asString(rec.cwd) } : {}),
                },
                options,
              ),
            )
            const forkedId = asString(asRecord(forked?.thread)?.id) ?? asString(forked?.threadId)
            if (!forkedId) throw new Error('codex app-server thread/fork returned no thread id')
            const prevOpts = sessionOptions.get(threadId)
            const model = asString(forked?.model) ?? prevOpts?.model
            const effort = asString(forked?.reasoningEffort) ?? asString(forked?.effort) ?? prevOpts?.effort
            sessionOptions.set(forkedId, { model, effort })
            return {
              sessionId: forkedId,
              configOptions: buildCodexConfigOptions(cachedModels, model, effort),
            } as T
          }
          if (method === 'session/rewind') {
            const threadId = asString(rec.sessionId)
            if (!threadId) throw new Error('session/rewind requires sessionId')
            const numTurns = typeof rec.numTurns === 'number' && rec.numTurns > 0 ? Math.floor(rec.numTurns) : 1
            return (await peer.request('thread/rollback', { threadId, numTurns }, options)) as T
          }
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
              }).catch(() => ({ data: [], nextCursor: null })),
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
                  updatedAt: asString(r?.updatedAt) ?? null,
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
          if (method === 'session/set_config_option') {
            const threadId = asString(rec.sessionId)
            const configId = asString(rec.configId)
            const value = typeof rec.value === 'string' ? rec.value : undefined
            if (threadId && configId && value) {
              const prev = sessionOptions.get(threadId) ?? {}
              const next =
                configId === 'model'
                  ? { ...prev, model: value }
                  : configId === 'effort'
                    ? { ...prev, effort: value }
                    : prev
              sessionOptions.set(threadId, next)
              const configOptions = buildCodexConfigOptions(cachedModels, next.model, next.effort)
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
            if (threadId && active?.turnId) {
              await peer
                .request('turn/interrupt', { threadId, turnId: active.turnId }, { timeoutMs: 5_000 })
                .catch(() => undefined)
            }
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
