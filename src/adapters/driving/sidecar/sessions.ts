import type { AcpSessionHandle } from '../sdk/acp-client'
import type { SidecarConnection } from './connection'
import { extractModelOptions } from './model-options'
import { sendClientError, sendClientUnavailable, sendError, sendResponse, sendSessionUnavailable } from './rpc-output'

export class SidecarSessions {
  private readonly active = new Map<string, AcpSessionHandle>()

  clear(): void {
    this.active.clear()
  }

  getStatus() {
    const entry = this.active.values().next().value
    return {
      sessionId: entry?.sessionId ?? null,
      modelOptions: entry?.configOptions ? extractModelOptions(entry.configOptions) : null,
    }
  }

  async handle(id: string | number, method: string, params: any, connection: SidecarConnection): Promise<void> {
    switch (method) {
      case 'session/open': {
        try {
          const current = connection.client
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
          if (connection.client !== current || !current.isConnected) {
            sendError(id, -32800, 'Connection changed while opening session')
            return
          }
          this.active.set(handle.sessionId, handle)
          const availableCommands = await current.waitForAvailableCommands(handle.sessionId, 150)
          if (connection.client !== current || !current.isConnected || this.active.get(handle.sessionId) !== handle) {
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
          const session = this.active.get(sessionId)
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


      case 'session/set_config': {
        try {
          const { sessionId, configId, value } = params ?? {}
          const session = this.active.get(sessionId)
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
        const client = connection.client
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
        const current = connection.client
        if (!current) {
          return sendClientUnavailable(id, method === 'session/close' ? 'close_session' : 'delete_session')
        }
        const { sessionId } = params ?? {}
        const result = await (method === 'session/close' ? current.closeSession(sessionId) : current.deleteSession(sessionId))
        if (!result.ok) return sendClientError(id, result.error)
        if (connection.client !== current) return sendError(id, -32800, 'Connection changed during session operation')
        this.active.delete(sessionId)
        sendResponse(id, { success: true })
        break
      }

      case 'session/quota': {
        const { sessionId } = params ?? {}
        const client = connection.client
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
        const client = connection.client
        if (!client) {
          sendError(id, -32002, 'Client not connected')
          return
        }
        sendResponse(id, { sessionId, availableCommands: client.getAvailableCommands(String(sessionId ?? '')) ?? null })
        break
      }

      case 'session/cancel': {
        const { sessionId } = params ?? {}
        const client = connection.client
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
      default:
        sendError(id, -32601, `Method ${method} not found`)
    }
  }
}
