#!/usr/bin/env node
import * as readline from 'node:readline'
import { randomUUID } from 'node:crypto'
import { ACP_CLIENT_VERSION } from '../../../version'
import { getDefaultRuntimeRegistry } from '../../../bootstrap/default-ports'
import { clientError } from '../../../application/client-error'
import {
  emptyAcpAuthPreflight,
  type AcpConnectionStatus,
  type AcpErrorStage,
  type AcpPermissionOutcome,
  type AppError,
} from '../../../domain/contracts'
import { parseAcpConfigOptions } from '../../../domain/session/config-options'
import { isAcpPermissionOutcome } from '../../../domain/session/permission'
import { AcpClient, AcpSessionHandle } from '../sdk/acp-client'

// Redirect standard console.log/info/warn to stderr to keep stdout strictly for JSON-RPC
console.log = (...args) => console.error('[acp-engine:log]', ...args)
console.info = (...args) => console.error('[acp-engine:info]', ...args)
console.warn = (...args) => console.error('[acp-engine:warn]', ...args)

function sendNotification(method: string, params: unknown) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
}

function sendResponse(id: string | number, result: unknown) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}

function sendError(id: string | number | null, code: number, message: string, data?: unknown) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, data } }) + '\n')
}

function sendClientError(id: string | number, error: AppError, fallback = -32000) {
  const codes = {
    ACP_NOT_CONNECTED: -32002,
    ACP_UNSUPPORTED: -32601,
    INVALID_ARGUMENT: -32602,
    CANCELLED: -32800,
    UNAUTHORIZED: -32000,
  } as const
  sendError(id, codes[error.code as keyof typeof codes] ?? fallback, error.message, error)
}

function sendClientUnavailable(id: string | number, stage: AcpErrorStage) {
  sendClientError(id, clientError(stage, 'ACP_NOT_CONNECTED', 'Client not connected'))
}

function sendSessionUnavailable(id: string | number, stage: AcpErrorStage, sessionId: unknown) {
  sendClientError(id, {
    ...clientError(stage, 'INVALID_STATE', `Session ${sessionId} not found`),
    nextAction: 'check_session',
  }, -32004)
}

let client: AcpClient | null = null
let connectionGeneration = 0
const activeSessions = new Map<string, AcpSessionHandle>()
type PermissionCancellation = 'agent_cancelled' | 'session_cancelled' | 'connection_closed' | 'timeout'
const pendingPermissions = new Map<string, {
  params: Record<string, unknown>
  finish: (outcome: AcpPermissionOutcome, reason?: PermissionCancellation) => void
}>()

function cancelPermissionsOnDisconnect() {
  for (const pending of pendingPermissions.values()) {
    pending.finish({ outcome: 'cancelled' }, 'connection_closed')
  }
}

function detachClient() {
  const previous = client
  client = null
  activeSessions.clear()
  cancelPermissionsOnDisconnect()
  return previous
}

function extractModelOptions(rawConfigOptions: unknown) {
  const parsed = parseAcpConfigOptions(rawConfigOptions)
  let currentModelId: string | null = null
  let currentReasoningEffort: string | null = null
  const models: Array<{ value: string; name: string; description?: string }> = []
  const extraOptions: Array<any> = []

  for (const opt of parsed) {
    if (opt.configId === 'model') {
      currentModelId = typeof opt.currentValue === 'string' ? opt.currentValue : null
      if (opt.options) {
        for (const item of opt.options) {
          models.push({
            value: item.value,
            name: item.name,
            description: item.description,
          })
        }
      }
    } else if (opt.configId === 'reasoning_effort') {
      currentReasoningEffort = typeof opt.currentValue === 'string' ? opt.currentValue : null
      extraOptions.push({
        id: opt.configId,
        name: opt.name,
        kind: {
          Select: {
            current: currentReasoningEffort,
            options: (opt.options ?? []).map((o) => ({
              value: o.value,
              name: o.name,
              description: o.description,
            })),
          },
        },
      })
    } else {
      if (opt.type === 'boolean') {
        extraOptions.push({
          id: opt.configId,
          name: opt.name,
          kind: {
            Boolean: {
              current: Boolean(opt.currentValue),
            },
          },
        })
      } else if (opt.options && opt.options.length > 0) {
        extraOptions.push({
          id: opt.configId,
          name: opt.name,
          kind: {
            Select: {
              current: typeof opt.currentValue === 'string' ? opt.currentValue : null,
              options: opt.options.map((o) => ({
                value: o.value,
                name: o.name,
                description: o.description,
              })),
            },
          },
        })
      }
    }
  }

  return {
    current_model_id: currentModelId,
    current_reasoning_effort: currentReasoningEffort,
    models,
    extra_options: extraOptions,
  }
}

async function handleRpcRequest(id: string | number, method: string, params: any) {
  switch (method) {
    case 'ping': {
      sendResponse(id, { message: 'pong', timestamp: Date.now() })
      break
    }

    case 'runtimes/list': {
      const registry = getDefaultRuntimeRegistry()
      const runtimes = registry.list().map((plugin) => {
        const auth = plugin.auth?.probeAuth?.() ?? emptyAcpAuthPreflight()
        return {
          id: plugin.manifest.id,
          name: plugin.manifest.name,
          looksLoggedIn: auth.looksLoggedIn,
        }
      })
      sendResponse(id, { runtimes })
      break
    }

    case 'status/get': {
      let activeSessionId: string | null = null
      let modelOptions: any = null
      for (const [sId, handle] of activeSessions.entries()) {
        activeSessionId = sId
        if (handle.configOptions) {
          modelOptions = extractModelOptions(handle.configOptions)
        }
        break
      }
      sendResponse(id, {
        status: client?.currentStatus ?? 'disconnected',
        connected: client?.currentStatus === 'connected',
        sessionId: activeSessionId,
        modelOptions,
      })
      break
    }

    case 'client/connect': {
      const generation = ++connectionGeneration
      try {
        try {
          await detachClient()?.disconnect()
        } catch {
          // A connection can still be replaced when cleanup reports an error.
        }
        if (generation !== connectionGeneration) {
          sendError(id, -32800, 'Connection request superseded')
          return
        }

        const {
          runtime,
          workspaceRoot,
          clientInfo,
          dataDir,
          proxy,
          env,
          customCommand,
          customArgs,
          requestTimeoutMs,
          promptIdleTimeoutMs,
          promptMaxDurationMs,
          permissionTimeoutMs,
          quotaCacheTtlMs,
          maxReadBytes,
          terminalOutputByteLimit,
          hostCapabilities,
          resources,
        } = params ?? {}
        const effectivePermissionTimeoutMs =
          typeof permissionTimeoutMs === 'number' && Number.isFinite(permissionTimeoutMs) && permissionTimeoutMs >= 0
            ? permissionTimeoutMs
            : 300_000
        const next = new AcpClient({
          runtime: customCommand
            ? {
                id: runtime ?? 'custom',
                name: runtime ?? 'Custom Agent',
                description: 'Custom command launched via acp-engine',
                command: customCommand,
                args: Array.isArray(customArgs) ? customArgs : [],
                requiredEnvKeys: [],
              }
            : runtime ?? 'codex-acp',
          workspaceRoot: workspaceRoot ?? process.cwd(),
          clientInfo: clientInfo ?? { name: 'acp-engine', version: ACP_CLIENT_VERSION },
          dataDir,
          proxy,
          env,
          requestTimeoutMs,
          promptIdleTimeoutMs,
          promptMaxDurationMs,
          quotaCacheTtlMs,
          maxReadBytes,
          terminalOutputByteLimit,
          hostCapabilities,
          resources,
          callbacks: {
            onStatusChange: (status: AcpConnectionStatus, detail?: string) => {
              if (generation !== connectionGeneration) return
              if (status === 'disconnected') cancelPermissionsOnDisconnect()
              sendNotification('status/change', { status, detail })
            },
            onSessionUpdate: (update: Record<string, unknown>) => {
              if (generation !== connectionGeneration) return
              sendNotification('session/update', update)
            },
            onSessionEvent: (event) => {
              if (generation === connectionGeneration) sendNotification('session/event', event)
            },
            onStderrLine: (line: string) => {
              if (generation !== connectionGeneration) return
              sendNotification('stderr/line', { line })
            },
            onPermissionRequest: async ({ sessionId, toolCall, params: permParams, signal }) => {
              if (generation !== connectionGeneration || signal.aborted) return { outcome: 'cancelled' }
              const requestId = `req_${randomUUID()}`
              return new Promise<AcpPermissionOutcome>((resolve) => {
                let timer: ReturnType<typeof setTimeout> | undefined
                const finish = (outcome: AcpPermissionOutcome, reason?: PermissionCancellation) => {
                  if (!pendingPermissions.delete(requestId)) return
                  if (timer !== undefined) clearTimeout(timer)
                  signal.removeEventListener('abort', onAbort)
                  if (reason) sendNotification('permission/cancelled', { requestId, sessionId, reason })
                  resolve(outcome)
                }
                const onAbort = () => finish({ outcome: 'cancelled' },
                  signal.reason === 'session_cancelled' || signal.reason === 'connection_closed' ? signal.reason : 'agent_cancelled')
                if (effectivePermissionTimeoutMs > 0) {
                  timer = setTimeout(() => finish({ outcome: 'cancelled' }, 'timeout'), effectivePermissionTimeoutMs)
                  timer.unref()
                }
                pendingPermissions.set(requestId, { params: permParams, finish })
                signal.addEventListener('abort', onAbort, { once: true })
                sendNotification('permission/request', {
                  requestId, sessionId, toolCall, params: permParams, options: permParams.options,
                })
              })
            },
            onLog: (level, msg, meta) => {
              console.error(`[acp:${level}]`, msg, meta ?? '')
            },
          },
        })
        client = next

        const connectResult = await next.connect()
        if (generation !== connectionGeneration) {
          sendError(id, -32800, 'Connection request superseded')
          return
        }
        if (!connectResult.ok) {
          sendClientError(id, connectResult.error, -32001)
          return
        }

        sendResponse(id, {
          success: true,
          status: next.currentStatus,
          initResponse: connectResult.value.init,
        })
      } catch (err: any) {
        sendError(id, -32000, err?.message ?? String(err))
      }
      break
    }

    case 'client/authenticate': {
      if (!client) {
        return sendClientUnavailable(id, 'authenticate')
      }
      const { methodId } = params ?? {}
      if (typeof methodId !== 'string' || !methodId.trim()) {
        sendError(id, -32602, 'client/authenticate needs a methodId')
        return
      }
      const result = await client.authenticate(methodId)
      if (!result.ok) {
        sendClientError(id, result.error)
        return
      }
      sendResponse(id, { success: true })
      break
    }

    case 'session/open': {
      try {
        const current = client
        if (!current) {
          return sendClientUnavailable(id, 'open_session')
        }

        const { resumeSessionId, restorePolicy, mcpServers, codeMode } = params ?? {}
        const sessionResult = await current.createSession({
          resumeSessionId: resumeSessionId ?? null,
          restorePolicy,
          mcpServers: mcpServers ?? [],
          codeMode,
        })

        if (!sessionResult.ok) {
          sendClientError(id, sessionResult.error, -32003)
          return
        }

        const handle = sessionResult.value
        if (client !== current || !current.isConnected) {
          sendError(id, -32800, 'Connection changed while opening session')
          return
        }
        activeSessions.set(handle.sessionId, handle)
        const availableCommands = await current.waitForAvailableCommands(handle.sessionId, 150)
        if (client !== current || !current.isConnected || activeSessions.get(handle.sessionId) !== handle) {
          sendError(id, -32800, 'Connection or session changed while opening session')
          return
        }
        sendResponse(id, {
          sessionId: handle.sessionId,
          restoreMethod: handle.restoreMethod,
          openReport: handle.openReport,
          resourceReport: handle.resourceReport,
          ...(availableCommands ? { availableCommands } : {}),
          configOptions: handle.configOptions,
          modelOptions: extractModelOptions(handle.configOptions),
        })
      } catch (err: any) {
        sendError(id, -32000, err?.message ?? String(err))
      }
      break
    }

    case 'session/prompt': {
      try {
        const { sessionId, promptText, timeoutMs, idleTimeoutMs, maxDurationMs, images } = params ?? {}
        const session = activeSessions.get(sessionId)
        if (!session) {
          return sendSessionUnavailable(id, 'prompt', sessionId)
        }

        const promptResult = await session.prompt(promptText, { timeoutMs, idleTimeoutMs, maxDurationMs, images })
        if (!promptResult.ok) {
          sendClientError(id, promptResult.error, -32005)
          return
        }

        sendResponse(id, { result: promptResult.value })
      } catch (err: any) {
        sendError(id, -32000, err?.message ?? String(err))
      }
      break
    }

    case 'agent/request': {
      if (!client) {
        return sendClientUnavailable(id, 'agent_request')
      }
      const { method: agentMethod, params: agentParams } = params ?? {}
      const result = await client.requestAgent(agentMethod, agentParams ?? {})
      if (!result.ok) return sendClientError(id, result.error)
      sendResponse(id, { result: result.value ?? null })
      break
    }

    case 'session/set_config': {
      try {
        const { sessionId, configId, value } = params ?? {}
        const session = activeSessions.get(sessionId)
        if (!session) {
          return sendSessionUnavailable(id, 'configure', sessionId)
        }

        const res = await session.setConfigOption(configId, value)
        if (!res.ok) {
          sendClientError(id, res.error, -32006)
          return
        }

        const rawUpdated = (res.value as any)?.configOptions ?? (res.value as any)
        const modelOptions = extractModelOptions(rawUpdated)

        sendResponse(id, {
          result: res.value,
          modelOptions,
        })
      } catch (err: any) {
        sendError(id, -32000, err?.message ?? String(err))
      }
      break
    }

    case 'session/list': {
      if (!client) {
        return sendClientUnavailable(id, 'list_sessions')
      }
      const { cwd, cursor } = params ?? {}
      const result = await client.listSessions({ cwd, cursor })
      if (!result.ok) return sendClientError(id, result.error)
      sendResponse(id, { ...result.value, cursor: result.value.nextCursor, verified: true })
      break
    }

    case 'session/close':
    case 'session/delete': {
      const current = client
      if (!current) {
        return sendClientUnavailable(id, method === 'session/close' ? 'close_session' : 'delete_session')
      }
      const { sessionId } = params ?? {}
      const result = await (method === 'session/close' ? current.closeSession(sessionId) : current.deleteSession(sessionId))
      if (!result.ok) return sendClientError(id, result.error)
      if (client !== current) return sendError(id, -32800, 'Connection changed during session operation')
      activeSessions.delete(sessionId)
      sendResponse(id, { success: true })
      break
    }

    case 'session/quota': {
      const { sessionId } = params ?? {}
      if (!client) {
        sendError(id, -32002, 'Client not connected')
        return
      }
      try {
        const quota = await client.getQuota(sessionId ? String(sessionId) : undefined)
        sendResponse(id, { sessionId, quota })
      } catch (err) {
        sendError(id, -32000, err instanceof Error ? err.message : String(err))
      }
      break
    }

    case 'session/commands': {
      // Latest available_commands_update for a session (null = none received yet).
      const { sessionId } = params ?? {}
      if (!client) {
        sendError(id, -32002, 'Client not connected')
        return
      }
      sendResponse(id, { sessionId, availableCommands: client.getAvailableCommands(String(sessionId ?? '')) ?? null })
      break
    }

    case 'session/cancel': {
      const { sessionId } = params ?? {}
      if (!client) {
        return sendClientUnavailable(id, 'cancel')
      }
      if (typeof sessionId !== 'string' || !sessionId) {
        sendError(id, -32602, 'session/cancel needs a sessionId')
        return
      }
      const result = await client.cancelSession(sessionId)
      if (!result.ok) {
        sendClientError(id, result.error)
        return
      }
      sendResponse(id, { success: true })
      break
    }

    case 'permission/respond': {
      const { requestId, outcome } = params ?? {}
      const pending = pendingPermissions.get(requestId)
      if (!pending) {
        sendError(id, -32007, `Permission request ${requestId} not found`)
        return
      }
      const selection = outcome ?? { outcome: 'cancelled' }
      if (!isAcpPermissionOutcome(selection, pending.params)) {
        sendError(id, -32602, 'Choose an option offered for this permission request or cancel it')
        return
      }
      pending.finish(selection)
      sendResponse(id, { success: true })
      break
    }

    case 'client/disconnect': {
      const generation = ++connectionGeneration
      try {
        await detachClient()?.disconnect()
        if (generation === connectionGeneration) sendNotification('status/change', { status: 'disconnected' })
        sendResponse(id, { success: true })
      } catch (err: any) {
        sendError(id, -32000, err?.message ?? String(err))
      }
      break
    }

    default: {
      sendError(id, -32601, `Method ${method} not found`)
      break
    }
  }
}

function startSidecar() {
  const rl = readline.createInterface({
    input: process.stdin,
    terminal: false,
  })

  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      const msg = JSON.parse(trimmed)
      if (msg.id !== undefined && msg.method) {
        await handleRpcRequest(msg.id, msg.method, msg.params)
      } else if (msg.method) {
        console.error('[acp-engine] received notification:', msg.method)
      }
    } catch (parseErr: any) {
      sendError(null, -32700, 'Parse error: ' + parseErr?.message)
    }
  })

  rl.on('close', async () => {
    console.error('[acp-engine] stdin closed, terminating sidecar...')
    ++connectionGeneration
    try { await detachClient()?.disconnect() } catch {}
    process.exit(0)
  })

  sendNotification('ready', {
    version: ACP_CLIENT_VERSION,
    platform: process.platform,
    pid: process.pid,
  })
}

startSidecar()
