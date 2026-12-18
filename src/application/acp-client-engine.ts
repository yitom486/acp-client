import type { AcpAgentQuota, AcpConnectionStatus, AcpListSessionsOptions, AcpSessionPage, AppError, AppResourceReport, Result } from '../domain/contracts'
import type { AcpAvailableCommand } from '../domain/session/available-commands'
import type { AcpPermissionMode, AcpTrustedMcpRule } from '../domain/session/permission'
import type { AcpAgentCapabilities } from '../domain/session/session-capabilities'
import type { AcpSessionEventListener } from '../domain/session/session-events'
import type { AcpRuntimePlugin, AgentInitializeResponse } from '../ports'
import { resolveClientConfiguration } from './client-configuration'
import { ClientConnection } from './client-connection'
import { ClientResources } from './client-resources'
import { ClientSessions } from './client-sessions'
import type {
  AcpClientEngineOptions,
  AcpClientEnginePorts,
  AcpCompactSessionOptions,
  AcpCreateSessionOptions,
  AcpDisconnectOptions,
  AcpForkSessionOptions,
  AcpPromptOptions,
  AcpRewindSessionOptions,
  AcpSessionOpened,
  AcpSteerOptions,
} from './client-types'

export type * from './client-types'

/** Composes the connection and sessions behind the public client API. */
export class AcpClientEngine {
  private readonly connection: ClientConnection
  private readonly resources: ClientResources
  private readonly sessions: ClientSessions
  private readonly plugin: AcpRuntimePlugin

  constructor(options: AcpClientEngineOptions, ports: AcpClientEnginePorts) {
    const config = resolveClientConfiguration(options, ports)
    this.plugin = config.plugin
    this.resources = new ClientResources(config, ports.resources)
    this.sessions = new ClientSessions(config, this.resources, () => this.connection)
    this.connection = new ClientConnection(config, ports, this.resources, this.sessions)
  }

  get currentStatus(): AcpConnectionStatus {
    return this.connection.currentStatus
  }

  get isConnected(): boolean {
    return this.connection.isConnected
  }

  get agent(): unknown {
    return this.connection.agent
  }

  get initializeResponse(): AgentInitializeResponse | null {
    return this.connection.initializeResponse
  }

  get resourceReport(): AppResourceReport | null {
    return this.resources.resourceReport
  }

  get runtimePlugin(): AcpRuntimePlugin {
    return this.plugin
  }

  /** Effective capabilities (declared upper bounds narrowed by initialize response when connected). */
  get capabilities(): AcpAgentCapabilities {
    return this.connection.capabilities
  }

  capabilitiesFor(sessionId: string): AcpAgentCapabilities {
    return this.connection.capabilitiesFor(sessionId)
  }

  subscribeSession(sessionId: string, listener: AcpSessionEventListener): () => void {
    return this.sessions.subscribeSession(sessionId, listener)
  }

  touchSessionActivity(sessionId?: string): void {
    return this.sessions.touchSessionActivity(sessionId)
  }

  pauseSessionActivity(sessionId?: string): () => void {
    return this.sessions.pauseSessionActivity(sessionId)
  }

  authenticate(methodId: string): Promise<Result<void, AppError>> {
    return this.connection.authenticate(methodId)
  }

  logout(): Promise<Result<void, AppError>> {
    return this.connection.logout()
  }

  connect(): Promise<Result<{ status: AcpConnectionStatus; init: AgentInitializeResponse }, AppError>> {
    return this.connection.connect()
  }

  getCachedQuota(sessionId?: string): AcpAgentQuota | undefined {
    return this.sessions.getCachedQuota(sessionId)
  }

  getQuota(
    sessionIdOrOptions?: string | import('./client-types').AcpClientGetQuotaOptions,
  ): Promise<AcpAgentQuota | null> {
    return this.sessions.getQuota(sessionIdOrOptions)
  }

  getAvailableCommands(sessionId: string): AcpAvailableCommand[] | undefined {
    return this.sessions.getAvailableCommands(sessionId)
  }

  waitForAvailableCommands(sessionId: string, timeoutMs = 150): Promise<AcpAvailableCommand[] | undefined> {
    return this.sessions.waitForAvailableCommands(sessionId, timeoutMs)
  }

  createSession(
    options?: AcpCreateSessionOptions,
  ): Promise<Result<AcpSessionOpened, AppError>> {
    return this.sessions.createSession(options)
  }

  requestAgent(method: string, params?: unknown): Promise<Result<unknown, AppError>> {
    return this.connection.requestAgent(method, params)
  }

  listSessions(options: AcpListSessionsOptions = {}): Promise<Result<AcpSessionPage, AppError>> {
    return this.sessions.listSessions(options)
  }

  closeSession(sessionId: string): Promise<Result<void, AppError>> {
    return this.sessions.closeSession(sessionId)
  }

  deleteSession(sessionId: string): Promise<Result<void, AppError>> {
    return this.sessions.deleteSession(sessionId)
  }

  promptSession(
    sessionId: string,
    promptText: string,
    options?: AcpPromptOptions,
  ): Promise<Result<unknown, AppError>> {
    return this.sessions.promptSession(sessionId, promptText, options)
  }

  cancelSession(sessionId: string): Promise<Result<void, AppError>> {
    return this.sessions.cancelSession(sessionId)
  }

  setSessionConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<Result<unknown, AppError>> {
    return this.sessions.setSessionConfigOption(sessionId, configId, value)
  }

  setSessionMode(sessionId: string, modeId: string): Promise<Result<unknown, AppError>> {
    return this.sessions.setSessionMode(sessionId, modeId)
  }

  steerSession(
    sessionId: string,
    promptText: string,
    options?: AcpSteerOptions,
  ): Promise<Result<unknown, AppError>> {
    return this.sessions.steerSession(sessionId, promptText, options)
  }

  forkSession(
    sessionId: string,
    options?: AcpForkSessionOptions,
  ): Promise<Result<AcpSessionOpened, AppError>> {
    return this.sessions.forkSession(sessionId, options)
  }

  rewindSession(
    sessionId: string,
    options?: AcpRewindSessionOptions,
  ): Promise<Result<unknown, AppError>> {
    return this.sessions.rewindSession(sessionId, options)
  }

  compactSession(
    sessionId: string,
    options?: AcpCompactSessionOptions,
  ): Promise<Result<unknown, AppError>> {
    return this.sessions.compactSession(sessionId, options)
  }

  setSessionPermissionMode(sessionId: string, mode: AcpPermissionMode): Result<void, AppError> {
    return this.sessions.setSessionPermissionMode(sessionId, mode)
  }

  setSessionTrustedMcpTools(sessionId: string, rules: AcpTrustedMcpRule[]): Result<void, AppError> {
    return this.sessions.setSessionTrustedMcpTools(sessionId, rules)
  }

  disconnect(reason?: string, options?: AcpDisconnectOptions): Promise<void> {
    return this.connection.disconnect(reason, options)
  }
}
