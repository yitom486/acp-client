import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import type { AcpConfigOption, AcpConfigOptionValue } from '../../../domain/contracts'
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
  resolve: (result: { stopReason: string; result?: unknown }) => void
  reject: (error: Error) => void
  activity?: SdkRequestActivityController
  clearTimers: () => void
}

function parseClaudeModels(raw: unknown): AcpConfigOptionValue[] {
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

function buildClaudeConfigOptions(
  models: readonly AcpConfigOptionValue[],
  currentModel?: string,
): AcpConfigOption[] {
  if (models.length === 0 && !currentModel) return []
  return [
    {
      configId: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      ...(currentModel ? { currentValue: currentModel } : models[0] ? { currentValue: models[0].value } : {}),
      ...(models.length > 0 ? { options: [...models] } : {}),
    },
  ]
}

function translatePromptToClaudeContent(params: Record<string, unknown>): Record<string, unknown>[] {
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

function mapClaudeResultStopReason(frame: Record<string, unknown>): string {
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
      let supportedModels: AcpConfigOptionValue[] = []
      let claudeVersion: string | undefined
      let activeTurn: ActiveTurnState | null = null
      let closed = false
      let lineBuffer = ''

      const writeFrame = (frame: Record<string, unknown>): void => {
        if (closed) throw new Error('Claude stream-json transport is closed')
        child.stdin.write(`${JSON.stringify(frame)}\n`)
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

        if (type === 'system' && frame.subtype === 'init') {
          const model = asString(frame.model)
          if (model) currentModel = model
          const ver = asString(frame.claude_code_version)
          if (ver) claudeVersion = ver
          if (Array.isArray(frame.slash_commands) && frame.slash_commands.length > 0) {
            const availableCommands = frame.slash_commands
              .filter((cmd): cmd is string => typeof cmd === 'string' && cmd.trim().length > 0)
              .map((name) => ({ name }))
            if (availableCommands.length > 0) {
              emitUpdate(sessionId, {
                sessionUpdate: 'available_commands_update',
                availableCommands,
              })
            }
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
            const initModel = asString(initRes.model)
            if (initModel) currentModel = initModel
            const response: AgentInitializeResponse = {
              protocolVersion: 1,
              authMethods: [],
              agentInfo: {
                name: 'claude-code',
                version: claudeVersion ?? asString(initRes.version),
              },
              agentCapabilities: {
                loadSession: false,
                sessionCapabilities: {
                  resume: {},
                },
                promptCapabilities: {
                  image: true,
                  audio: false,
                  embeddedContext: true,
                },
                mcpCapabilities: {
                  http: false,
                },
              },
            }
            return response as T
          }

          if (method === 'session/new' || method === 'session/resume' || method === 'session/load') {
            const requestedId = asString(rec.sessionId)
            if (requestedId) {
              activeSessionId = requestedId
            }
            return {
              sessionId: activeSessionId,
              configOptions: buildClaudeConfigOptions(supportedModels, currentModel),
            } as T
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
              const configOptions = buildClaudeConfigOptions(supportedModels, currentModel)
              emitUpdate(activeSessionId, { sessionUpdate: 'config_option_update', configOptions })
              return { configOptions } as T
            }
            return { configOptions: buildClaudeConfigOptions(supportedModels, currentModel) } as T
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
