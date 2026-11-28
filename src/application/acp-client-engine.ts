import {
  DEFAULT_ACP_RUNTIME_ID,
  err,
  ok,
  type AcpAgentQuota,
  type AcpConnectionStatus,
  type AcpErrorStage,
  type AcpHostCapabilities,
  type AcpListSessionsOptions,
  type AcpPermissionOutcome,
  type AcpProxySettings,
  type AcpRuntimeInfo,
  type AcpSessionRestoreMethod,
  type AcpSessionRestorePolicy,
  type AcpSessionOpenReport,
  type AcpSessionPage,
  type AppError,
  type AppResourcePrep,
  type AppResourceReport,
  type Result,
} from '../domain/contracts'
import { AvailableCommandsCache, type AcpAvailableCommand } from '../domain/session/available-commands'
import { mergeSessionMeta, type AcpCodeMode } from '../domain/session/code-mode'
import { buildCompatGuideText } from '../domain/session/compat-guide'
import { QuotaCache } from '../domain/session/quota'
import {
  hasSessionCapability,
  parseLoadSessionSupported,
  parseResumeSessionSupported,
} from '../domain/session/session-capabilities'
import {
  normalizeSessionUpdate,
  readPromptStopReason,
  type AcpSessionEvent,
  type AcpSessionEventListener,
} from '../domain/session/session-events'
import type { AcpMcpHealthMonitor } from '../domain/transport/connection-health'
import {
  ACP_PROMPT_IDLE_TIMEOUT_MS,
  ACP_PROMPT_MAX_DURATION_MS,
  ACP_SDK_REQUEST_TIMEOUT_MS,
  SdkRequestTimeoutError,
  isAcpRuntimePlugin,
  type AcpRuntimePlugin,
  type AgentInitializeResponse,
  type AgentTransportConnection,
  type AgentTransportPort,
  type HostPathsPort,
  type ManagedAgentProcess,
  type ProcessLauncherPort,
  type ProvisionedSessionConfigHome,
  type ProxySettingsStorePort,
  type ResourceProvisionerPort,
  type ReadonlyRuntimeRegistryPort,
  type SdkRequestActivityController,
} from '../ports'
import { clientError, rpcFailure } from './client-error'
import { AcpMcpRecoveryCancelledError, AcpMcpSessionRecovery } from './mcp-session-recovery'
import { PermissionCoordinator, type PermissionCallback } from './permission-coordinator'
import { AcpSessionRestoreError, restoreOrCreateAcpSession } from './session-open'

const ACP_METHODS = {
  initialize: 'initialize',
  authenticate: 'authenticate',
  sessionPrompt: 'session/prompt',
  sessionCancel: 'session/cancel',
  sessionSetConfigOption: 'session/set_config_option',
} as const

export interface AcpClientCallbacks {
  onPermissionRequest?: PermissionCallback
  onSessionUpdate?: (params: Record<string, unknown>) => void
  onSessionEvent?: AcpSessionEventListener
  onStatusChange?: (status: AcpConnectionStatus, detail?: string) => void
  onStderrLine?: (line: string) => void
  onLog?: (level: 'info' | 'warn' | 'error', message: string, meta?: unknown) => void
}

export interface AcpPromptOptions {
  timeoutMs?: number
  idleTimeoutMs?: number
  maxDurationMs?: number
  images?: Array<{ mimeType: string; data: string }>
}

export interface AcpCreateSessionOptions {
  resumeSessionId?: string | null
  restorePolicy?: AcpSessionRestorePolicy
  mcpServers?: unknown[]
  mcpHealth?: AcpMcpHealthMonitor
  codeMode?: AcpCodeMode
}

export interface AcpSessionOpened {
  sessionId: string
  restoreMethod: AcpSessionRestoreMethod
  configOptions?: unknown
  resourceReport?: AppResourceReport | null
  openReport: AcpSessionOpenReport
}

export interface AcpClientEngineOptions {
  /** Runtime id string, bare AcpRuntimeInfo, or a full self-contained AcpRuntimePlugin. */
  runtime?: string | AcpRuntimeInfo | AcpRuntimePlugin
  workspaceRoot: string
  clientInfo?: { name: string; version?: string }
  dataDir?: string
  proxy?: Partial<AcpProxySettings>
  env?: Record<string, string | undefined>
  requestTimeoutMs?: number
  promptIdleTimeoutMs?: number
  promptMaxDurationMs?: number
  quotaCacheTtlMs?: number
  maxReadBytes?: number
  terminalOutputByteLimit?: number
  hostCapabilities?: AcpHostCapabilities
  resources?: {
    directory: string
    attachSkillsMcp?: boolean
    configurationScope?: 'overlay' | 'session'
  }
  callbacks?: AcpClientCallbacks
}

export interface AcpClientEnginePorts {
  runtimeRegistry: ReadonlyRuntimeRegistryPort
  transport: AgentTransportPort
  processLauncher: ProcessLauncherPort
  proxyStore: ProxySettingsStorePort
  paths: HostPathsPort
  resources: ResourceProvisionerPort
  defaultClientVersion: string
  defaultMaxReadBytes: number
  generateScopeKey: () => string
}

interface SessionLedgerEntry {
  restoreMethod: AcpSessionRestoreMethod
  gen: number
  skillsExposed: 'mcp-exposed' | 'none'
  nativeRules: boolean
}

/**
 * Pure Hexagonal Application Engine for ACP client connections and sessions.
 *
 * Depends strictly on `domain/` and `ports/` — zero Node.js I/O, zero
 * `@agentclientprotocol/sdk`, and zero hardcoded runtime implementations.
 */
export class AcpClientEngine {
  private readonly runtimeInfo: AcpRuntimeInfo
  private readonly plugin: AcpRuntimePlugin
  private readonly hasCustomRuntime: boolean
  private readonly workspaceRoot: string
  private readonly clientInfo: { name: string; version: string }
  private readonly dataDir: string
  private readonly proxyOverride?: Partial<AcpProxySettings>
  private readonly extraEnv: Record<string, string | undefined>
  private readonly requestTimeoutMs: number
  private readonly promptIdleTimeoutMs: number
  private readonly promptMaxDurationMs: number
  private readonly quotaCacheTtlMs: number
  private readonly maxReadBytes: number
  private readonly hostCapabilities: Required<AcpHostCapabilities>
  private readonly callbacks: AcpClientCallbacks
  private readonly resourcesDir: string | null
  private readonly attachSkillsMcp: boolean
  private readonly configurationScope: 'overlay' | 'session'
  private readonly processScopeKey: string

  private status: AcpConnectionStatus = 'disconnected'
  private processHandle: ManagedAgentProcess | null = null
  private connection: AgentTransportConnection | null = null
  private initResponse: AgentInitializeResponse | null = null
  private sessionConfig: ProvisionedSessionConfigHome | null = null
  private resourcePrep: { profileTag: string | null; report: AppResourceReport } | null = null
  private connectionGen = 0
  private disconnecting?: Promise<void>
  private authenticatingEndpoint: unknown
  private suppressRecoveryUpdates = false

  private readonly commandsCache = new AvailableCommandsCache()
  private readonly quotaCache = new QuotaCache()
  private readonly permissions = new PermissionCoordinator()
  private readonly mcpRecovery: AcpMcpSessionRecovery
  private readonly inflightTrackers = new Map<string, SdkRequestActivityController>()
  private readonly sessionLedger = new Map<string, SessionLedgerEntry>()
  private readonly compatSentDigests = new Map<string, Set<string | null>>()
  private readonly endingSessions = new Set<string>()
  private readonly restoringSessions = new Set<string>()
  private readonly endedSessions = new Set<string>()
  private readonly eventListeners = new Map<string, Set<AcpSessionEventListener>>()

  constructor(
    options: AcpClientEngineOptions,
    private readonly ports: AcpClientEnginePorts,
  ) {
    this.workspaceRoot = options.workspaceRoot
    const { hostCapabilities } = options
    if (hostCapabilities !== undefined && (
      !hostCapabilities || typeof hostCapabilities !== 'object' || Array.isArray(hostCapabilities) ||
      [hostCapabilities.readTextFile, hostCapabilities.writeTextFile, hostCapabilities.terminal]
        .some(value => value !== undefined && typeof value !== 'boolean')
    )) {
      throw new TypeError('hostCapabilities must contain boolean readTextFile, writeTextFile and terminal values')
    }
    this.hostCapabilities = {
      readTextFile: hostCapabilities?.readTextFile ?? true,
      writeTextFile: hostCapabilities?.writeTextFile ?? true,
      terminal: hostCapabilities?.terminal ?? true,
    }
    this.clientInfo = {
      name: options.clientInfo?.name ?? 'acp-client',
      version: options.clientInfo?.version ?? ports.defaultClientVersion,
    }
    this.dataDir = options.dataDir ?? ports.paths.getDefaultDataDir()
    this.proxyOverride = options.proxy
    this.extraEnv = options.env ?? {}
    this.requestTimeoutMs =
      typeof options.requestTimeoutMs === 'number' && options.requestTimeoutMs > 0
        ? options.requestTimeoutMs
        : ACP_SDK_REQUEST_TIMEOUT_MS
    this.promptIdleTimeoutMs =
      typeof options.promptIdleTimeoutMs === 'number' && options.promptIdleTimeoutMs >= 0
        ? options.promptIdleTimeoutMs
        : ACP_PROMPT_IDLE_TIMEOUT_MS
    this.promptMaxDurationMs =
      typeof options.promptMaxDurationMs === 'number' && options.promptMaxDurationMs >= 0
        ? options.promptMaxDurationMs
        : ACP_PROMPT_MAX_DURATION_MS
    this.quotaCacheTtlMs =
      typeof options.quotaCacheTtlMs === 'number' && options.quotaCacheTtlMs >= 0
        ? options.quotaCacheTtlMs
        : 30_000
    this.maxReadBytes =
      typeof options.maxReadBytes === 'number' && options.maxReadBytes > 0
        ? options.maxReadBytes
        : ports.defaultMaxReadBytes

    if (options.resources && !ports.resources.isAbsolutePath(options.resources.directory)) {
      throw new Error('resources.directory 必须是本机绝对路径')
    }
    this.configurationScope = options.resources?.configurationScope ?? 'overlay'
    if (this.configurationScope !== 'overlay' && this.configurationScope !== 'session') {
      throw new Error('Invalid resources.configurationScope')
    }
    this.resourcesDir = options.resources?.directory ?? null
    this.attachSkillsMcp = options.resources?.attachSkillsMcp !== false
    this.callbacks = options.callbacks ?? {}
    this.processScopeKey = ports.generateScopeKey()

    // Resolve runtime plugin + manifest cleanly from string | AcpRuntimeInfo | AcpRuntimePlugin
    if (isAcpRuntimePlugin(options.runtime)) {
      this.plugin = options.runtime
      this.runtimeInfo = options.runtime.manifest
      this.hasCustomRuntime = false
    } else if (typeof options.runtime === 'object' && options.runtime !== null) {
      this.hasCustomRuntime = true
      this.runtimeInfo = options.runtime
      this.plugin = ports.runtimeRegistry.resolve(options.runtime.id)
    } else {
      const runtimeId = options.runtime ?? DEFAULT_ACP_RUNTIME_ID
      this.hasCustomRuntime = false
      const found = ports.runtimeRegistry.get(runtimeId)
      if (!found) {
        throw new Error(`未知或未注册的 ACP 运行时模板: ${runtimeId}`)
      }
      this.plugin = found
      this.runtimeInfo = found.manifest
    }

    this.mcpRecovery = new AcpMcpSessionRecovery({
      request: (method, params, signal) => {
        if (!this.connection) throw new AcpMcpRecoveryCancelledError('ACP connection closed')
        return this.connection.endpoint.request(method, params, { cancellationSignal: signal })
      },
      requestTimeoutMs: this.requestTimeoutMs,
      getCapabilities: () => ({
        resume: Boolean(
          this.initResponse &&
            parseResumeSessionSupported(this.initResponse.agentCapabilities ?? null),
        ),
        load: Boolean(
          this.initResponse &&
            parseLoadSessionSupported(this.initResponse.agentCapabilities ?? null),
        ),
      }),
      isConnected: () => this.isConnected,
      isBusy: (sessionId) => [...this.inflightTrackers.keys()].some((id) => id !== sessionId),
      onSuppressUpdates: (suppress) => {
        this.suppressRecoveryUpdates = suppress
      },
      onEvent: (event) =>
        this.callbacks.onLog?.('info', 'mcp.recovery.' + event.type, {
          sessionId: event.sessionId,
          method: event.method,
        }),
    })
  }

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

  get resourceReport(): AppResourceReport | null {
    const report = this.resourcePrep?.report
    return report ? { ...report, skillsFound: [...report.skillsFound] } : null
  }

  get runtimePlugin(): AcpRuntimePlugin {
    return this.plugin
  }

  subscribeSession(sessionId: string, listener: AcpSessionEventListener): () => void {
    const listeners = this.eventListeners.get(sessionId) ?? new Set<AcpSessionEventListener>()
    const subscription: AcpSessionEventListener = event => listener(event)
    listeners.add(subscription)
    this.eventListeners.set(sessionId, listeners)
    return () => {
      listeners.delete(subscription)
      if (listeners.size === 0 && this.eventListeners.get(sessionId) === listeners) this.eventListeners.delete(sessionId)
    }
  }

  private emitSessionEvent(event: AcpSessionEvent): void {
    const listeners = [this.callbacks.onSessionEvent, ...(this.eventListeners.get(event.sessionId) ?? [])]
    for (const listener of listeners) {
      try {
        listener?.(event)
      } catch (error) {
        this.log('warn', 'Session event listener failed', error)
      }
    }
  }

  touchSessionActivity(sessionId?: string): void {
    if (sessionId) {
      this.inflightTrackers.get(sessionId)?.touch()
      return
    }
    for (const tracker of this.inflightTrackers.values()) {
      tracker.touch()
    }
  }

  pauseSessionActivity(sessionId?: string): () => void {
    if (sessionId) {
      return this.inflightTrackers.get(sessionId)?.pause() ?? (() => undefined)
    }
    const resumes = [...this.inflightTrackers.values()].map((tracker) => tracker.pause())
    let released = false
    return () => {
      if (released) return
      released = true
      for (const resume of resumes) resume()
    }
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
      const result = await this.request(stage, ACP_METHODS.authenticate, { methodId })
      return result.ok ? ok(undefined) : result
    } finally {
      if (this.authenticatingEndpoint === endpoint) this.authenticatingEndpoint = undefined
    }
  }

  async connect(): Promise<
    Result<{ status: AcpConnectionStatus; init: AgentInitializeResponse }, AppError>
  > {
    if (this.disconnecting) await this.disconnecting
    if (this.inflightTrackers.size > 0) {
      return err(clientError('connect', 'ACP_PROTOCOL_ERROR', 'Agent 正在回答，请结束后重新连接'))
    }
    if (this.isConnected && this.initResponse) {
      return ok({ status: this.status, init: this.initResponse })
    }
    if (this.status === 'connecting') {
      return err(clientError('connect', 'ACP_PROTOCOL_ERROR', 'Agent 正在连接'))
    }

    this.connectionGen += 1
    this.mcpRecovery.reset()
    const connectGen = this.connectionGen
    let stage: AcpErrorStage = 'connect'

    try {
      this.setStatus('connecting')

      // 1. Pre-spawn blocker check
      const blocker = this.plugin.spawn?.resolveBlocker?.()
      if (blocker) {
        this.setStatus('error', blocker)
        return err(clientError('spawn', 'ACP_SPAWN_ERROR', blocker))
      }

      // 2. Dynamic CLI command resolution (explicit custom AcpRuntimeInfo is never overwritten)
      const effectiveRuntime = { ...this.runtimeInfo }
      if (!this.hasCustomRuntime && this.plugin.spawn?.resolveCommand) {
        const resolved = this.plugin.spawn.resolveCommand()
        if (!resolved) {
          const message = `运行时 CLI 未安装: ${this.runtimeInfo.id}`
          this.setStatus('error', message)
          return err(clientError('spawn', 'ACP_SPAWN_ERROR', message))
        }
        effectiveRuntime.command = resolved.command
        effectiveRuntime.args = resolved.args
      }

      // 3. Proxy & environment synthesis
      const storedProxy = await this.ports.proxyStore.read(this.dataDir)
      const effectiveProxy: AcpProxySettings = this.proxyOverride
        ? { ...storedProxy, ...this.proxyOverride }
        : storedProxy
      const proxyEnv = this.ports.proxyStore.buildSpawnEnv(effectiveProxy)
      const baseEnv = this.plugin.spawn?.getSpawnEnv?.(effectiveProxy) ?? proxyEnv
      const spawnEnv = {
        ...baseEnv,
        env: { ...(baseEnv.env ?? {}), ...this.extraEnv },
      }

      // 4. App resources preparation (overlay or isolated session scope)
      let resourceEnv: Record<string, string | undefined> = {}
      let profileTag: string | null = null
      if (this.resourcesDir && this.configurationScope === 'session') {
        const layout = this.plugin.resources?.sessionConfigLayout
        if (!layout) {
          throw new Error(`Session configuration home is not verified for runtime: ${this.runtimeInfo.id}`)
        }
        const profile = await this.ports.resources.createSessionConfigHome({
          runtimeId: this.runtimeInfo.id,
          resourcesDir: this.resourcesDir,
          layout,
        })
        if (connectGen !== this.connectionGen || this.currentStatus !== 'connecting') {
          await profile.dispose()
          return err(clientError(stage, 'CANCELLED', '连接已取消'))
        }
        this.sessionConfig = profile
        resourceEnv = profile.env
        const load = this.ports.resources.readResourcesDir(this.resourcesDir)
        this.resourcePrep = {
          profileTag: null,
          report: {
            rulesApplied: false,
            rulesPrepared: false,
            skillsApplied: false,
            rulesChars: load.rules?.chars ?? 0,
            profileDigest: this.ports.resources.digestResources(load),
            skillsFound: load.skills.map((s) => s.name),
            configurationScope: 'session',
            configurationDirectory: profile.directory,
            configurationRulesFile: profile.rulesFile,
            reason: profile.nativeRules
              ? 'isolated-config-not-runtime-verified'
              : 'isolated-config-rule-discovery-not-verified',
          },
        }
      } else if (this.resourcesDir && this.plugin.resources?.prepareOverlay) {
        try {
          const prep: AppResourcePrep = await this.plugin.resources.prepareOverlay({
            directory: this.resourcesDir,
            workspaceRoot: this.workspaceRoot,
            command: effectiveRuntime.command,
            env: spawnEnv.env,
          })
          if (prep.env) resourceEnv = prep.env
          prep.report.rulesPrepared = prep.report.rulesPrepared ?? prep.report.rulesApplied
          prep.report.rulesApplied = false
          prep.report.skillsApplied = false
          const digest = prep.report.profileDigest
          profileTag = digest ? `${this.runtimeInfo.id}:resources@${digest.slice(0, 16)}` : null
          this.resourcePrep = { profileTag, report: prep.report }
        } catch (error) {
          this.resourcePrep = {
            profileTag: null,
            report: {
              rulesApplied: false,
              rulesChars: 0,
              profileDigest: null,
              skillsFound: [],
              reason: 'prepare-failed',
            },
          }
          this.callbacks.onLog?.('warn', '应用资源准备失败，已回退兼容', {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      } else if (this.resourcesDir) {
        const load = this.ports.resources.readResourcesDir(this.resourcesDir)
        this.resourcePrep = {
          profileTag: null,
          report: {
            rulesApplied: false,
            rulesPrepared: false,
            skillsApplied: false,
            rulesChars: load.rules?.chars ?? 0,
            profileDigest: this.ports.resources.digestResources(load),
            skillsFound: load.skills.map((s) => s.name),
            reason: 'runtime-not-supported',
          },
        }
      }

      const finalEnv = { ...spawnEnv.env, ...resourceEnv }

      await this.plugin.spawn?.beforeSpawn?.()
      if (connectGen !== this.connectionGen || this.currentStatus !== 'connecting') {
        return err(clientError(stage, 'CANCELLED', '连接已取消'))
      }

      // 5. Launch or reuse warm agent process
      stage = 'spawn'
      let reuseDegraded = false
      let reusedProcess: ManagedAgentProcess | null = null
      if (profileTag) {
        const reuse = this.ports.processLauncher.tryReuse({
          runtimeId: this.runtimeInfo.id,
          scopeKey: this.processScopeKey,
          expectedTag: profileTag,
          isBusy: (proc) => this.inflightTrackers.size > 0 && this.processHandle === proc,
        })
        if (reuse.status === 'hit') {
          reusedProcess = reuse.process
        } else if (reuse.status === 'busy') {
          reusedProcess = reuse.process
          reuseDegraded = true
          this.callbacks.onLog?.(
            'warn',
            '应用资源摘要已变更但旧进程正忙，沿用旧进程并降级，新摘要下次冷启动生效',
          )
        }
      }

      const processHandle =
        reusedProcess ??
        this.ports.processLauncher.launch({
          runtime: effectiveRuntime,
          cwd: this.workspaceRoot,
          scopeKey: this.processScopeKey,
          env: finalEnv,
          envRemove: spawnEnv.envRemove,
          profileTag,
          onStderrLine: (line) => this.callbacks.onStderrLine?.(line),
          onExit: (code, signal) => {
            if (this.connectionGen !== connectGen) return
            this.callbacks.onLog?.('warn', `Agent 进程已退出 (code: ${code}, signal: ${signal})`)
            if (this.status === 'connected' || this.status === 'connecting') {
              void this.disconnect('Agent 进程异常终止')
            }
          },
        })
      this.processHandle = processHandle

      // 6. Connect ACP transport port
      stage = 'connect'
      this.connection = this.ports.transport.connect({
        process: processHandle,
        runtimeId: this.runtimeInfo.id,
        clientInfo: this.clientInfo,
        handlers: {
          getWorkspaceRoot: () => this.workspaceRoot,
          onPermission: (payload) =>
            this.permissions.handleRequest(this.callbacks.onPermissionRequest, payload),
          onSessionUpdate: (params) => {
            if (connectGen !== this.connectionGen) return
            this.commandsCache.observe(params)
            this.quotaCache.observe(params, this.runtimeInfo.id)
            if (this.suppressRecoveryUpdates) return
            const event = normalizeSessionUpdate(params)
            if (event) this.emitSessionEvent(event)
            this.callbacks.onSessionUpdate?.(params)
          },
          onActivity: (sessionId) => this.touchSessionActivity(sessionId),
          onPauseActivity: (sessionId) => this.pauseSessionActivity(sessionId),
          maxReadBytes: this.maxReadBytes,
          hostCapabilities: this.hostCapabilities,
        },
      })

      // 7. ACP initialize handshake
      stage = 'initialize'
      const initResp = await this.connection.endpoint.request<AgentInitializeResponse>(
        ACP_METHODS.initialize,
        {
          protocolVersion: 1,
          clientInfo: this.clientInfo,
          clientCapabilities: {
            fs: { readTextFile: this.hostCapabilities.readTextFile, writeTextFile: this.hostCapabilities.writeTextFile },
            terminal: this.hostCapabilities.terminal,
            session: {
              configOptions: { boolean: {} },
            },
          },
        },
        { timeoutMs: this.requestTimeoutMs },
      )

      if (connectGen !== this.connectionGen) {
        return err(clientError(stage, 'CANCELLED', 'Connection changed during initialization'))
      }
      this.initResponse = initResp

      if (this.resourcePrep) {
        const bridgeVersion =
          typeof initResp.agentInfo?.version === 'string' ? initResp.agentInfo.version : undefined
        const normalizedVersion = bridgeVersion?.trim().replace(/^v/, '') ?? ''
        const allowedVersions = this.plugin.resources?.supportedBridgeVersions ?? []
        const supported = Boolean(normalizedVersion) && allowedVersions.includes(normalizedVersion)
        this.resourcePrep.report.bridgeVersion = bridgeVersion
        this.resourcePrep.report.bridgeSupported = supported
        if (this.processHandle) this.processHandle.bridgeVersion = bridgeVersion
        if (supported && this.resourcePrep.report.reason === 'native-session-version-not-verified') {
          delete this.resourcePrep.report.reason
        }
        if (!supported) {
          this.resourcePrep.report.reason =
            this.resourcePrep.report.reason ?? 'unsupported-bridge-version'
        }
        if (reuseDegraded) {
          this.resourcePrep.report.reason =
            this.resourcePrep.report.reason ?? 'busy-deferred-stale-rules'
        }
      }

      this.setStatus('connected')
      return ok({ status: 'connected', init: initResp })
    } catch (e) {
      if (connectGen !== this.connectionGen) {
        return err(clientError(stage, 'CANCELLED', '连接已被新请求取代'))
      }
      const message = e instanceof Error ? e.message : String(e)
      this.setStatus('error', message)
      await this.disconnect(message)
      return err(rpcFailure(stage, e, stage === 'spawn' ? 'ACP_SPAWN_ERROR' : 'ACP_PROTOCOL_ERROR'))
    }
  }

  getCachedQuota(sessionId?: string): AcpAgentQuota | undefined {
    return this.quotaCache.get(sessionId, this.runtimeInfo.id)
  }

  async getQuota(sessionId?: string): Promise<AcpAgentQuota | null> {
    const cached = this.getCachedQuota(sessionId)
    if (cached && this.quotaCacheTtlMs > 0 && Date.now() - cached.updatedAt < this.quotaCacheTtlMs) {
      return cached
    }
    if (this.plugin.quota?.probeQuota) {
      const probed = await this.plugin.quota.probeQuota({ sessionId })
      if (probed) {
        this.quotaCache.set(probed, sessionId)
        return probed
      }
    }
    return cached ?? null
  }

  getAvailableCommands(sessionId: string): AcpAvailableCommand[] | undefined {
    return this.commandsCache.get(sessionId)
  }

  waitForAvailableCommands(sessionId: string, timeoutMs = 150): Promise<AcpAvailableCommand[] | undefined> {
    return this.commandsCache.wait(sessionId, timeoutMs)
  }

  async createSession(
    options?: AcpCreateSessionOptions,
  ): Promise<Result<AcpSessionOpened, AppError>> {
    const endpoint = this.connection?.endpoint
    if (!endpoint || !this.isConnected) {
      return err(clientError('open_session', 'ACP_NOT_CONNECTED', 'Agent is not connected'))
    }
    const { resumeSessionId, restorePolicy } = options ?? {}
    if ((resumeSessionId != null && typeof resumeSessionId !== 'string') ||
      (restorePolicy !== undefined && restorePolicy !== 'restore-or-create' && restorePolicy !== 'restore-only') ||
      (restorePolicy === 'restore-only' && !resumeSessionId?.trim())) {
      return err(clientError('open_session', 'INVALID_ARGUMENT', 'Invalid restorePolicy or resumeSessionId'))
    }
    if (options?.mcpServers !== undefined && !Array.isArray(options.mcpServers)) {
      return err(clientError('open_session', 'INVALID_ARGUMENT', 'mcpServers must be an array'))
    }
    const restoringId = resumeSessionId?.trim()
    if (this.mcpRecovery.isRecovering || (restoringId &&
      (this.endingSessions.has(restoringId) || this.restoringSessions.has(restoringId) || this.inflightTrackers.has(restoringId)))) {
      return err(clientError('open_session', 'INVALID_STATE', 'Wait for session operations before opening a session'))
    }

    const generation = this.connectionGen
    const init = this.initResponse
    const resumeSupported = Boolean(init && parseResumeSessionSupported(init.agentCapabilities ?? null))
    const loadSupported = Boolean(init && parseLoadSessionSupported(init.agentCapabilities ?? null))
    if (restoringId) this.restoringSessions.add(restoringId)

    try {
      let skillsExposed: 'mcp-exposed' | 'none' = 'none'
      let mcpServers = options?.mcpServers ?? []
      if (this.resourcesDir && this.attachSkillsMcp) {
        const descriptor = this.ports.resources.buildSkillsMcpServer(this.resourcesDir)
        if (!descriptor) {
          this.callbacks.onLog?.('warn', '技能 MCP 描述符构建失败，本次会话无技能 MCP')
        } else {
          const callerNames = new Set<string>()
          for (const entry of mcpServers) {
            if (
              entry !== null &&
              typeof entry === 'object' &&
              typeof (entry as { name?: unknown }).name === 'string'
            ) {
              callerNames.add((entry as { name: string }).name)
            }
          }
          if (callerNames.has(descriptor.name)) {
            this.callbacks.onLog?.('warn', '调用方已有同名技能 MCP 服务，保留调用方版本', {
              name: descriptor.name,
            })
          } else {
            mcpServers = [...mcpServers, descriptor]
            skillsExposed = 'mcp-exposed'
          }
        }
      }

      const sessionMeta = mergeSessionMeta(
        (!this.sessionConfig || this.runtimeInfo.id === 'agy') &&
          this.resourcesDir &&
          this.resourcePrep?.report.bridgeSupported
          ? this.plugin.resources?.sessionMeta?.(this.resourcesDir)
          : undefined,
        options?.codeMode,
        this.initResponse?.agentCapabilities,
      )

      const openResult = await restoreOrCreateAcpSession({
        request: (method, params) => {
          if (generation !== this.connectionGen) throw new Error('Connection changed while opening session')
          return endpoint.request(method, params, { timeoutMs: this.requestTimeoutMs })
        },
        cwd: this.workspaceRoot,
        resumeSessionId: resumeSessionId ?? null,
        restorePolicy,
        resumeSupported,
        loadSupported,
        mcpServers,
        sessionMeta,
        preserveMcpOnRetry: true,
        log: (level, msg, meta) => this.callbacks.onLog?.(level, msg, meta),
      })

      if (generation !== this.connectionGen || !this.isConnected) {
        return err(clientError('open_session', 'CANCELLED', 'Connection changed while opening session'))
      }
      if (!openResult.mcpServersAccepted) skillsExposed = 'none'
      if (options?.mcpHealth && mcpServers.length) {
        this.mcpRecovery.register({
          sessionId: openResult.sessionId,
          cwd: this.workspaceRoot,
          mcpServers,
          sessionMeta: openResult.nativeSessionAccepted ? sessionMeta : undefined,
          monitor: options.mcpHealth,
        })
      } else {
        this.mcpRecovery.unregister(openResult.sessionId)
      }

      this.sessionLedger.set(openResult.sessionId, {
        restoreMethod: openResult.restoreMethod,
        gen: this.connectionGen,
        skillsExposed,
        nativeRules: openResult.nativeSessionAccepted,
      })
      this.endedSessions.delete(openResult.sessionId)

      const resourceReport: AppResourceReport | null = this.resourcePrep?.report
        ? {
            ...this.resourcePrep.report,
            skillsFound: [...this.resourcePrep.report.skillsFound],
            skillsExposed,
            rulesApplied:
              openResult.nativeSessionAccepted ||
              (!this.plugin.resources?.sessionMeta &&
                openResult.restoreMethod === 'new' &&
                this.resourcePrep.report.bridgeSupported === true &&
                this.resourcePrep.report.rulesPrepared === true),
            ...(openResult.restoreMethod !== 'new' && !openResult.nativeSessionAccepted
              ? { reason: 'session-restored-not-verified' }
              : {}),
          }
        : null

      return ok({
        sessionId: openResult.sessionId,
        restoreMethod: openResult.restoreMethod,
        configOptions: openResult.configOptions,
        resourceReport,
        openReport: {
          sessionId: openResult.sessionId,
          requestedSessionId: openResult.requestedSessionId ?? null,
          restoreMethod: openResult.restoreMethod,
          sessionRestored: openResult.sessionRestored && openResult.sessionId === openResult.requestedSessionId,
          restoreAttempts: openResult.restoreAttempts,
          mcpStatus: mcpServers.length === 0 ? 'none' : openResult.mcpServersAccepted ? 'accepted' : 'not_accepted',
        },
      })
    } catch (e) {
      if (generation !== this.connectionGen) {
        return err(clientError('open_session', 'CANCELLED', 'Connection changed while opening session'))
      }
      if (e instanceof AcpSessionRestoreError) {
        return err({
          ...clientError('open_session', 'ACP_SESSION_RESTORE_FAILED', e.message),
          requestedSessionId: e.requestedSessionId,
          restoreAttempts: e.restoreAttempts,
        })
      }
      return err(rpcFailure('open_session', e))
    } finally {
      if (restoringId && generation === this.connectionGen) this.restoringSessions.delete(restoringId)
    }
  }

  private async request<T>(stage: AcpErrorStage, method: string, params: unknown): Promise<Result<T, AppError>> {
    const endpoint = this.connection?.endpoint
    if (!endpoint || !this.isConnected) {
      return err(clientError(stage, 'ACP_NOT_CONNECTED', 'Agent is not connected'))
    }
    const generation = this.connectionGen
    try {
      const response = await endpoint.request<T>(method, params, { timeoutMs: this.requestTimeoutMs })
      if (generation === this.connectionGen) return ok(response)
    } catch (error) {
      if (generation === this.connectionGen) return err(rpcFailure(stage, error))
    }
    return err(clientError(stage, 'CANCELLED', 'Connection changed during request'))
  }

  requestAgent(method: string, params?: unknown): Promise<Result<unknown, AppError>> {
    if (typeof method !== 'string' || !method.trim()) {
      return Promise.resolve(err(clientError('agent_request', 'INVALID_ARGUMENT', 'Agent method is required')))
    }
    return this.request('agent_request', method, params)
  }

  async listSessions(options: AcpListSessionsOptions = {}): Promise<Result<AcpSessionPage, AppError>> {
    const stage = 'list_sessions'
    if (!this.isConnected) return err(clientError(stage, 'ACP_NOT_CONNECTED', 'Agent is not connected'))
    if (!hasSessionCapability(this.initResponse?.agentCapabilities, 'list')) {
      return err(clientError(stage, 'ACP_UNSUPPORTED', 'Agent does not advertise session/list'))
    }
    const { cwd, cursor } = options ?? {}
    if ((cwd != null && (typeof cwd !== 'string' || !this.ports.resources.isAbsolutePath(cwd))) ||
      (cursor != null && typeof cursor !== 'string')) {
      return err(clientError(stage, 'INVALID_ARGUMENT', 'Session list requires an absolute cwd and a string cursor when provided'))
    }
    const result = await this.request<AcpSessionPage & { cursor?: string | null }>(stage, 'session/list', { cwd, cursor })
    if (!result.ok) return result
    const page = result.value
    if (!Array.isArray(page?.sessions) || page.sessions.some(session =>
      typeof session?.sessionId !== 'string' || typeof session.cwd !== 'string')) {
      return err(clientError(stage, 'ACP_PROTOCOL_ERROR', 'Agent returned an invalid session list'))
    }
    const nextCursor = page.nextCursor !== undefined ? page.nextCursor : page.cursor
    if (nextCursor != null && typeof nextCursor !== 'string') {
      return err(clientError(stage, 'ACP_PROTOCOL_ERROR', 'Agent returned an invalid session cursor'))
    }
    return ok({ sessions: page.sessions, nextCursor: nextCursor ?? null })
  }

  closeSession(sessionId: string): Promise<Result<void, AppError>> {
    return this.endSession('close', sessionId)
  }

  deleteSession(sessionId: string): Promise<Result<void, AppError>> {
    return this.endSession('delete', sessionId)
  }

  private async endSession(action: 'close' | 'delete', sessionId: string): Promise<Result<void, AppError>> {
    const stage = action === 'close' ? 'close_session' : 'delete_session'
    const method = `session/${action}`
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return err(clientError(stage, 'INVALID_ARGUMENT', 'Session ID is required'))
    }
    if (!this.isConnected) return err(clientError(stage, 'ACP_NOT_CONNECTED', 'Agent is not connected'))
    if (!hasSessionCapability(this.initResponse?.agentCapabilities, action)) {
      return err(clientError(stage, 'ACP_UNSUPPORTED', `Agent does not advertise ${method}`))
    }
    if (this.inflightTrackers.has(sessionId) || this.endingSessions.has(sessionId) || this.restoringSessions.has(sessionId)) {
      return err(clientError(stage, 'INVALID_STATE', 'Session has an operation in progress'))
    }
    const generation = this.connectionGen
    this.endingSessions.add(sessionId)
    try {
      const result = await this.request(stage, method, { sessionId })
      if (!result.ok) return result
      if (generation !== this.connectionGen) return err(clientError(stage, 'CANCELLED', 'Connection changed during request'))
      this.sessionLedger.delete(sessionId)
      this.endedSessions.add(sessionId)
      this.compatSentDigests.delete(sessionId)
      this.commandsCache.delete(sessionId)
      this.quotaCache.delete(sessionId)
      this.eventListeners.delete(sessionId)
      this.mcpRecovery.unregister(sessionId)
      this.permissions.cancel('session_cancelled', sessionId)
      try {
        this.connection?.releaseSession?.(sessionId)
      } catch (error) {
        this.log('warn', 'Session terminal cleanup failed', error)
      }
      return ok(undefined)
    } finally {
      if (generation === this.connectionGen) this.endingSessions.delete(sessionId)
    }
  }

  async promptSession(
    sessionId: string,
    promptText: string,
    options?: AcpPromptOptions,
  ): Promise<Result<unknown, AppError>> {
    const endpoint = this.connection?.endpoint
    if (!endpoint || !this.isConnected) {
      return err(clientError('prompt', 'ACP_NOT_CONNECTED', 'Agent is not connected'))
    }
    const unavailable = this.sessionOperationError('prompt', sessionId)
    if (unavailable) return err(unavailable)
    if (this.inflightTrackers.has(sessionId)) return err(clientError('prompt', 'INVALID_STATE', 'Session already has an in-flight prompt'))

    const generation = this.connectionGen
    const result = await this.runPrompt(endpoint, generation, sessionId, promptText, options)
    if (generation === this.connectionGen) {
      this.emitSessionEvent(result.ok
        ? { type: 'prompt_finished', sessionId, raw: result.value, stopReason: readPromptStopReason(result.value) }
        : { type: 'prompt_failed', sessionId, error: result.error })
    }
    return result
  }

  private async runPrompt(
    endpoint: AgentTransportConnection['endpoint'],
    generation: number,
    sessionId: string,
    promptText: string,
    options?: AcpPromptOptions,
  ): Promise<Result<unknown, AppError>> {
    const tracker = endpoint.createActivityController()
    this.inflightTrackers.set(sessionId, tracker)
    let stage: AcpErrorStage = 'mcp_recovery'

    try {
      await this.mcpRecovery.ensureReady(sessionId)
      if (generation !== this.connectionGen || !this.isConnected) {
        throw new AcpMcpRecoveryCancelledError('ACP connection changed')
      }
      stage = 'prompt'

      const prompt: Array<Record<string, unknown>> = [{ type: 'text', text: promptText }]
      for (const image of options?.images ?? []) {
        if (!image?.data || !image?.mimeType) continue
        prompt.push({ type: 'image', mimeType: image.mimeType, data: image.data })
      }

      const compat = this.buildCompatPrepend(sessionId)
      const blocks = compat ? [{ type: 'text', text: compat }, ...prompt] : prompt

      const hasIdleOption = options?.idleTimeoutMs !== undefined
      const hasTimeoutOption = options?.timeoutMs !== undefined
      const idleTimeoutMs = hasIdleOption
        ? options!.idleTimeoutMs!
        : hasTimeoutOption
          ? 0
          : this.promptIdleTimeoutMs
      const maxDurationMs = options?.maxDurationMs ?? options?.timeoutMs ?? this.promptMaxDurationMs

      const response = await endpoint.requestWithActivity(
        ACP_METHODS.sessionPrompt,
        { sessionId, prompt: blocks },
        { idleTimeoutMs, maxDurationMs, activity: tracker },
      )
      if (generation !== this.connectionGen) return err(clientError(stage, 'CANCELLED', 'ACP connection changed'))
      return ok(response)
    } catch (e) {
      if (generation !== this.connectionGen || e instanceof AcpMcpRecoveryCancelledError) {
        return err(clientError(stage, 'CANCELLED', e instanceof AcpMcpRecoveryCancelledError ? e.message : 'ACP connection changed'))
      }
      if (e instanceof SdkRequestTimeoutError && stage === 'prompt') {
        this.permissions.cancel('session_cancelled', sessionId)
        void endpoint.notify(ACP_METHODS.sessionCancel, { sessionId }).catch(() => undefined)
      }
      return err(rpcFailure(stage, e))
    } finally {
      if (generation === this.connectionGen) this.inflightTrackers.delete(sessionId)
    }
  }

  private buildCompatPrepend(sessionId: string): string | null {
    if (!this.resourcesDir) return null
    if (this.sessionConfig?.nativeRules) return null
    const entry = this.sessionLedger.get(sessionId)
    if (!entry) return null
    const connReport = this.resourcePrep?.report
    const nativelyDelivered =
      entry.nativeRules ||
      (!this.plugin.resources?.sessionMeta &&
        entry.restoreMethod === 'new' &&
        entry.gen === this.connectionGen &&
        connReport?.rulesPrepared === true &&
        connReport?.bridgeSupported === true)
    if (nativelyDelivered) return null

    const load = this.ports.resources.readResourcesDir(this.resourcesDir)
    const rulesText = this.ports.resources.readRulesText(this.resourcesDir)
    const digest = this.ports.resources.digestResources(load)
    const sentDigests = this.compatSentDigests.get(sessionId) ?? new Set<string | null>()
    if (sentDigests.has(digest)) return null

    const text = buildCompatGuideText({
      rulesText,
      skills: load.skills.map((s) => ({ name: s.name, description: s.description })),
      skillsViaMcp: entry.skillsExposed === 'mcp-exposed',
      digest,
      sessionId,
      generation: this.connectionGen,
    })
    if (!text) return null
    sentDigests.add(digest)
    this.compatSentDigests.set(sessionId, sentDigests)
    return text
  }

  private sessionOperationError(stage: AcpErrorStage, sessionId: string): AppError | undefined {
    if (this.endedSessions.has(sessionId)) return { ...clientError(stage, 'INVALID_STATE', 'Session is closed or deleted'), nextAction: 'check_session' }
    if (this.endingSessions.has(sessionId) || this.restoringSessions.has(sessionId)) {
      return clientError(stage, 'INVALID_STATE', 'Session has an operation in progress')
    }
  }

  async cancelSession(sessionId: string): Promise<Result<void, AppError>> {
    const endpoint = this.connection?.endpoint
    if (!endpoint || !this.isConnected) return err(clientError('cancel', 'ACP_NOT_CONNECTED', 'Agent is not connected'))
    const unavailable = this.sessionOperationError('cancel', sessionId)
    if (unavailable) return err(unavailable)
    this.mcpRecovery.cancel(sessionId)
    const generation = this.connectionGen
    try {
      const notifying = endpoint.notify(ACP_METHODS.sessionCancel, { sessionId })
      this.permissions.cancel('session_cancelled', sessionId)
      await notifying
      if (generation === this.connectionGen) return ok(undefined)
    } catch (error) {
      if (generation === this.connectionGen) return err(rpcFailure('cancel', error))
    }
    return err(clientError('cancel', 'CANCELLED', 'Connection changed during cancellation'))
  }

  async setSessionConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<Result<unknown, AppError>> {
    const unavailable = this.sessionOperationError('configure', sessionId)
    if (unavailable) return err(unavailable)
    return this.request('configure', ACP_METHODS.sessionSetConfigOption, { sessionId, configId, value })
  }

  disconnect(reason?: string): Promise<void> {
    if (this.disconnecting) return this.disconnecting
    ++this.connectionGen
    this.disconnecting = Promise.resolve().then(() => this.teardown(reason)).finally(() => {
      this.disconnecting = undefined
    })
    return this.disconnecting
  }

  private async teardown(reason?: string): Promise<void> {
    this.mcpRecovery.reset()
    this.inflightTrackers.clear()
    this.permissions.cancel('connection_closed')
    this.setStatus('disconnected', reason)
    this.resourcePrep = null

    if (hasSessionCapability(this.initResponse?.agentCapabilities, 'close') && this.connection) {
      const sessions = [...this.sessionLedger.keys()].filter(id => !this.endingSessions.has(id))
      const failed = await this.connection.endpoint.closeSessions(sessions).catch(() => sessions)
      if (failed.length) {
        this.log('warn', 'Session close failed before process teardown', {
          count: failed.length,
        })
      }
    }

    this.sessionLedger.clear()
    this.compatSentDigests.clear()
    this.commandsCache.clear()
    this.endingSessions.clear()
    this.endedSessions.clear()
    this.restoringSessions.clear()
    this.eventListeners.clear()

    try {
      this.connection?.close()
    } catch {
      // ignore teardown errors
    } finally {
      this.connection = null
      this.initResponse = null
    }

    if (this.processHandle && this.processHandle.isAlive()) {
      try {
        this.processHandle.kill()
      } catch {
        // ignore kill errors
      }
      this.processHandle = null
    }

    const config = this.sessionConfig
    this.sessionConfig = null
    if (config) {
      try {
        await config.dispose()
      } catch {
        this.log('warn', 'Session configuration cleanup failed; directory retained', {
          directory: config.directory,
        })
      }
    }
  }

  private setStatus(status: AcpConnectionStatus, detail?: string): void {
    this.status = status
    try {
      this.callbacks.onStatusChange?.(status, detail)
    } catch (error) {
      this.log('warn', 'Status listener failed', error)
    }
  }

  private log(level: 'info' | 'warn' | 'error', message: string, meta?: unknown): void {
    try {
      this.callbacks.onLog?.(level, message, meta)
    } catch {
      // Logging must not interrupt session or connection cleanup.
    }
  }
}
