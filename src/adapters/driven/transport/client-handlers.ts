import { methods, RequestError, type ClientApp, type ClientRequestContext } from '@agentclientprotocol/sdk'
import type { AcpElicitationResponse, AcpPermissionOutcome } from '../../../domain/contracts'
import { isAcpElicitationResponse } from '../../../domain/session/elicitation'
import { isAcpPermissionOutcome, pickAllowOptionId } from '../../../domain/session/permission'
import type { AgentTransportHandlers, HostFsPort, HostTerminalPort } from '../../../ports'

export { isAcpElicitationResponse, isAcpPermissionOutcome, pickAllowOptionId }

export const DEFAULT_MAX_INCOMING_REQUESTS = 64

export interface AcpClientHandlerDeps extends AgentTransportHandlers {
  fs: HostFsPort
  terminals: HostTerminalPort
}

function toInvalidParams(message: string): RequestError {
  return RequestError.invalidParams(undefined, message)
}

function toServerError(error: unknown, fallback: string): RequestError {
  return new RequestError(-32000, error instanceof Error ? error.message : fallback)
}

function requireCapability(enabled: boolean | undefined, method: string): void {
  if (enabled === false) throw new RequestError(-32601, `Host capability disabled: ${method}`)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Registers Agent -> Client JSON-RPC callbacks (permission, fs, terminal,
 * session/update) onto the official `@agentclientprotocol/sdk` ClientApp.
 */
export function registerAcpClientHandlers(app: ClientApp, deps: AcpClientHandlerDeps): void {
  const maxIncoming =
    typeof deps.maxIncomingRequests === 'number' &&
    Number.isFinite(deps.maxIncomingRequests) &&
    deps.maxIncomingRequests > 0
      ? Math.floor(deps.maxIncomingRequests)
      : DEFAULT_MAX_INCOMING_REQUESTS
  let activeIncoming = 0

  async function withIncomingLimit<T>(fn: () => Promise<T>): Promise<T> {
    if (activeIncoming >= maxIncoming) {
      throw new RequestError(-32009, 'Too many concurrent incoming requests')
    }
    activeIncoming += 1
    try {
      return await fn()
    } finally {
      activeIncoming -= 1
    }
  }

  app.onRequest(methods.client.session.requestPermission, (ctx) => withIncomingLimit(async () => {
    const params = ctx.params as unknown as Record<string, unknown>
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
    deps.onActivity?.(sessionId)
    const resumeActivity = deps.onPauseActivity?.(sessionId)
    try {
      const outcome = await deps.onPermission({
        sessionId,
        params,
        signal: ctx.signal,
      })
      const decision: AcpPermissionOutcome =
        !ctx.signal.aborted && isAcpPermissionOutcome(outcome, params) ? outcome : { outcome: 'cancelled' }
      const reply = deps.dialect?.encodePermissionReply?.(params, decision)
      return reply ?? { outcome: decision }
    } catch (error) {
      console.error('[acp] request_permission 失败', error)
      return { outcome: { outcome: 'cancelled' } as AcpPermissionOutcome }
    } finally {
      resumeActivity?.()
      deps.onActivity?.(sessionId)
    }
  }))

  app.onRequest(methods.client.fs.readTextFile, (ctx) => withIncomingLimit(async () => {
    requireCapability(deps.hostCapabilities?.readTextFile, 'fs/read_text_file')
    const workspaceRoot = deps.getWorkspaceRoot()
    const filePath = ctx.params.path
    const sessionId =
      typeof (ctx.params as { sessionId?: unknown })?.sessionId === 'string'
        ? (ctx.params as { sessionId: string }).sessionId
        : undefined
    deps.onActivity?.(sessionId)
    if (!workspaceRoot || !filePath) {
      throw toInvalidParams('fs/read_text_file 需要 path 与已连接工作区')
    }
    try {
      return await deps.fs.readTextFile({
        path: filePath,
        workspaceRoot,
        line: ctx.params.line ?? undefined,
        limit: ctx.params.limit ?? undefined,
        maxReadBytes: deps.maxReadBytes,
      })
    } catch (error) {
      throw toServerError(error, '读取文件失败')
    }
  }))

  app.onRequest(methods.client.fs.writeTextFile, (ctx) => withIncomingLimit(async () => {
    requireCapability(deps.hostCapabilities?.writeTextFile, 'fs/write_text_file')
    const workspaceRoot = deps.getWorkspaceRoot()
    const filePath = ctx.params.path
    const content = ctx.params.content
    const sessionId =
      typeof (ctx.params as { sessionId?: unknown })?.sessionId === 'string'
        ? (ctx.params as { sessionId: string }).sessionId
        : undefined
    deps.onActivity?.(sessionId)
    if (!workspaceRoot || !filePath || typeof content !== 'string') {
      throw toInvalidParams('fs/write_text_file 需要 path、content 与已连接工作区')
    }
    try {
      return await deps.fs.writeTextFile({ path: filePath, content, workspaceRoot })
    } catch (error) {
      throw toServerError(error, '写入文件失败')
    }
  }))

  app.onRequest(methods.client.terminal.create, (ctx) => withIncomingLimit(async () => {
    requireCapability(deps.hostCapabilities?.terminal, 'terminal/create')
    const workspaceRoot = deps.getWorkspaceRoot()
    const sessionId = ctx.params.sessionId
    const command = ctx.params.command
    deps.onActivity?.(sessionId)
    if (!workspaceRoot || !sessionId || !command) {
      throw toInvalidParams('terminal/create 需要 sessionId、command 与已连接工作区')
    }
    const args = ctx.params.args ?? undefined
    const cwd = ctx.params.cwd ?? undefined
    if (deps.onBeforeTerminalCreate) {
      const resumeActivity = deps.onPauseActivity?.(sessionId)
      try {
        const decision = await deps.onBeforeTerminalCreate({
          sessionId,
          command,
          args,
          cwd,
          workspaceRoot,
          signal: ctx.signal,
        })
        if (ctx.signal.aborted) {
          throw new RequestError(-32000, 'Terminal request cancelled')
        }
        if (decision && !decision.allowed) {
          throw new RequestError(-32000, decision.reason || 'Terminal execution denied')
        }
      } catch (error) {
        if (error instanceof RequestError) throw error
        throw toServerError(error, 'Terminal execution denied')
      } finally {
        resumeActivity?.()
        deps.onActivity?.(sessionId)
      }
    }
    try {
      return await deps.terminals.create({
        sessionId,
        command,
        args,
        env: ctx.params.env ?? undefined,
        cwd,
        outputByteLimit: ctx.params.outputByteLimit ?? undefined,
        workspaceRoot,
      })
    } catch (error) {
      throw toServerError(error, '创建终端失败')
    }
  }))

  app.onRequest(methods.client.terminal.output, (ctx) => withIncomingLimit(async () => {
    requireCapability(deps.hostCapabilities?.terminal, 'terminal/output')
    const terminalId = ctx.params.terminalId
    const sessionId =
      typeof (ctx.params as { sessionId?: unknown })?.sessionId === 'string'
        ? (ctx.params as { sessionId: string }).sessionId
        : undefined
    deps.onActivity?.(sessionId)
    if (!terminalId) throw toInvalidParams('terminal/output 需要 terminalId')
    try {
      return deps.terminals.getOutput(terminalId)
    } catch (error) {
      throw toServerError(error, '读取终端输出失败')
    }
  }))

  app.onRequest(methods.client.terminal.waitForExit, (ctx) => withIncomingLimit(async () => {
    requireCapability(deps.hostCapabilities?.terminal, 'terminal/wait_for_exit')
    const terminalId = ctx.params.terminalId
    const sessionId =
      typeof (ctx.params as { sessionId?: unknown })?.sessionId === 'string'
        ? (ctx.params as { sessionId: string }).sessionId
        : undefined
    deps.onActivity?.(sessionId)
    if (!terminalId) throw toInvalidParams('terminal/wait_for_exit 需要 terminalId')
    try {
      return await deps.terminals.waitForExit(terminalId)
    } catch (error) {
      throw toServerError(error, '等待终端退出失败')
    }
  }))

  app.onRequest(methods.client.terminal.kill, (ctx) => withIncomingLimit(async () => {
    requireCapability(deps.hostCapabilities?.terminal, 'terminal/kill')
    const terminalId = ctx.params.terminalId
    const sessionId =
      typeof (ctx.params as { sessionId?: unknown })?.sessionId === 'string'
        ? (ctx.params as { sessionId: string }).sessionId
        : undefined
    deps.onActivity?.(sessionId)
    if (!terminalId) throw toInvalidParams('terminal/kill 需要 terminalId')
    try {
      return deps.terminals.kill(terminalId)
    } catch (error) {
      throw toServerError(error, '终止终端失败')
    }
  }))

  app.onRequest(methods.client.terminal.release, (ctx) => withIncomingLimit(async () => {
    requireCapability(deps.hostCapabilities?.terminal, 'terminal/release')
    const terminalId = ctx.params.terminalId
    const sessionId =
      typeof (ctx.params as { sessionId?: unknown })?.sessionId === 'string'
        ? (ctx.params as { sessionId: string }).sessionId
        : undefined
    deps.onActivity?.(sessionId)
    if (!terminalId) throw toInvalidParams('terminal/release 需要 terminalId')
    try {
      return deps.terminals.release(terminalId)
    } catch (error) {
      throw toServerError(error, '释放终端失败')
    }
  }))

  async function handleElicitation(
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<AcpElicitationResponse> {
    const mode = typeof params.mode === 'string' ? params.mode : ''
    const elicitationCap = deps.hostCapabilities?.elicitation
    const allowed =
      mode === 'form'
        ? elicitationCap?.form === true
        : mode === 'url'
          ? elicitationCap?.url === true
          : Boolean(elicitationCap?.form || elicitationCap?.url)
    requireCapability(allowed, 'elicitation/create')

    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
    const requestId =
      typeof params.requestId === 'string' || typeof params.requestId === 'number'
        ? params.requestId
        : undefined
    const message = typeof params.message === 'string' ? params.message : ''
    deps.onActivity?.(sessionId)
    const resumeActivity = deps.onPauseActivity?.(sessionId)
    try {
      if (!deps.onElicitation) {
        return { action: 'cancel' } as AcpElicitationResponse
      }
      const response = await deps.onElicitation({
        sessionId,
        requestId,
        mode,
        message,
        params,
        signal,
      })
      return !signal.aborted && isAcpElicitationResponse(response)
        ? response
        : ({ action: 'cancel' } as AcpElicitationResponse)
    } catch (error) {
      console.error('[acp] elicitation/create 失败', error)
      return { action: 'cancel' } as AcpElicitationResponse
    } finally {
      resumeActivity?.()
      deps.onActivity?.(sessionId)
    }
  }

  app.onRequest(methods.client.elicitation.create, (ctx) => withIncomingLimit(() =>
    handleElicitation(ctx.params as unknown as Record<string, unknown>, ctx.signal)))

  function handleElicitationComplete(params: Record<string, unknown>): void {
    if (typeof params?.elicitationId !== 'string') return
    deps.onElicitationComplete?.({
      elicitationId: params.elicitationId,
      ...(params._meta !== undefined ? { _meta: params._meta as Record<string, unknown> | null } : {}),
    })
  }

  app.onNotification(methods.client.elicitation.complete, (ctx) =>
    handleElicitationComplete(ctx.params as unknown as Record<string, unknown>))

  app.onNotification(methods.client.session.update, async (ctx) => {
    deps.onActivity?.(ctx.params.sessionId)
    deps.onSessionUpdate({
      sessionId: ctx.params.sessionId,
      update: ctx.params.update,
      ...(ctx.params._meta ? { _meta: ctx.params._meta } : {}),
    } as unknown as Record<string, unknown>)
  })

  const extensionRequests = deps.dialect?.extensionRequests
  if (extensionRequests) {
    app.onRequest('*', (ctx: ClientRequestContext<unknown>) => withIncomingLimit(async () => {
      if (!Object.hasOwn(extensionRequests, ctx.method)) throw new RequestError(-32601, 'Method not found')
      const params = asRecord(ctx.params)
      if (!params) throw toInvalidParams('Expected an object for provider request parameters')
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : deps.getActiveSessionId?.()
      deps.onActivity?.(sessionId)
      const resumeActivity = deps.onPauseActivity?.(sessionId)
      try {
        return await extensionRequests[ctx.method]({
          params,
          askQuestion: async (question) => {
            const outcome = await deps.onPermission({
              sessionId,
              params: question,
              signal: ctx.signal,
              normalized: { kind: 'question', nonAutoApprovable: true },
            })
            return !ctx.signal.aborted && isAcpPermissionOutcome(outcome, question) ? outcome : { outcome: 'cancelled' }
          },
          elicit: (payload) => handleElicitation({ ...payload, sessionId }, ctx.signal),
          emitUpdate: (update) => {
            if (!sessionId || ctx.signal.aborted) return false
            deps.onSessionUpdate({ sessionId, update })
            return true
          },
        })
      } finally {
        resumeActivity?.()
        deps.onActivity?.(sessionId)
      }
    }))
  }

  const extensionNotifications = deps.dialect?.extensionNotifications
  const completionMethods = deps.dialect?.extensionElicitationCompleteMethods
  if (extensionNotifications || completionMethods) {
    app.onNotification('*', (ctx) => {
      const params = asRecord(ctx.params)
      if (!params) return
      if (completionMethods?.includes(ctx.method)) {
        handleElicitationComplete(params)
        return
      }
      if (!extensionNotifications || !Object.hasOwn(extensionNotifications, ctx.method)) return
      const update = extensionNotifications[ctx.method](params)
      if (!update) return
      if (typeof update.sessionId === 'string') deps.onActivity?.(update.sessionId)
      deps.onSessionUpdate(update)
    })
  }
}
