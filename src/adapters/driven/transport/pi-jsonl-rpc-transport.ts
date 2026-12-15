import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { AcpConfigOption, AcpConfigOptionValue } from '../../../domain/contracts'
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
import { launchPi, piToolsFor } from './pi-session-tools'
import { NdjsonGuardTransform } from './ndjson-guard-transform'
import { createSdkRequestActivityController } from './sdk-client'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

interface PendingPiCommand {
  resolve: (data: Record<string, unknown>) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

interface ActivePiTurn {
  sessionId: string
  stopReason: string
  turnSpend: TurnSpendAccumulator
  resolve: (result: { stopReason: string }) => void
  reject: (error: Error) => void
  activity?: SdkRequestActivityController
  clearTimers: () => void
}

function parsePiModels(raw: unknown): AcpConfigOptionValue[] {
  const models = asRecord(raw)?.models
  if (!Array.isArray(models)) return []
  const out: AcpConfigOptionValue[] = []
  for (const item of models) {
    const rec = asRecord(item)
    const id = asString(rec?.id)
    if (!id) continue
    const provider = asString(rec?.provider)
    const value = provider ? `${provider}/${id}` : id
    const name = asString(rec?.name) ?? value
    out.push({ value, name })
  }
  return out
}

function buildPiConfigOptions(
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
  if (currentEffort) {
    out.push({
      configId: 'effort',
      name: 'Thinking level',
      category: 'thought_level',
      type: 'select',
      currentValue: currentEffort,
      options: ['off', 'minimal', 'low', 'medium', 'high'].map((v) => ({ value: v, name: v })),
    })
  }
  return out
}

function extractPromptText(params: Record<string, unknown>): string {
  const prompt = params.prompt
  if (!Array.isArray(prompt)) return ''
  const parts: string[] = []
  for (const block of prompt) {
    const rec = asRecord(block)
    if (!rec) continue
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.length > 0) {
      parts.push(rec.text)
    } else if (rec.type === 'resource' && asRecord(rec.resource)?.text) {
      parts.push(String(asRecord(rec.resource)!.text))
    }
  }
  return parts.join('\n')
}

/**
 * Native Pi (`pi --mode rpc`) JSONL-RPC transport implementing `AgentTransportPort`.
 * Speaks Pi's newline-delimited JSON command/event protocol directly over stdio.
 */
export function createPiJsonlRpcTransport(): AgentTransportPort {
  return {
    launch: launchPi,
    connect({ process: managedProcess, handlers }): AgentTransportConnection {
      const tools = piToolsFor(managedProcess)
      let opened = false
      let opening = false
      const child = managedProcess.rawHandle as ChildProcessWithoutNullStreams | undefined
      if (!child) {
        throw new Error('PiJsonlRpcTransport requires a Node ChildProcess handle')
      }

      const pending = new Map<string, PendingPiCommand>()
      const uiControllers = new Map<string, AbortController>()
      let nextCmdId = 1
      let activeSessionId = `pi-${randomUUID()}`
      let models: AcpConfigOptionValue[] = []
      let currentModel: string | undefined
      let currentEffort: string | undefined
      let activeTurn: ActivePiTurn | null = null
      let closed = false
      let lineBuffer = ''

      const writeFrame = (frame: Record<string, unknown>) => {
        if (closed) throw new Error('Pi JSONL-RPC transport is closed')
        const payload = `${JSON.stringify(frame)}\n`
        const queued = typeof child.stdin.writableLength === 'number' ? child.stdin.writableLength : 0
        if (queued + Buffer.byteLength(payload, 'utf8') > 16 * 1024 * 1024) {
          throw new Error('Pi stdin write queue exceeded 16777216 bytes')
        }
        child.stdin.write(payload)
      }

      const emitUpdate = (sessionId: string, update: Record<string, unknown>) => {
        handlers.onActivity?.(sessionId)
        handlers.onSessionUpdate({ sessionId, update })
      }

      const sendCommand = (
        command: string,
        params: Record<string, unknown> = {},
        timeoutMs = ACP_SDK_REQUEST_TIMEOUT_MS,
      ): Promise<Record<string, unknown>> => {
        if (closed) {
          return Promise.reject(new Error(`Pi JSONL-RPC transport closed before ${command}`))
        }
        const id = `pi-${nextCmdId++}`
        return new Promise<Record<string, unknown>>((resolve, reject) => {
          const entry: PendingPiCommand = { resolve, reject }
          if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
            entry.timer = setTimeout(() => {
              if (!pending.delete(id)) return
              reject(new Error(`Pi RPC command timed out after ${timeoutMs}ms: ${command}`))
            }, Math.floor(timeoutMs))
            entry.timer.unref?.()
          }
          pending.set(id, entry)
          try {
            writeFrame({ id, type: command, ...params })
          } catch (error) {
            pending.delete(id)
            if (entry.timer !== undefined) clearTimeout(entry.timer)
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        })
      }

      const handleExtensionUiRequest = async (frame: Record<string, unknown>) => {
        const reqId = asString(frame.id) ?? (typeof frame.id === 'number' ? String(frame.id) : undefined)
        const method = asString(frame.method)
        if (!reqId || !method) return
        const controller = new AbortController()
        uiControllers.set(reqId, controller)

        const sessionId = activeTurn?.sessionId ?? activeSessionId
        const resumeActivity = handlers.onPauseActivity?.(sessionId)
        const resumeTurn = activeTurn?.activity?.pause()
        try {
          if (method === 'confirm') {
            const title = asString(frame.title) ?? 'Confirm action'
            const outcome = await handlers.onPermission({
              sessionId,
              params: {
                sessionId,
                toolCall: { toolCallId: reqId, title, kind: 'other', rawInput: frame },
                options: [
                  { optionId: 'confirm', name: 'Confirm', kind: 'allow_once' },
                  { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
                ],
              },
              signal: controller.signal,
            })
            if (!closed) {
              writeFrame({
                type: 'extension_ui_response',
                id: frame.id,
                confirmed: outcome.outcome === 'selected' && outcome.optionId === 'confirm',
              })
            }
            return
          }

          if (method === 'select' && Array.isArray(frame.options)) {
            const title = asString(frame.title) ?? 'Select option'
            const options = frame.options
              .filter((o): o is string => typeof o === 'string')
              .map((value) => ({ optionId: value, name: value, kind: 'allow_once' }))
            const outcome = await handlers.onPermission({
              sessionId,
              params: {
                sessionId,
                toolCall: { toolCallId: `interaction_${reqId}`, title, kind: 'other', rawInput: frame },
                options,
              },
              signal: controller.signal,
            })
            if (!closed) {
              writeFrame(
                outcome.outcome === 'selected'
                  ? { type: 'extension_ui_response', id: frame.id, value: outcome.optionId }
                  : { type: 'extension_ui_response', id: frame.id, cancelled: true },
              )
            }
            return
          }

          if (!closed) {
            writeFrame({ type: 'extension_ui_response', id: frame.id, cancelled: true })
          }
        } finally {
          uiControllers.delete(reqId)
          resumeTurn?.()
          resumeActivity?.()
          handlers.onActivity?.(sessionId)
        }
      }

      const handleFrame = (frame: Record<string, unknown>) => {
        const type = asString(frame.type)
        if (!type) return

        if (type === 'response') {
          const id = asString(frame.id) ?? (typeof frame.id === 'number' ? String(frame.id) : undefined)
          if (!id) return
          const entry = pending.get(id)
          if (!entry) return
          pending.delete(id)
          if (entry.timer !== undefined) clearTimeout(entry.timer)
          if (frame.success === false) {
            entry.reject(new Error(asString(frame.error) ?? `Pi RPC ${String(frame.command ?? '')} failed`))
          } else {
            entry.resolve(asRecord(frame.data) ?? {})
          }
          return
        }

        if (type === 'extension_ui_request') {
          void handleExtensionUiRequest(frame)
          return
        }

        const sessionId = activeTurn?.sessionId ?? activeSessionId
        activeTurn?.activity?.touch()

        if (type === 'message_update') {
          const ev = asRecord(frame.assistantMessageEvent)
          const evType = asString(ev?.type)
          const delta = typeof ev?.delta === 'string' ? ev.delta : undefined
          if (delta && evType === 'text_delta') {
            emitUpdate(sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: delta },
            })
          } else if (delta && evType === 'thinking_delta') {
            emitUpdate(sessionId, {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: delta },
            })
          }
          return
        }

        if (type === 'tool_execution_start' || type === 'tool_execution_update' || type === 'tool_execution_end') {
          const toolCallId = asString(frame.toolCallId)
          const toolName = asString(frame.toolName) ?? 'tool'
          if (!toolCallId) return
          const isStart = type === 'tool_execution_start'
          const isEnd = type === 'tool_execution_end'
          emitUpdate(sessionId, {
            sessionUpdate: isStart ? 'tool_call' : 'tool_call_update',
            toolCallId,
            title: toolName,
            name: toolName,
            kind: toolName.toLowerCase() === 'bash' ? 'execute' : 'other',
            status: isEnd ? (frame.isError === true ? 'failed' : 'completed') : 'in_progress',
            ...(frame.args !== undefined ? { rawInput: frame.args } : {}),
            ...(frame.result !== undefined ? { rawOutput: frame.result } : {}),
          })
          return
        }

        if (type === 'auto_compaction_start' || type === 'auto_compaction_end') {
          const isStart = type === 'auto_compaction_start'
          const resultObj = asRecord(frame.result)
          const summaryText = asString(resultObj?.summary) ?? asString(frame.summary)
          const errMsg = asString(frame.errorMessage) ?? asString(frame.error)
          const failed = !isStart && (frame.aborted === true || Boolean(errMsg))
          emitUpdate(sessionId, {
            sessionUpdate: 'compaction_update',
            status: isStart ? 'in_progress' : failed ? 'failed' : 'completed',
            ...(summaryText ? { summaryText } : {}),
            ...(failed && errMsg ? { error: errMsg } : {}),
          })
          return
        }

        if (type === 'message_end') {
          const msg = asRecord(frame.message)
          const stop = asString(msg?.stopReason)
          if (activeTurn && stop) {
            activeTurn.stopReason = stop === 'aborted' ? 'cancelled' : stop === 'error' ? 'refusal' : 'end_turn'
          }
          const usage = asRecord(msg?.usage)
          if (usage) {
            const inputTokens = typeof usage.input === 'number' ? usage.input : typeof usage.inputTokens === 'number' ? usage.inputTokens : undefined
            const outputTokens = typeof usage.output === 'number' ? usage.output : typeof usage.outputTokens === 'number' ? usage.outputTokens : undefined
            const cachedReadTokens = typeof usage.cacheRead === 'number' ? usage.cacheRead : typeof usage.cachedReadTokens === 'number' ? usage.cachedReadTokens : undefined
            const cachedWriteTokens = typeof usage.cacheWrite === 'number' ? usage.cacheWrite : typeof usage.cachedWriteTokens === 'number' ? usage.cachedWriteTokens : undefined
            const totalTokens = typeof usage.totalTokens === 'number' ? usage.totalTokens : undefined
            const promptTokens =
              inputTokens !== undefined || cachedReadTokens !== undefined || cachedWriteTokens !== undefined
                ? (inputTokens ?? 0) + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0)
                : undefined
            const usedTokens =
              totalTokens ??
              (inputTokens !== undefined || outputTokens !== undefined || cachedReadTokens !== undefined || cachedWriteTokens !== undefined
                ? (inputTokens ?? 0) + (outputTokens ?? 0) + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0)
                : undefined)
            const costObj = asRecord(usage.cost)
            const costUsd = typeof costObj?.total === 'number' ? costObj.total : typeof usage.costUsd === 'number' ? usage.costUsd : undefined
            let turnSpend: AcpTurnSpend | undefined
            const stepSpend = {
              uncachedInputTokens: inputTokens,
              cachedReadTokens,
              cachedWriteTokens,
              outputTokens,
              costUsd,
            }
            if (activeTurn) {
              activeTurn.turnSpend.addStep(stepSpend)
              turnSpend = activeTurn.turnSpend.snapshot()
            } else {
              const single = createTurnSpendAccumulator(false)
              single.addStep(stepSpend)
              turnSpend = single.snapshot()
            }
            if (usedTokens !== undefined || costUsd !== undefined || turnSpend !== undefined) {
              emitUpdate(sessionId, {
                sessionUpdate: 'context_usage',
                ...(usedTokens !== undefined ? { usedTokens } : {}),
                ...(promptTokens !== undefined ? { promptTokens } : {}),
                ...(inputTokens !== undefined ? { inputTokens } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
                ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
                ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
                ...(turnSpend?.stepCount !== undefined ? { stepCount: turnSpend.stepCount } : {}),
                ...(costUsd !== undefined ? { costUsd } : {}),
                ...(turnSpend ? { turnSpend } : {}),
              })
            }
          }
          return
        }

        if (type === 'agent_end') {
          if (activeTurn) {
            const finished = activeTurn
            activeTurn = null
            finished.clearTimers()
            finished.resolve({ stopReason: finished.stopReason })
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
            handleFrame(JSON.parse(line) as Record<string, unknown>)
          } catch {
            // Already validated by NdjsonGuardTransform.
          }
        }
      })

      const settleClosed = (error: Error) => {
        if (closed) return
        closed = true
        for (const controller of uiControllers.values()) {
          controller.abort('connection_closed')
        }
        uiControllers.clear()
        for (const [id, entry] of pending.entries()) {
          pending.delete(id)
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

      guard.on('end', () => settleClosed(new Error('Pi stdout closed')))
      guard.on('error', (error) =>
        settleClosed(error instanceof Error ? error : new Error(String(error))),
      )
      child.once('exit', (code, signal) =>
        settleClosed(new Error(`Pi process exited (code: ${code}, signal: ${signal})`)),
      )

      const runPrompt = async (
        params: Record<string, unknown>,
        options?: SdkRequestActivityOptions,
      ): Promise<{ stopReason: string }> => {
        const sessionId = asString(params.sessionId) ?? activeSessionId
        if (opening || sessionId !== activeSessionId) throw new Error('Pi session is no longer active')
        if (activeTurn) {
          throw new Error(`Pi session ${sessionId} already has an active turn`)
        }
        const message = extractPromptText(params)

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

        const turnPromise = new Promise<{ stopReason: string }>((resolve, reject) => {
          const state: ActivePiTurn = {
            sessionId,
            stopReason: 'end_turn',
            turnSpend: createTurnSpendAccumulator(false),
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
            void sendCommand('abort', {}, 5_000).catch(() => undefined)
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
          await sendCommand('prompt', { message }, ACP_SDK_REQUEST_TIMEOUT_MS)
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
            const state = await sendCommand('get_state', {}, options?.timeoutMs)
            const sid = asString(state.sessionId) ?? asString(state.sessionFile)
            if (sid) activeSessionId = sid
            const modelRec = asRecord(state.model)
            const modelId = asString(modelRec?.id)
            const modelProvider = asString(modelRec?.provider)
            if (modelId) {
              currentModel = modelProvider ? `${modelProvider}/${modelId}` : modelId
            }
            const effort = asString(state.thinkingLevel)
            if (effort) currentEffort = effort

            const [modelsRes, commandsRes] = await Promise.all([
              sendCommand('get_available_models', {}, 8_000).catch(() => null),
              sendCommand('get_commands', {}, 8_000).catch(() => null),
            ])
            models = parsePiModels(modelsRes)
            const rawCommands = asRecord(commandsRes)?.commands
            if (Array.isArray(rawCommands) && rawCommands.length > 0) {
              if (tools) tools.available = rawCommands.some(c => asRecord(c)?.name === tools.command)
              const availableCommands = rawCommands
                .filter(c => asRecord(c)?.name !== tools?.command)
                .map((c) => {
                  const r = asRecord(c)
                  const name = asString(r?.name)
                  return name ? { name, ...(asString(r?.description) ? { description: asString(r?.description) } : {}) } : null
                })
                .filter(Boolean)
              if (availableCommands.length > 0) {
                emitUpdate(activeSessionId, {
                  sessionUpdate: 'available_commands_update',
                  availableCommands,
                })
              }
            }

            const response: AgentInitializeResponse = {
              protocolVersion: 1,
              authMethods: [],
              agentInfo: { name: 'pi-rpc' },
              agentCapabilities: {
                ...(tools?.available ? { _meta: { toolsMode: { values: ['native', 'ptc'] } } } : {}),
                loadSession: false,
                sessionCapabilities: {},
                promptCapabilities: { image: true, embeddedContext: true },
                mcpCapabilities: { http: false },
              },
            }
            return response as T
          }

          if (method === 'session/new' || method === 'session/resume' || method === 'session/load') {
            if (opening || activeTurn) throw new Error('Pi session is busy')
            opening = true
            try {
              if (opened) {
                const result = await sendCommand('new_session', {}, options?.timeoutMs)
                if (result.cancelled === true) throw new Error('Pi session switch cancelled')
                // Invalidate old handles even if reading the new state fails.
                activeSessionId = randomUUID()
                const state = await sendCommand('get_state', {}, options?.timeoutMs)
                activeSessionId = asString(state.sessionId) ?? asString(state.sessionFile) ?? activeSessionId
              }
              opened = true
              await tools?.open(rec, message => sendCommand('prompt', { message }, options?.timeoutMs))
            } finally {
              opening = false
            }
            return {
              sessionId: activeSessionId,
              configOptions: buildPiConfigOptions(models, currentModel, currentEffort),
            } as T
          }

          if (method.startsWith('session/') && (opening || (rec.sessionId && rec.sessionId !== activeSessionId))) {
            throw new Error('Pi session is no longer active')
          }
          if (method === 'session/set_config_option') {
            const configId = asString(rec.configId)
            const value = typeof rec.value === 'string' ? rec.value : undefined
            if (configId === 'model' && value) {
              const slash = value.indexOf('/')
              const payload =
                slash > 0
                  ? { provider: value.slice(0, slash), modelId: value.slice(slash + 1) }
                  : { modelId: value }
              await sendCommand('set_model', payload, options?.timeoutMs)
              currentModel = value
            } else if (configId === 'effort' && value) {
              await sendCommand('set_thinking_level', { level: value }, options?.timeoutMs)
              currentEffort = value
            }
            const configOptions = buildPiConfigOptions(models, currentModel, currentEffort)
            emitUpdate(activeSessionId, { sessionUpdate: 'config_option_update', configOptions })
            return { configOptions } as T
          }

          if (method === 'session/prompt') {
            return (await runPrompt(rec)) as T
          }

          if (method === 'session/steer') {
            const message = extractPromptText(rec)
            return (await sendCommand('steer', { message }, options?.timeoutMs)) as T
          }

          if (method === 'session/compact') {
            const instructions = asString(rec.instructions)
            const sessionId = asString(rec.sessionId) ?? activeSessionId
            const compactionId = `pi-compact-${Date.now()}`
            emitUpdate(sessionId, {
              sessionUpdate: 'compaction_update',
              compactionId,
              status: 'in_progress',
            })
            try {
              const res = await sendCommand(
                'compact',
                instructions ? { customInstructions: instructions } : {},
                options?.timeoutMs,
              )
              const summaryText = asString(asRecord(res)?.summary)
              emitUpdate(sessionId, {
                sessionUpdate: 'compaction_update',
                compactionId,
                status: 'completed',
                ...(summaryText ? { summaryText } : {}),
              })
              return res as T
            } catch (error) {
              emitUpdate(sessionId, {
                sessionUpdate: 'compaction_update',
                compactionId,
                status: 'failed',
                error: error instanceof Error ? error.message : String(error),
              })
              throw error
            }
          }

          if (method === 'session/close') {
            return {} as T
          }

          if (method.startsWith('pi/')) {
            return (await sendCommand(method.slice('pi/'.length), rec, options?.timeoutMs)) as T
          }

          throw new Error(`Unsupported Pi JSONL-RPC method: ${method}`)
        },

        async requestWithActivity<T = unknown>(
          method: string,
          params: unknown,
          options?: SdkRequestActivityOptions,
        ): Promise<T> {
          if (method === 'session/prompt') {
            return (await runPrompt(asRecord(params) ?? {}, options)) as T
          }
          return await this.request<T>(method, params, {
            timeoutMs: options?.maxDurationMs || options?.idleTimeoutMs || ACP_SDK_REQUEST_TIMEOUT_MS,
          })
        },

        async notify(method: string, params?: unknown): Promise<void> {
          const sessionId = asString(asRecord(params)?.sessionId)
          if (method === 'session/cancel' && !opening && (!sessionId || sessionId === activeSessionId)) {
            await sendCommand('abort', {}, 5_000).catch(() => undefined)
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
          settleClosed(new Error('Pi JSONL-RPC transport closed'))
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
