import { err, ok, type AcpConnectionStatus, type AcpErrorStage, type AcpProxySettings, type AppError, type Result } from '../domain/contracts'
import {
  hasSessionCapability,
  narrowAgentCapabilities,
  type AcpAgentCapabilities,
} from '../domain/session/session-capabilities'
import type { AgentInitializeResponse, AgentRpcEndpoint, AgentTransportConnection, ManagedAgentProcess } from '../ports'
import type { ClientConfiguration } from './client-configuration'
import type { ClientResources } from './client-resources'
import type { ClientSessions } from './client-sessions'
import type { AcpClientEnginePorts, AcpDisconnectOptions } from './client-types'
import { clientError, rpcFailure } from './client-error'

type ConnectionSessions = Pick<ClientSessions,
  'hasActivePrompts' | 'singleActiveSessionId' | 'resetRecovery' | 'onPermission' | 'onElicitation' | 'onElicitationComplete' | 'onUpdate' |
  'touchSessionActivity' | 'pauseSessionActivity' | 'beginTeardown' | 'getSessionsToClose' | 'clear'>

export class ClientConnection {
  private status: AcpConnectionStatus = 'disconnected'
  private processHandle: ManagedAgentProcess | null = null
  private connection: AgentTransportConnection | null = null
  private initResponse: AgentInitializeResponse | null = null
  private connectionGen = 0
  private disconnecting?: Promise<void>
  private authenticatingEndpoint?: AgentRpcEndpoint

  constructor(
    private readonly config: ClientConfiguration,
    private readonly ports: Pick<AcpClientEnginePorts, 'proxyStore' | 'processLauncher' | 'transport'>,
    private readonly resources: ClientResources,
    private readonly sessions: ConnectionSessions,
  ) {}

  get currentStatus(): AcpConnectionStatus {
    return this.status
  }

  get isConnected(): boolean {
    return this.status === 'connected' && this.connection !== null && !this.disconnecting
  }

  get agent(): unknown {
    return this.connection?.rawAgent ?? this.connection?.endpoint ?? null
  }

  get initializeResponse(): AgentInitializeResponse | null {
    return this.initResponse
  }

  get generation(): number {
    return this.connectionGen
  }

  get endpoint(): AgentRpcEndpoint | undefined {
    return this.connection?.endpoint
  }

  get capabilities(): AcpAgentCapabilities {
    return this.capabilitiesFor()
  }

  capabilitiesFor(sessionId?: string): AcpAgentCapabilities {
    const declared = this.config.plugin.capabilities
    const capabilities = narrowAgentCapabilities(declared, this.initResponse?.agentCapabilities)
    if (!this.connection?.audioInputFor || declared?.audioPrompts === false) return capabilities
    const audioPromptSupport = this.connection.audioInputFor(sessionId)
    return { ...capabilities, audioPromptSupport, audioPrompts: audioPromptSupport === 'supported' }
  }

  releaseSession(sessionId: string): void {
    this.connection?.releaseSession?.(sessionId)
  }

  async authenticate(methodId: string): Promise<Result<void, AppError>> {
    const stage = 'authenticate'
    const endpoint = this.connection?.endpoint
    if (!endpoint || !this.isConnected) {
      return err(clientError(stage, 'ACP_NOT_CONNECTED', 'Agent is not connected'))
    }
    const method = this.initResponse?.authMethods?.find((entry) => entry.id === methodId)
    if (!method) {
      return err(clientError(stage, 'INVALID_ARGUMENT', 'Agent does not advertise this authentication method'))
    }
    if (method.type === 'terminal') {
      return err(clientError(stage, 'INVALID_ARGUMENT', 'This authentication method requires an interactive terminal'))
    }
    if (this.authenticatingEndpoint === endpoint) {
      return err(clientError(stage, 'INVALID_STATE', 'Authentication already in progress'))
    }

    this.authenticatingEndpoint = endpoint
    try {
      const result = await this.request(stage, 'authenticate', { methodId })
      return result.ok ? ok(undefined) : result
    } finally {
      if (this.authenticatingEndpoint === endpoint) this.authenticatingEndpoint = undefined
    }
  }

  async logout(): Promise<Result<void, AppError>> {
    const result = await this.request('logout', 'logout', {})
    return result.ok ? ok(undefined) : result
  }

  async connect(): Promise<
    Result<{ status: AcpConnectionStatus; init: AgentInitializeResponse }, AppError>
  > {
    if (this.disconnecting) await this.disconnecting
    if (this.sessions.hasActivePrompts) {
      return err(clientError('connect', 'INVALID_STATE', 'Agent is processing a prompt; finish or cancel before reconnecting'))
    }
    if (this.isConnected && this.initResponse) {
      return ok({ status: this.status, init: this.initResponse })
    }
    if (this.status === 'connecting') {
      return err(clientError('connect', 'INVALID_STATE', 'Agent connection is already in progress'))
    }

    this.connectionGen += 1
    this.sessions.resetRecovery()
    const connectGen = this.connectionGen
    let stage: AcpErrorStage = 'connect'

    try {
      this.setStatus('connecting')

      // 1. Pre-spawn blocker check
      const blocker = this.config.plugin.spawn?.resolveBlocker?.()
      if (blocker) {
        this.setStatus('error', blocker)
        return err(clientError('spawn', 'ACP_SPAWN_ERROR', blocker))
      }

      // 2. Dynamic CLI command resolution (explicit custom overrides are never overwritten)
      const effectiveRuntime = { ...this.config.runtimeInfo }
      if (this.config.useDynamicCommandResolution && this.config.plugin.spawn?.resolveCommand) {
        const resolved = this.config.plugin.spawn.resolveCommand()
        if (!resolved) {
          const message = `Runtime CLI is not installed: ${this.config.runtimeInfo.id}`
          this.setStatus('error', message)
          return err(clientError('spawn', 'ACP_SPAWN_ERROR', message))
        }
        effectiveRuntime.command = resolved.command
        effectiveRuntime.args = resolved.args
      }

      // 3. Proxy & environment synthesis
      const storedProxy = await this.ports.proxyStore.read(this.config.dataDir)
      const effectiveProxy: AcpProxySettings = this.config.proxyOverride
        ? { ...storedProxy, ...this.config.proxyOverride }
        : storedProxy
      const proxyEnv = this.ports.proxyStore.buildSpawnEnv(effectiveProxy)
      const pluginEnv = this.config.plugin.spawn?.getSpawnEnv?.(effectiveProxy)
      const baseEnv = pluginEnv
        ? {
            env: { ...(proxyEnv.env ?? {}), ...(pluginEnv.env ?? {}) },
            envRemove: [...new Set([...(proxyEnv.envRemove ?? []), ...(pluginEnv.envRemove ?? [])])],
          }
        : proxyEnv
      const spawnEnv = {
        ...baseEnv,
        env: { ...(baseEnv.env ?? {}), ...this.config.extraEnv },
      }

      let finalEnv = spawnEnv.env
      let profileTag: string | null = null
      if (this.resources.enabled) {
        const prepared = await this.resources.prepare(effectiveRuntime.command, spawnEnv.env,
          () => connectGen === this.connectionGen && this.currentStatus === 'connecting')
        if (!prepared) return err(clientError(stage, 'CANCELLED', 'Connection cancelled'))
        finalEnv = { ...spawnEnv.env, ...prepared.env }
        profileTag = prepared.profileTag
      }

      await this.config.plugin.spawn?.beforeSpawn?.()
      if (connectGen !== this.connectionGen || this.currentStatus !== 'connecting') {
        return err(clientError(stage, 'CANCELLED', 'Connection cancelled'))
      }

      // 5. Launch or reuse warm agent process
      stage = 'spawn'
      const transport = this.config.plugin.transport ?? this.ports.transport
      let reuseDegraded = false
      let reusedProcess: ManagedAgentProcess | null = null
      if (!transport.launch && (profileTag || this.config.reuseWarmProcess)) {
        const reuse = this.ports.processLauncher.tryReuse({
          runtimeId: this.config.runtimeInfo.id,
          scopeKey: this.config.processScopeKey,
          executionContext: this.config.executionContext,
          expectedTag: profileTag ?? undefined,
          isBusy: (proc) => this.sessions.hasActivePrompts && this.processHandle === proc,
        })
        if (reuse.status === 'hit') {
          reusedProcess = reuse.process
        } else if (reuse.status === 'busy') {
          reusedProcess = reuse.process
          reuseDegraded = true
          this.config.callbacks.onLog?.(
            'warn',
            'Application resources digest changed while previous process is busy; reusing existing process until next cold start',
          )
        }
      }

      const launchFresh = () => {
        const launchRequest: Parameters<typeof this.ports.processLauncher.launch>[0] = {
          runtime: effectiveRuntime,
          cwd: this.config.workspaceRoot,
          scopeKey: this.config.processScopeKey,
          executionContext: this.config.executionContext,
          env: finalEnv,
          envRemove: spawnEnv.envRemove,
          profileTag,
          onStderrLine: (line) => this.config.callbacks.onStderrLine?.(line),
          onExit: (code, signal) => {
            if (this.connectionGen !== connectGen) return
            this.config.callbacks.onLog?.('warn', `Agent process exited (code: ${code}, signal: ${signal})`)
            if (this.status === 'connected' || this.status === 'connecting') {
              void this.disconnect('Agent process terminated unexpectedly')
            }
          },
        }
        return transport.launch?.(launchRequest) ?? this.ports.processLauncher.launch(launchRequest)
      }

      const connectAndInitialize = async (
        processHandle: ManagedAgentProcess,
      ): Promise<Result<{ status: AcpConnectionStatus; init: AgentInitializeResponse }, AppError>> => {
        stage = 'connect'
        this.connection = transport.connect({
          process: processHandle,
          runtimeId: this.config.runtimeInfo.id,
          clientInfo: this.config.clientInfo,
          handlers: {
            dialect: this.config.plugin.dialect,
            getActiveSessionId: () => this.sessions.singleActiveSessionId,
            getWorkspaceRoot: () => this.config.workspaceRoot,
            onPermission: (payload) => this.sessions.onPermission(payload),
            onBeforeTerminalCreate: this.config.callbacks.onBeforeTerminalCreate,
            onElicitation: (payload) => this.sessions.onElicitation(payload),
            onElicitationComplete: (params) => {
              if (connectGen === this.connectionGen) this.sessions.onElicitationComplete(params)
            },
            onNativeNotification: this.config.callbacks.onNativeNotification && ((notification) => {
              if (connectGen === this.connectionGen) this.config.callbacks.onNativeNotification?.(notification)
            }),
            onNativeRequest: this.config.callbacks.onNativeRequest && (async (request) => {
              if (connectGen === this.connectionGen) return this.config.callbacks.onNativeRequest?.(request)
            }),
            onSessionUpdate: (params) => {
              if (connectGen === this.connectionGen) this.sessions.onUpdate(params)
            },
            onActivity: (sessionId) => this.sessions.touchSessionActivity(sessionId),
            onPauseActivity: (sessionId) => this.sessions.pauseSessionActivity(sessionId),
            onDiagnosticLine: (line) => {
              this.config.log('warn', 'transport.non_json_stdout_line', {
                runtimeId: this.config.runtimeInfo.id,
                line: line.length > 512 ? line.slice(0, 512) : line,
              })
            },
            onOversizedLine: (info) => {
              this.config.log('error', 'transport.oversized_stdout_line', {
                runtimeId: this.config.runtimeInfo.id,
                ...info,
              })
            },
            maxReadBytes: this.config.maxReadBytes,
            hostCapabilities: this.config.hostCapabilities,
          },
        })

        stage = 'initialize'
        const elicitationCap = this.config.hostCapabilities.elicitation
        const elicitation =
          elicitationCap.form || elicitationCap.url
            ? {
                ...(elicitationCap.form ? { form: {} } : {}),
                ...(elicitationCap.url ? { url: {} } : {}),
              }
            : undefined
        const initResp = await this.connection.endpoint.request<AgentInitializeResponse>(
          'initialize',
          {
            protocolVersion: 1,
            clientInfo: this.config.clientInfo,
            clientCapabilities: {
              fs: { readTextFile: this.config.hostCapabilities.readTextFile, writeTextFile: this.config.hostCapabilities.writeTextFile },
              terminal: this.config.hostCapabilities.terminal,
              session: {
                configOptions: { boolean: {} },
              },
              ...(elicitation ? { elicitation } : {}),
              ...(this.config.plugin.dialect?.clientMetadata
                ? { _meta: this.config.plugin.dialect.clientMetadata }
                : {}),
            },
          },
          { timeoutMs: this.config.requestTimeoutMs },
        )

        if (connectGen !== this.connectionGen) {
          return err(clientError(stage, 'CANCELLED', 'Connection changed during initialization'))
        }
        this.initResponse = initResp

        this.resources.observeAgent(initResp, processHandle, reuseDegraded)

        this.setStatus('connected')
        return ok({ status: 'connected', init: initResp })
      }

      const initialHandle = reusedProcess ?? launchFresh()
      this.processHandle = initialHandle
      try {
        return await connectAndInitialize(initialHandle)
      } catch (firstError) {
        if (!reusedProcess || connectGen !== this.connectionGen || this.currentStatus !== 'connecting') {
          throw firstError
        }
        try {
          this.connection?.close()
        } catch {
          // ignore close errors on stale warm transport
        } finally {
          this.connection = null
          this.initResponse = null
        }
        try {
          if (reusedProcess.isAlive()) reusedProcess.kill()
        } catch {
          // ignore kill errors on stale warm process
        }
        this.processHandle = null
        this.config.callbacks.onLog?.('warn', 'Warm process handshake failed; retrying once with a cold start', {
          error: firstError instanceof Error ? firstError.message : String(firstError),
        })
        await this.config.plugin.spawn?.onColdStart?.()
        if (connectGen !== this.connectionGen || this.currentStatus !== 'connecting') {
          return err(clientError(stage, 'CANCELLED', 'Connection cancelled'))
        }
        stage = 'spawn'
        const freshHandle = launchFresh()
        this.processHandle = freshHandle
        return await connectAndInitialize(freshHandle)
      }
    } catch (e) {
      if (connectGen !== this.connectionGen) {
        return err(clientError(stage, 'CANCELLED', 'Connection superseded by a newer request'))
      }
      const message = e instanceof Error ? e.message : String(e)
      this.setStatus('error', message)
      await this.disconnect(message)
      return err(
        rpcFailure(stage, e, stage === 'spawn' ? 'ACP_SPAWN_ERROR' : 'ACP_PROTOCOL_ERROR', {
          classifyError: this.config.plugin.errors?.classifyError,
        }),
      )
    }
  }

  async request<T>(stage: AcpErrorStage, method: string, params: unknown): Promise<Result<T, AppError>> {
    const endpoint = this.connection?.endpoint
    if (!endpoint || !this.isConnected) {
      return err(clientError(stage, 'ACP_NOT_CONNECTED', 'Agent is not connected'))
    }
    const generation = this.connectionGen
    try {
      const response = await endpoint.request<T>(method, params, { timeoutMs: this.config.requestTimeoutMs })
      if (generation === this.connectionGen) return ok(response)
    } catch (error) {
      if (generation === this.connectionGen) {
        return err(
          rpcFailure(stage, error, 'ACP_PROTOCOL_ERROR', {
            method,
            classifyError: this.config.plugin.errors?.classifyError,
          }),
        )
      }
    }
    return err(clientError(stage, 'CANCELLED', 'Connection changed during request'))
  }

  requestAgent(method: string, params?: unknown): Promise<Result<unknown, AppError>> {
    if (typeof method !== 'string' || !method.trim()) {
      return Promise.resolve(err(clientError('agent_request', 'INVALID_ARGUMENT', 'Agent method is required')))
    }
    return this.request('agent_request', method, params)
  }

  disconnect(reason?: string, options?: AcpDisconnectOptions): Promise<void> {
    if (this.disconnecting) return this.disconnecting
    ++this.connectionGen
    this.disconnecting = Promise.resolve().then(() => this.teardown(reason, options)).finally(() => {
      this.disconnecting = undefined
    })
    return this.disconnecting
  }

  private async teardown(reason?: string, options?: AcpDisconnectOptions): Promise<void> {
    this.sessions.beginTeardown()
    this.setStatus('disconnected', reason)
    this.resources.clearReport()

    const processAlive = this.processHandle ? this.processHandle.isAlive() : true
    if (processAlive && hasSessionCapability(this.initResponse?.agentCapabilities, 'close') && this.connection) {
      const sessions = this.sessions.getSessionsToClose()
      if (sessions.length > 0) {
        const failed = await this.connection.endpoint.closeSessions(sessions).catch(() => sessions)
        if (failed.length) {
          this.config.log('warn', 'Session close failed before process teardown', {
            count: failed.length,
          })
        }
      }
    }

    this.sessions.clear()

    try {
      this.connection?.close()
    } catch {
      // ignore teardown errors
    } finally {
      this.connection = null
      this.initResponse = null
    }

    const proc = this.processHandle
    this.processHandle = null
    if (!options?.keepProcessWarm && proc && proc.isAlive()) {
      try {
        proc.kill()
      } catch {
        // ignore kill errors
      }
    }

    await this.resources.dispose()
  }

  private setStatus(status: AcpConnectionStatus, detail?: string): void {
    this.status = status
    try {
      this.config.callbacks.onStatusChange?.(status, detail)
    } catch (error) {
      this.config.log('warn', 'Status listener failed', error)
    }
  }
}
