import { getDefaultRuntimeRegistry } from '../../../bootstrap/default-ports'
import { emptyAcpAuthPreflight } from '../../../domain/contracts'
import { SidecarConnection } from './connection'
import { SidecarSessions } from './sessions'
import { sendClientError, sendClientUnavailable, sendError, sendResponse } from './rpc-output'

export function createSidecarRouter() {
  const sessions = new SidecarSessions()
  const connection = new SidecarConnection(
    () => sessions.clear(),
    (update) => sessions.observeSessionUpdate(update),
  )

  async function handle(id: string | number, method: string, params: any): Promise<void> {
    if (typeof method === 'string' && method.startsWith('session/')) return sessions.handle(id, method, params, connection)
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
            supportTier: plugin.manifest.supportTier ?? 'experimental',
            verifiedVersions: plugin.manifest.verifiedVersions ?? [],
          }
        })
        sendResponse(id, { runtimes })
        break
      }

      case 'status/get': {
        const status = connection.client?.currentStatus
        sendResponse(id, {
          status: status ?? 'disconnected',
          connected: status === 'connected',
          ...sessions.getStatus(),
        })
        break
      }

      case 'client/connect':
        return connection.connect(id, params)

      case 'client/authenticate': {
        const client = connection.client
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

      case 'client/logout': {
        const client = connection.client
        if (!client) {
          return sendClientUnavailable(id, 'logout')
        }
        const result = await client.logout()
        if (!result.ok) {
          sendClientError(id, result.error)
          return
        }
        sendResponse(id, { success: true })
        break
      }

      case 'agent/request': {
        const client = connection.client
        if (!client) {
          return sendClientUnavailable(id, 'agent_request')
        }
        const { method: agentMethod, params: agentParams, omitParams } = params ?? {}
        if (omitParams === true && agentParams !== undefined) {
          sendError(id, -32602, 'omitParams cannot be combined with params')
          return
        }
        const result = await client.requestAgent(agentMethod, omitParams === true ? undefined : (agentParams ?? {}))
        if (!result.ok) return sendClientError(id, result.error)
        sendResponse(id, { result: result.value ?? null })
        break
      }

      case 'permission/respond': {
        const { requestId, outcome } = params ?? {}
        return connection.permissions.respond(id, requestId, outcome)
      }

      case 'elicitation/respond': {
        const { requestId, response } = params ?? {}
        return connection.elicitations.respond(id, requestId, response)
      }
      case 'agent/respond': {
        const { requestId, result } = params ?? {}
        if (typeof requestId !== 'string' || !requestId) {
          sendError(id, -32602, 'agent/respond needs a requestId')
          return
        }
        return connection.nativeRequests.respond(id, requestId, result)
      }

      case 'client/disconnect':
        return connection.disconnect(id)

      default: {
        sendError(id, -32601, `Method ${method} not found`)
        break
      }
    }
  }

  return { handle, shutdown: () => connection.shutdown() }
}
