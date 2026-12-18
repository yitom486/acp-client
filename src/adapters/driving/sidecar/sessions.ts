import { isAcpPermissionMode, type AcpTrustedMcpRule } from '../../../domain/session/permission'
import type { AcpSessionHandle } from '../sdk/acp-client'
import type { SidecarConnection } from './connection'
import { extractModelOptions } from './model-options'
import { sendClientError, sendClientUnavailable, sendError, sendResponse, sendSessionUnavailable } from './rpc-output'

function parseSidecarTrustedMcpRules(raw: unknown): AcpTrustedMcpRule[] | null {
  if (!Array.isArray(raw)) return null
  const out: AcpTrustedMcpRule[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const row = item as { serverName?: unknown; tools?: unknown }
    if (typeof row.serverName !== 'string' || !row.serverName.trim()) return null
    if (row.tools === '*') {
      out.push({ serverName: row.serverName.trim(), tools: '*' })
      continue
    }
    if (!Array.isArray(row.tools) || row.tools.some((t) => typeof t !== 'string' || !t.trim())) {
      return null
    }
    out.push({ serverName: row.serverName.trim(), tools: row.tools.map((t) => t.trim()) })
  }
  return out
}

interface ActiveSidecarSession {
  handle: AcpSessionHandle
  configOptions: unknown
}

export class SidecarSessions {
  private readonly active = new Map<string, ActiveSidecarSession>()
  private currentSessionId: string | null = null

  clear(): void {
    this.active.clear()
    this.currentSessionId = null
  }

  observeSessionUpdate(params: Record<string, unknown>): void {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : null
    if (!sessionId) return
    const entry = this.active.get(sessionId)
    if (!entry) return
    const update = params.update as Record<string, unknown> | undefined
    if (update?.sessionUpdate === 'config_option_update' && update.configOptions !== undefined) {
      entry.configOptions = update.configOptions
    }
  }

  getStatus() {
    const entry =
      (this.currentSessionId ? this.active.get(this.currentSessionId) : undefined) ??
      [...this.active.values()].at(-1)
    return {
      sessionId: entry?.handle.sessionId ?? null,
      capabilities: entry?.handle.capabilities,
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

          const { resumeSessionId, restorePolicy, mcpServers, trustedMcpTools, codeMode, suppressReplayUpdates, nativeOptions } = params ?? {}
          const permissionMode = params?.permissionMode
          if (permissionMode !== undefined && !isAcpPermissionMode(permissionMode)) {
            return sendError(id, -32602, 'Invalid permissionMode')
          }
          let parsedTrustedMcpTools: AcpTrustedMcpRule[] | undefined
          if (trustedMcpTools !== undefined) {
            const parsed = parseSidecarTrustedMcpRules(trustedMcpTools)
            if (!parsed) {
              sendError(id, -32602, 'trustedMcpTools must be an array of { serverName, tools: "*" | string[] }')
              return
            }
            parsedTrustedMcpTools = parsed
          }
          const sessionResult = await current.createSession({
            permissionMode,
            resumeSessionId: resumeSessionId ?? null,
            restorePolicy,
            mcpServers: mcpServers ?? [],
            ...(parsedTrustedMcpTools ? { trustedMcpTools: parsedTrustedMcpTools } : {}),
            codeMode,
            suppressReplayUpdates,
            nativeOptions,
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
          const activeEntry: ActiveSidecarSession = { handle, configOptions: handle.configOptions }
          this.active.set(handle.sessionId, activeEntry)
          this.currentSessionId = handle.sessionId
          const availableCommands = await current.waitForAvailableCommands(handle.sessionId, 150)
          if (connection.client !== current || !current.isConnected || this.active.get(handle.sessionId)?.handle !== handle) {
            sendError(id, -32800, 'Connection or session changed while opening session')
            return
          }
          sendResponse(id, {
            sessionId: handle.sessionId,
            restoreMethod: handle.restoreMethod,
            ...(handle.modes ? { modes: handle.modes } : {}),
            openReport: handle.openReport,
            resourceReport: handle.resourceReport,
            ...(availableCommands ? { availableCommands } : {}),
            capabilities: handle.capabilities,
            controls: handle.controls,
            configOptions: activeEntry.configOptions,
            modelOptions: extractModelOptions(activeEntry.configOptions),
          })
        } catch (err: any) {
          sendError(id, -32000, err?.message ?? String(err))
        }
        break
      }

      case 'session/prompt': {
        try {
          const { sessionId, promptText, timeoutMs, idleTimeoutMs, maxDurationMs, images, blocks, audioFallbackText } = params ?? {}
          const entry = this.active.get(sessionId)
          if (!entry) {
            return sendSessionUnavailable(id, 'prompt', sessionId)
          }
          this.currentSessionId = sessionId

          const promptResult = await entry.handle.prompt(typeof promptText === 'string' ? promptText : '', {
            timeoutMs,
            idleTimeoutMs,
            maxDurationMs,
            images,
            blocks,
            audioFallbackText,
          })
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

      case 'session/set_mode': {
        try {
          const { sessionId, modeId } = params ?? {}
          const entry = this.active.get(sessionId)
          if (!entry) {
            return sendSessionUnavailable(id, 'set_mode', sessionId)
          }
          this.currentSessionId = sessionId

          const res = await entry.handle.setMode(modeId)
          if (!res.ok) {
            sendClientError(id, res.error, -32006)
            return
          }
          sendResponse(id, { result: res.value ?? null })
        } catch (err: any) {
          sendError(id, -32000, err?.message ?? String(err))
        }
        break
      }

      case 'session/set_permission_mode': {
        const { sessionId, permissionMode } = params ?? {}
        if (!isAcpPermissionMode(permissionMode)) return sendError(id, -32602, 'Invalid permissionMode')
        const entry = this.active.get(sessionId)
        if (!entry) return sendSessionUnavailable(id, 'configure', sessionId)
        const res = entry.handle.setPermissionMode(permissionMode)
        if (!res.ok) return sendClientError(id, res.error, -32006)
        sendResponse(id, { success: true })
        break
      }

      case 'session/set_trusted_mcp_tools': {
        const { sessionId, trustedMcpTools } = params ?? {}
        const entry = this.active.get(sessionId)
        if (!entry) {
          return sendSessionUnavailable(id, 'configure', sessionId)
        }
        const parsed = parseSidecarTrustedMcpRules(trustedMcpTools)
        if (!parsed) {
          sendError(id, -32602, 'trustedMcpTools must be an array of { serverName, tools: "*" | string[] }')
          return
        }
        const res = entry.handle.setTrustedMcpTools(parsed)
        if (!res.ok) {
          sendClientError(id, res.error, -32006)
          return
        }
        sendResponse(id, { success: true })
        break
      }


      case 'session/set_config': {
        try {
          const { sessionId, configId, value } = params ?? {}
          const entry = this.active.get(sessionId)
          if (!entry) {
            return sendSessionUnavailable(id, 'configure', sessionId)
          }
          this.currentSessionId = sessionId

          const res = await entry.handle.setConfigOption(configId, value)
          if (!res.ok) {
            sendClientError(id, res.error, -32006)
            return
          }

          const rawUpdated = (res.value as any)?.configOptions ?? (res.value as any)
          if (rawUpdated !== undefined) {
            entry.configOptions = rawUpdated
          }
          const modelOptions = extractModelOptions(rawUpdated)

          sendResponse(id, {
            result: res.value,
            capabilities: entry.handle.capabilities,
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
        if (this.currentSessionId === sessionId) {
          this.currentSessionId = [...this.active.keys()].at(-1) ?? null
        }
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

      case 'session/capabilities': {
        const entry = this.active.get(params?.sessionId)
        if (!entry) return sendSessionUnavailable(id, 'configure', params?.sessionId)
        const { sessionId, capabilities, controls, modes, availableCommands } = entry.handle
        sendResponse(id, { sessionId, capabilities, controls, modes, availableCommands: availableCommands ?? [] })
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

      case 'session/steer': {
        const { sessionId, promptText, images, blocks, audioFallbackText } = params ?? {}
        const entry = this.active.get(sessionId)
        if (!entry) return sendSessionUnavailable(id, 'steer', sessionId)
        const res = await entry.handle.steer(typeof promptText === 'string' ? promptText : '', {
          images,
          blocks,
          audioFallbackText,
        })
        if (!res.ok) return sendClientError(id, res.error, -32005)
        sendResponse(id, { result: res.value ?? null })
        break
      }

      case 'session/fork': {
        const current = connection.client
        const { sessionId, cwd, upToMessageId, lastTurnId, beforeTurnId } = params ?? {}
        const entry = this.active.get(sessionId)
        if (!current || !entry) return sendSessionUnavailable(id, 'fork_session', sessionId)
        const res = await entry.handle.fork({ cwd, upToMessageId, lastTurnId, beforeTurnId })
        if (!res.ok) return sendClientError(id, res.error, -32003)
        const forkedHandle = res.value
        const activeEntry: ActiveSidecarSession = {
          handle: forkedHandle,
          configOptions: forkedHandle.configOptions,
        }
        this.active.set(forkedHandle.sessionId, activeEntry)
        this.currentSessionId = forkedHandle.sessionId
        sendResponse(id, {
          sessionId: forkedHandle.sessionId,
          capabilities: forkedHandle.capabilities,
          controls: forkedHandle.controls,
          modes: forkedHandle.modes,
          configOptions: activeEntry.configOptions,
          modelOptions: extractModelOptions(activeEntry.configOptions),
        })
        break
      }

      case 'session/rewind': {
        const { sessionId, numTurns, userMessageId, checkpointId, beforeTurnId, dryRun } = params ?? {}
        const entry = this.active.get(sessionId)
        if (!entry) return sendSessionUnavailable(id, 'rewind_session', sessionId)
        const res = await entry.handle.rewind({ numTurns, userMessageId, checkpointId, beforeTurnId, dryRun })
        if (!res.ok) return sendClientError(id, res.error, -32006)
        sendResponse(id, { result: res.value ?? null })
        break
      }

      case 'session/compact': {
        const { sessionId, instructions } = params ?? {}
        const entry = this.active.get(sessionId)
        if (!entry) return sendSessionUnavailable(id, 'compact_session', sessionId)
        const res = await entry.handle.compact({ instructions })
        if (!res.ok) return sendClientError(id, res.error, -32006)
        sendResponse(id, { result: res.value ?? null })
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
