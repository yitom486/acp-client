import {
  AcpClientEngine,
  type AcpClientCallbacks,
  type AcpClientEngineOptions,
  type AcpClientEnginePorts,
  type AcpCreateSessionOptions,
  type AcpDisconnectOptions,
  type AcpPromptOptions,
} from '../../../application'
import { createDefaultAcpPorts } from '../../../bootstrap/default-ports'
import type {
  AcpAgentQuota,
  AcpConnectionStatus,
  AcpListSessionsOptions,
  AcpSessionModes,
  AcpSessionOpenReport,
  AcpSessionPage,
  AcpSessionRestoreMethod,
  AppError,
  AppResourceReport,
  Result,
} from '../../../domain/contracts'
import type { AcpAvailableCommand } from '../../../domain/session/available-commands'
import type { AcpTrustedMcpRule } from '../../../domain/session/permission'
import type { AcpAgentCapabilities } from '../../../domain/session/session-capabilities'
import type { AcpSessionEventListener } from '../../../domain/session/session-events'
import type {
  AcpRuntimePlugin,
  AgentInitializeResponse,
  HostFsPort,
  HostTerminalEnvOptions,
  ReadonlyRuntimeRegistryPort,
} from '../../../ports'

export type { AcpClientCallbacks, AcpCreateSessionOptions, AcpDisconnectOptions, AcpPromptOptions }

export interface AcpClientOptions extends AcpClientEngineOptions {
  /** Optional isolated runtime registry (defaults to built-in 10 runtimes). */
  runtimeRegistry?: ReadonlyRuntimeRegistryPort
  /** Optional environment inheritance/filtering rules for ACP host terminals. */
  terminalEnv?: HostTerminalEnvOptions
  /** Optional custom host filesystem port implementation. */
  hostFs?: HostFsPort
  /** Optional decorator around the default Node host filesystem port (ignored if `hostFs` is set). */
  wrapFs?: (baseFs: HostFsPort) => HostFsPort
  /** Optional port overrides for custom host adapters or pure in-memory testing. */
  ports?: Partial<AcpClientEnginePorts>
}

export class AcpSessionHandle {
  constructor(
    public readonly sessionId: string,
    private readonly client: AcpClient,
    public readonly restoreMethod: AcpSessionRestoreMethod,
    public readonly configOptions?: unknown,
    public readonly resourceReport?: AppResourceReport | null,
    public readonly openReport: AcpSessionOpenReport = {
      sessionId,
      requestedSessionId: restoreMethod === 'new' ? null : sessionId,
      restoreMethod,
      sessionRestored: restoreMethod !== 'new',
      restoreAttempts: [],
      mcpStatus: 'none',
    },
    public readonly modes?: AcpSessionModes,
  ) {}

  async prompt(promptText: string, options?: AcpPromptOptions): Promise<Result<unknown, AppError>> {
    return this.client.promptSession(this.sessionId, promptText, options)
  }

  get quota(): AcpAgentQuota | undefined {
    return this.client.getCachedQuota(this.sessionId)
  }

  async getQuota(): Promise<AcpAgentQuota | null> {
    return this.client.getQuota(this.sessionId)
  }

  get availableCommands(): AcpAvailableCommand[] | undefined {
    return this.client.getAvailableCommands(this.sessionId)
  }

  cancel(): Promise<Result<void, AppError>> {
    return this.client.cancelSession(this.sessionId)
  }

  close(): Promise<Result<void, AppError>> {
    return this.client.closeSession(this.sessionId)
  }

  delete(): Promise<Result<void, AppError>> {
    return this.client.deleteSession(this.sessionId)
  }

  subscribe(listener: AcpSessionEventListener): () => void {
    return this.client.subscribeSession(this.sessionId, listener)
  }

  async setConfigOption(configId: string, value: string | boolean): Promise<Result<unknown, AppError>> {
    return this.client.setSessionConfigOption(this.sessionId, configId, value)
  }

  async setMode(modeId: string): Promise<Result<unknown, AppError>> {
    return this.client.setSessionMode(this.sessionId, modeId)
  }

  setTrustedMcpTools(rules: AcpTrustedMcpRule[]): Result<void, AppError> {
    return this.client.setSessionTrustedMcpTools(this.sessionId, rules)
  }
}

/**
 * Driving Adapter: Public TypeScript/Node SDK Facade over `AcpClientEngine`.
 */
export class AcpClient {
  private readonly engine: AcpClientEngine

  constructor(options: AcpClientOptions) {
    const ports = createDefaultAcpPorts({
      runtimeRegistry: options.runtimeRegistry,
      terminalOutputByteLimit: options.terminalOutputByteLimit,
      terminalEnv: options.terminalEnv,
      hostFs: options.hostFs,
      wrapFs: options.wrapFs,
      overrides: options.ports,
    })
    this.engine = new AcpClientEngine(options, ports)
  }

  get currentStatus(): AcpConnectionStatus {
    return this.engine.currentStatus
  }

  get isConnected(): boolean {
    return this.engine.isConnected
  }

  get agent(): unknown {
    return this.engine.agent
  }

  get initializeResponse(): AgentInitializeResponse | null {
    return this.engine.initializeResponse
  }

  get resourceReport(): AppResourceReport | null {
    return this.engine.resourceReport
  }

  get runtimePlugin(): AcpRuntimePlugin {
    return this.engine.runtimePlugin
  }

  /** Effective capabilities (declared upper bounds narrowed by initialize response when connected). */
  get capabilities(): AcpAgentCapabilities {
    return this.engine.capabilities
  }

  authenticate(methodId: string): Promise<Result<void, AppError>> {
    return this.engine.authenticate(methodId)
  }

  logout(): Promise<Result<void, AppError>> {
    return this.engine.logout()
  }

  connect(): Promise<Result<{ status: AcpConnectionStatus; init: AgentInitializeResponse }, AppError>> {
    return this.engine.connect()
  }

  requestAgent(method: string, params?: unknown): Promise<Result<unknown, AppError>> {
    return this.engine.requestAgent(method, params)
  }

  listSessions(options?: AcpListSessionsOptions): Promise<Result<AcpSessionPage, AppError>> {
    return this.engine.listSessions(options)
  }

  closeSession(sessionId: string): Promise<Result<void, AppError>> {
    return this.engine.closeSession(sessionId)
  }

  deleteSession(sessionId: string): Promise<Result<void, AppError>> {
    return this.engine.deleteSession(sessionId)
  }

  subscribeSession(sessionId: string, listener: AcpSessionEventListener): () => void {
    return this.engine.subscribeSession(sessionId, listener)
  }

  getCachedQuota(sessionId?: string): AcpAgentQuota | undefined {
    return this.engine.getCachedQuota(sessionId)
  }

  getQuota(sessionId?: string): Promise<AcpAgentQuota | null> {
    return this.engine.getQuota(sessionId)
  }

  getAvailableCommands(sessionId: string): AcpAvailableCommand[] | undefined {
    return this.engine.getAvailableCommands(sessionId)
  }

  waitForAvailableCommands(sessionId: string, timeoutMs = 150): Promise<AcpAvailableCommand[] | undefined> {
    return this.engine.waitForAvailableCommands(sessionId, timeoutMs)
  }

  async createSession(
    options?: AcpCreateSessionOptions,
  ): Promise<Result<AcpSessionHandle, AppError>> {
    const opened = await this.engine.createSession(options)
    if (!opened.ok) return opened
    return {
      ok: true,
      value: new AcpSessionHandle(
        opened.value.sessionId,
        this,
        opened.value.restoreMethod,
        opened.value.configOptions,
        opened.value.resourceReport,
        opened.value.openReport,
        opened.value.modes,
      ),
    }
  }

  promptSession(
    sessionId: string,
    promptText: string,
    options?: AcpPromptOptions,
  ): Promise<Result<unknown, AppError>> {
    return this.engine.promptSession(sessionId, promptText, options)
  }

  cancelSession(sessionId: string): Promise<Result<void, AppError>> {
    return this.engine.cancelSession(sessionId)
  }

  setSessionConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<Result<unknown, AppError>> {
    return this.engine.setSessionConfigOption(sessionId, configId, value)
  }

  setSessionMode(sessionId: string, modeId: string): Promise<Result<unknown, AppError>> {
    return this.engine.setSessionMode(sessionId, modeId)
  }

  setSessionTrustedMcpTools(sessionId: string, rules: AcpTrustedMcpRule[]): Result<void, AppError> {
    return this.engine.setSessionTrustedMcpTools(sessionId, rules)
  }

  disconnect(reason?: string, options?: AcpDisconnectOptions): Promise<void> {
    return this.engine.disconnect(reason, options)
  }
}
