import {
  err, ok,
  type AcpAgentQuota, type AcpElicitationCompleteNotification, type AcpErrorStage,
  type AcpListSessionsOptions, type AcpPromptContentBlock, type AcpSessionPage, type AppError, type Result,
} from '../domain/contracts'
import { AvailableCommandsCache, type AcpAvailableCommand } from '../domain/session/available-commands'
import {
  extractMcpServerNames,
  matchTrustedMcpToolPermission,
  isAcpPermissionMode,
  type AcpPermissionMode,
  type AcpTrustedMcpRule,
} from '../domain/session/permission'
import { buildPromptContentBlocks } from '../domain/session/prompt-blocks'
import { QuotaCache } from '../domain/session/quota'
import { hasSessionCapability, parseLoadSessionSupported, parseResumeSessionSupported } from '../domain/session/session-capabilities'
import { normalizePromptResponseUsage, readPromptStopReason, type AcpSessionEventListener } from '../domain/session/session-events'
import type { AcpMcpHealthMonitor } from '../domain/transport/connection-health'
import { SdkRequestTimeoutError, type AgentRpcEndpoint, type AgentTransportHandlers, type SdkRequestActivityController } from '../ports'
import type { ClientConfiguration } from './client-configuration'
import type { ClientConnection } from './client-connection'
import type { ClientResources, ResourceSession } from './client-resources'
import { ClientSessionEvents } from './client-session-events'
import type {
  AcpCompactSessionOptions,
  AcpCreateSessionOptions,
  AcpForkSessionOptions,
  AcpPromptOptions,
  AcpRewindSessionOptions,
  AcpSessionOpened,
  AcpSteerOptions,
} from './client-types'
import { clientError, rpcFailure } from './client-error'
import { ElicitationCoordinator } from './elicitation-coordinator'
import { AcpMcpRecoveryCancelledError, AcpMcpSessionRecovery } from './mcp-session-recovery'
import { eligibleForApproval, SessionApprovals } from './session-approvals'
import { PermissionCoordinator } from './permission-coordinator'
import { AcpSessionRestoreError, restoreOrCreateAcpSession } from './session-open'

const ACP_METHODS = {
  sessionPrompt: 'session/prompt',
  sessionSteer: 'session/steer',
  sessionFork: 'session/fork',
  sessionRewind: 'session/rewind',
  sessionCompact: 'session/compact',
  sessionCancel: 'session/cancel',
  sessionSetConfigOption: 'session/set_config_option',
  sessionSetMode: 'session/set_mode',
} as const

type SessionConnection = Pick<ClientConnection,
  'capabilities' | 'capabilitiesFor' | 'endpoint' | 'generation' | 'initializeResponse' | 'isConnected' | 'request' | 'releaseSession'>

export class ClientSessions {
  private readonly suppressedSessions = new Map<string, number>()
  private readonly replayingSessions = new Map<string, number>()
  private globalSuppressionCount = 0

  private readonly commandsCache = new AvailableCommandsCache()
  private readonly quotaCache = new QuotaCache()
  private readonly permissions = new PermissionCoordinator()
  private readonly elicitations = new ElicitationCoordinator()
  private readonly mcpRecovery: AcpMcpSessionRecovery
  private readonly cancelling = new Set<string>()
  private readonly inflightTrackers = new Map<string, SdkRequestActivityController>()
  private readonly sessionLedger = new Map<string, ResourceSession>()
  private readonly nativeSessionOptions = new Map<string, Record<string, unknown>>()
  private readonly permissionBySession = new Map<
    string,
    {
      approvals: SessionApprovals
      rules: AcpTrustedMcpRule[]
      registeredServers: Set<string>
      mcpHealth?: AcpMcpHealthMonitor
    }
  >()
  private readonly mutatingSessions = new Set<string>()
  private readonly restoringSessions = new Set<string>()
  private readonly endedSessions = new Set<string>()
  private readonly events: ClientSessionEvents

  constructor(
    private readonly config: ClientConfiguration,
    private readonly resources: ClientResources,
    private readonly getConnection: () => SessionConnection,
  ) {
    this.events = new ClientSessionEvents(config)
    this.mcpRecovery = new AcpMcpSessionRecovery({
      request: (method, params, signal) => {
        const endpoint = this.connection.endpoint
        if (!endpoint) throw new AcpMcpRecoveryCancelledError('ACP connection closed')
        const sessionId = (params as { sessionId?: string } | undefined)?.sessionId
        const nativeOptions = sessionId ? this.nativeSessionOptions.get(sessionId) : undefined
        return endpoint.request(method, nativeOptions ? { ...(params as Record<string, unknown>), nativeOptions } : params, { cancellationSignal: signal })
      },
      requestTimeoutMs: this.config.requestTimeoutMs,
      getCapabilities: () => ({
        resume: Boolean(
          this.connection.initializeResponse &&
            parseResumeSessionSupported(this.connection.initializeResponse.agentCapabilities ?? null),
        ),
        load: Boolean(
          this.connection.initializeResponse &&
            parseLoadSessionSupported(this.connection.initializeResponse.agentCapabilities ?? null),
        ),
      }),
      isConnected: () => this.connection.isConnected,
      isBusy: (sessionId) => [...this.inflightTrackers.keys()].some((id) => id !== sessionId),
      onSuppressUpdates: (suppress, sessionId) => {
        if (sessionId) {
          this.adjustSessionCounter(this.suppressedSessions, sessionId, suppress ? 1 : -1)
        } else {
          this.globalSuppressionCount = Math.max(0, this.globalSuppressionCount + (suppress ? 1 : -1))
        }
      },
      onEvent: (event) =>
        this.config.callbacks.onLog?.('info', 'mcp.recovery.' + event.type, {
          sessionId: event.sessionId,
          method: event.method,
        }),
      classifyError: this.config.plugin.errors?.classifyError,
      onRestartProcess: this.config.callbacks.onMcpColdRestart,
    })
  }

  private adjustSessionCounter(map: Map<string, number>, sessionId: string, delta: 1 | -1): void {
    const next = (map.get(sessionId) ?? 0) + delta
    if (next <= 0) map.delete(sessionId)
    else map.set(sessionId, next)
  }

  private get connection(): SessionConnection {
    return this.getConnection()
  }

  get hasActivePrompts(): boolean {
    return this.inflightTrackers.size > 0
  }

  get singleActiveSessionId(): string | undefined {
    return this.inflightTrackers.size === 1 ? this.inflightTrackers.keys().next().value : undefined
  }

  resetRecovery(): void {
    this.mcpRecovery.reset()
  }

  async onPermission(payload: Parameters<AgentTransportHandlers['onPermission']>[0]) {
    let normalized = payload.normalized
    const transform = this.config.plugin.dialect?.transformPermissionRequest
    if (!normalized && transform) {
      try {
        normalized = transform({
          sessionId: payload.sessionId,
          method: 'session/request_permission',
          params: payload.params,
        })
      } catch (error) {
        normalized = { kind: 'permission', nonAutoApprovable: true }
        this.config.log('warn', 'Runtime dialect transformPermissionRequest failed', error)
      }
    }

    const effectiveParams = normalized?.params ?? payload.params
    const id = payload.sessionId
    if (payload.signal.aborted || (id && this.cancelling.has(id))) return { outcome: 'cancelled' as const }
    const trust = id &&
      (effectiveParams.sessionId === undefined || effectiveParams.sessionId === id) &&
      (payload.params.sessionId === undefined || payload.params.sessionId === id) &&
      eligibleForApproval(payload.params, normalized) && eligibleForApproval(effectiveParams)
      ? this.permissionBySession.get(id) : undefined
    const tracker = id ? this.inflightTrackers.get(id) : undefined
    const decision = tracker ? trust?.approvals.evaluate(effectiveParams) : undefined
    if (decision?.granted) {
      this.config.log('info', 'permission.approved', { sessionId: id, mode: trust?.approvals.mode })
      return { outcome: 'selected' as const, optionId: decision.optionId }
    }
    if (trust) {
      if (
        trust.rules.length > 0 &&
        trust.registeredServers.size > 0 &&
        (!trust.mcpHealth || trust.mcpHealth.hasDiscoveredClient)
      ) {
        const matched = matchTrustedMcpToolPermission(effectiveParams, trust.rules, {
          registeredServers: trust.registeredServers,
        })
        if (matched) {
          this.config.log('info', 'permission.trusted_mcp_approved', {
            sessionId: payload.sessionId,
            serverName: matched.serverName,
            toolName: matched.toolName,
            optionId: matched.optionId,
          })
          return { outcome: 'selected' as const, optionId: matched.optionId }
        }
      }
    }
    const outcome = await this.permissions.handleRequest(this.config.callbacks.onPermissionRequest, {
      ...payload,
      ...(normalized ? { normalized } : {}),
    })
    if (id && decision?.remember && outcome.outcome === 'selected' && outcome.optionId === decision.optionId &&
      !outcome.answers && !payload.signal.aborted && tracker === this.inflightTrackers.get(id) && !this.cancelling.has(id)) {
      decision.remember()
    }
    return outcome
  }

  onElicitation(payload: Parameters<NonNullable<AgentTransportHandlers['onElicitation']>>[0]) {
    return this.elicitations.handleRequest(this.config.callbacks.onElicitationRequest, payload)
  }

  onElicitationComplete(params: AcpElicitationCompleteNotification): void {
    try {
      this.config.callbacks.onElicitationComplete?.(params)
    } catch (error) {
      this.config.log('warn', 'Elicitation complete listener failed', error)
    }
  }

  onUpdate(params: Record<string, unknown>): void {
    this.commandsCache.observe(params)
    this.quotaCache.observe(params, this.config.runtimeInfo.id)
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
    const suppressed =
      this.globalSuppressionCount > 0 ||
      (sessionId !== undefined && (this.suppressedSessions.get(sessionId) ?? 0) > 0)
    if (suppressed) return
    const isReplay = sessionId !== undefined &&
      ((this.replayingSessions.get(sessionId) ?? 0) > 0 ||
        (params._meta as { isReplay?: unknown } | undefined)?.isReplay === true)
    this.events.onUpdate(params, isReplay ? { isReplay: true } : undefined)
  }

  subscribeSession(sessionId: string, listener: AcpSessionEventListener): () => void {
    return this.events.subscribeSession(sessionId, listener)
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

  getCachedQuota(sessionId?: string): AcpAgentQuota | undefined {
    return this.quotaCache.get(sessionId, this.config.runtimeInfo.id)
  }

  async getQuota(
    sessionIdOrOptions?: string | import('./client-types').AcpClientGetQuotaOptions,
  ): Promise<AcpAgentQuota | null> {
    const opts =
      typeof sessionIdOrOptions === 'string'
        ? { sessionId: sessionIdOrOptions }
        : (sessionIdOrOptions ?? {})
    const sessionId = opts.sessionId
    const cached = this.getCachedQuota(sessionId)
    if (
      !opts.force &&
      cached &&
      this.config.quotaCacheTtlMs > 0 &&
      Date.now() - cached.updatedAt < this.config.quotaCacheTtlMs
    ) {
      return cached
    }
    if (this.config.plugin.quota?.probeQuota) {
      const endpoint = this.connection.isConnected ? this.connection.endpoint : undefined
      const hasExtraEnv = Object.keys(this.config.extraEnv).length > 0
      const env = opts.env ?? (hasExtraEnv ? { ...process.env, ...this.config.extraEnv } : undefined)
      const probed = await this.config.plugin.quota.probeQuota({
        sessionId,
        runtimeId: this.config.plugin.id,
        force: opts.force,
        proxySettings: opts.proxySettings ?? this.config.proxyOverride,
        ...(env ? { env } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(endpoint
          ? {
              requestAgent: <T = unknown>(method: string, params?: unknown) =>
                endpoint.request<T>(method, params, { timeoutMs: Math.min(this.config.requestTimeoutMs, 15_000) }),
            }
          : {}),
      })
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
    const endpoint = this.connection.endpoint
    if (!endpoint || !this.connection.isConnected) {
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
    if (options?.permissionMode !== undefined && !isAcpPermissionMode(options.permissionMode)) {
      return err(clientError('open_session', 'INVALID_ARGUMENT', 'Invalid permissionMode'))
    }
    if (options?.trustedMcpTools !== undefined && !Array.isArray(options.trustedMcpTools)) {
      return err(clientError('open_session', 'INVALID_ARGUMENT', 'trustedMcpTools must be an array'))
    }
    const restoringId = resumeSessionId?.trim()
    const nativeOptions = options?.nativeOptions
    if (nativeOptions !== undefined && (!nativeOptions || typeof nativeOptions !== 'object' || Array.isArray(nativeOptions))) {
      return err(clientError('open_session', 'INVALID_ARGUMENT', 'nativeOptions must be an object'))
    }
    if (nativeOptions && !this.config.plugin.transport?.acceptsNativeOptions) {
      return err(clientError('open_session', 'ACP_UNSUPPORTED', 'Runtime does not accept nativeOptions'))
    }
    if (this.mcpRecovery.isRecovering || (restoringId &&
      (this.mutatingSessions.has(restoringId) || this.restoringSessions.has(restoringId) || this.inflightTrackers.has(restoringId)))) {
      return err(clientError('open_session', 'INVALID_STATE', 'Wait for session operations before opening a session'))
    }

    const generation = this.connection.generation
    const init = this.connection.initializeResponse
    const resumeSupported = Boolean(init && parseResumeSessionSupported(init.agentCapabilities ?? null))
    const loadSupported = Boolean(init && parseLoadSessionSupported(init.agentCapabilities ?? null))
    if (restoringId) this.restoringSessions.add(restoringId)

    try {
      const plan = this.resources.planSession(options, this.connection.initializeResponse?.agentCapabilities)
      const { mcpServers, sessionMeta } = plan

      const openResult = await restoreOrCreateAcpSession({
        request: (method, params) => {
          if (generation !== this.connection.generation) throw new Error('Connection changed while opening session')
          const requestParams = nativeOptions ? { ...(params as Record<string, unknown>), nativeOptions } : params
          return endpoint.request(method, requestParams, { timeoutMs: this.config.requestTimeoutMs })
        },
        cwd: this.config.workspaceRoot,
        resumeSessionId: resumeSessionId ?? null,
        restorePolicy,
        resumeSupported,
        loadSupported,
        mcpServers,
        sessionMeta,
        preserveMcpOnRetry: true,
        onSuppressUpdates: restoringId
          ? (suppress) => {
              if (generation !== this.connection.generation) return
              const target = options?.suppressReplayUpdates ? this.suppressedSessions : this.replayingSessions
              this.adjustSessionCounter(target, restoringId, suppress ? 1 : -1)
            }
          : undefined,
        classifyError: this.config.plugin.errors?.classifyError,
        log: (level, msg, meta) => this.config.callbacks.onLog?.(level, msg, meta),
      })

      if (generation !== this.connection.generation || !this.connection.isConnected) {
        return err(clientError('open_session', 'CANCELLED', 'Connection changed while opening session'))
      }
      if (nativeOptions) this.nativeSessionOptions.set(openResult.sessionId, nativeOptions)
      if (options?.mcpHealth && mcpServers.length) {
        this.mcpRecovery.register({
          sessionId: openResult.sessionId,
          cwd: this.config.workspaceRoot,
          mcpServers,
          sessionMeta: openResult.nativeSessionAccepted ? sessionMeta : undefined,
          monitor: options.mcpHealth,
        })
      } else {
        this.mcpRecovery.unregister(openResult.sessionId)
      }

      const resourceSession: ResourceSession = {
        restoreMethod: openResult.restoreMethod,
        generation: this.connection.generation,
        skillsExposed: openResult.mcpServersAccepted ? plan.skillsExposed : 'none',
        nativeRules: openResult.nativeSessionAccepted,
      }
      this.sessionLedger.set(openResult.sessionId, resourceSession)
      this.permissionBySession.set(openResult.sessionId, {
        approvals: new SessionApprovals(options?.permissionMode),
        rules: openResult.mcpServersAccepted && options?.trustedMcpTools ? [...options.trustedMcpTools] : [],
        registeredServers: openResult.mcpServersAccepted ? extractMcpServerNames(mcpServers) : new Set(),
        mcpHealth: options?.mcpHealth,
      })
      this.endedSessions.delete(openResult.sessionId)

      const resourceReport = this.resources.reportSession(resourceSession)

      return ok({
        sessionId: openResult.sessionId,
        restoreMethod: openResult.restoreMethod,
        ...(openResult.modes ? { modes: openResult.modes } : {}),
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
      if (generation !== this.connection.generation) {
        return err(clientError('open_session', 'CANCELLED', 'Connection changed while opening session'))
      }
      if (e instanceof AcpSessionRestoreError) {
        return err({
          ...clientError('open_session', 'ACP_SESSION_RESTORE_FAILED', e.message),
          requestedSessionId: e.requestedSessionId,
          restoreAttempts: e.restoreAttempts,
        })
      }
      return err(
        rpcFailure('open_session', e, 'ACP_PROTOCOL_ERROR', {
          classifyError: this.config.plugin.errors?.classifyError,
        }),
      )
    } finally {
      if (restoringId && generation === this.connection.generation) this.restoringSessions.delete(restoringId)
    }
  }

  async listSessions(options: AcpListSessionsOptions = {}): Promise<Result<AcpSessionPage, AppError>> {
    const stage = 'list_sessions'
    if (!this.connection.isConnected) return err(clientError(stage, 'ACP_NOT_CONNECTED', 'Agent is not connected'))
    if (!hasSessionCapability(this.connection.initializeResponse?.agentCapabilities, 'list')) {
      return err(clientError(stage, 'ACP_UNSUPPORTED', 'Agent does not advertise session/list'))
    }
    const { cwd, cursor } = options ?? {}
    if ((cwd != null && (typeof cwd !== 'string' || !this.resources.isAbsolutePath(cwd))) ||
      (cursor != null && typeof cursor !== 'string')) {
      return err(clientError(stage, 'INVALID_ARGUMENT', 'Session list requires an absolute cwd and a string cursor when provided'))
    }
    const result = await this.connection.request<AcpSessionPage & { cursor?: string | null }>(stage, 'session/list', { cwd, cursor })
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
    if (!this.connection.isConnected) return err(clientError(stage, 'ACP_NOT_CONNECTED', 'Agent is not connected'))
    if (!hasSessionCapability(this.connection.initializeResponse?.agentCapabilities, action)) {
      return err(clientError(stage, 'ACP_UNSUPPORTED', `Agent does not advertise ${method}`))
    }
    if (this.inflightTrackers.has(sessionId) || this.mutatingSessions.has(sessionId) || this.restoringSessions.has(sessionId)) {
      return err(clientError(stage, 'INVALID_STATE', 'Session has an operation in progress'))
    }
    const generation = this.connection.generation
    this.mutatingSessions.add(sessionId)
    try {
      const result = await this.connection.request(stage, method, { sessionId })
      if (!result.ok) return result
      if (generation !== this.connection.generation) return err(clientError(stage, 'CANCELLED', 'Connection changed during request'))
      this.sessionLedger.delete(sessionId)
      this.nativeSessionOptions.delete(sessionId)
      this.permissionBySession.delete(sessionId)
      this.endedSessions.add(sessionId)
      this.resources.forgetSession(sessionId)
      this.commandsCache.delete(sessionId)
      this.quotaCache.delete(sessionId)
      this.events.delete(sessionId)
      this.mcpRecovery.unregister(sessionId)
      this.permissions.cancel('session_cancelled', sessionId)
      this.elicitations.cancel('session_cancelled', sessionId)
      try {
        this.connection.releaseSession(sessionId)
      } catch (error) {
        this.config.log('warn', 'Session terminal cleanup failed', error)
      }
      return ok(undefined)
    } finally {
      if (generation === this.connection.generation) this.mutatingSessions.delete(sessionId)
    }
  }

  private preparePrompt(
    stage: 'prompt' | 'steer', sessionId: string, text: string, options?: AcpPromptOptions | AcpSteerOptions,
  ): Result<AcpPromptContentBlock[], AppError> {
    let blocks: AcpPromptContentBlock[]
    try {
      blocks = buildPromptContentBlocks(text, options)
    } catch (error) {
      return err(clientError(stage, 'INVALID_ARGUMENT', error instanceof Error ? error.message : String(error)))
    }
    const first = blocks.findIndex(block => block.type === 'audio')
    if (first < 0) return ok(blocks)
    const support = this.connection.capabilitiesFor(sessionId).audioPromptSupport
    // Unknown ACP agents can still accept an explicitly supplied audio block.
    if (support !== 'unsupported' && support !== 'transport-unavailable') return ok(blocks)
    const fallback = options?.audioFallbackText
    if (typeof fallback !== 'string' || !fallback.trim()) {
      return err(clientError(stage, 'ACP_UNSUPPORTED', support === 'transport-unavailable'
        ? 'This transport cannot forward audio blocks. Provide a transcript or use a compatible media tool.'
        : 'Audio input is disabled for this session. Select an audio model or provide a transcript.'))
    }
    const converted = blocks.filter(block => block.type !== 'audio')
    converted.splice(first, 0, { type: 'text', text: fallback })
    return ok(converted)
  }

  async promptSession(
    sessionId: string,
    promptText: string,
    options?: AcpPromptOptions,
  ): Promise<Result<unknown, AppError>> {
    const endpoint = this.connection.endpoint
    if (!endpoint || !this.connection.isConnected) {
      return err(clientError('prompt', 'ACP_NOT_CONNECTED', 'Agent is not connected'))
    }
    const unavailable = this.sessionOperationError('prompt', sessionId)
    if (unavailable) return err(unavailable)
    if (this.inflightTrackers.has(sessionId)) return err(clientError('prompt', 'INVALID_STATE', 'Session already has an in-flight prompt'))

    const prepared = this.preparePrompt('prompt', sessionId, promptText, options)
    if (!prepared.ok) return prepared
    const promptBlocks = prepared.value

    const generation = this.connection.generation
    const result = await this.runPrompt(endpoint, generation, sessionId, promptBlocks, options)
    if (generation === this.connection.generation) {
      if (result.ok) {
        const promptUsage = normalizePromptResponseUsage(sessionId, result.value)
        if (promptUsage) this.events.emit(promptUsage)
      }
      this.events.emit(result.ok
        ? { type: 'prompt_finished', sessionId, raw: result.value, stopReason: readPromptStopReason(result.value) }
        : { type: 'prompt_failed', sessionId, error: result.error })
    }
    return result
  }

  private async runPrompt(
    endpoint: AgentRpcEndpoint,
    generation: number,
    sessionId: string,
    promptBlocks: AcpPromptContentBlock[],
    options?: AcpPromptOptions,
  ): Promise<Result<unknown, AppError>> {
    const tracker = endpoint.createActivityController()
    this.inflightTrackers.set(sessionId, tracker)
    let stage: AcpErrorStage = 'mcp_recovery'

    try {
      await this.mcpRecovery.ensureReady(sessionId)
      if (generation !== this.connection.generation || !this.connection.isConnected) {
        throw new AcpMcpRecoveryCancelledError('ACP connection changed')
      }
      stage = 'prompt'

      const compat = this.resources.buildCompatPrepend(sessionId, generation, this.sessionLedger.get(sessionId))
      const blocks = compat ? [{ type: 'text' as const, text: compat }, ...promptBlocks] : promptBlocks

      const hasIdleOption = options?.idleTimeoutMs !== undefined
      const hasTimeoutOption = options?.timeoutMs !== undefined
      const idleTimeoutMs = hasIdleOption
        ? options!.idleTimeoutMs!
        : hasTimeoutOption
          ? 0
          : this.config.promptIdleTimeoutMs
      const maxDurationMs = options?.maxDurationMs ?? options?.timeoutMs ?? this.config.promptMaxDurationMs

      const response = await endpoint.requestWithActivity(
        ACP_METHODS.sessionPrompt,
        { sessionId, prompt: blocks },
        { idleTimeoutMs, maxDurationMs, activity: tracker },
      )
      if (generation !== this.connection.generation) return err(clientError(stage, 'CANCELLED', 'ACP connection changed'))
      return ok(response)
    } catch (e) {
      if (generation !== this.connection.generation || e instanceof AcpMcpRecoveryCancelledError) {
        return err(clientError(stage, 'CANCELLED', e instanceof AcpMcpRecoveryCancelledError ? e.message : 'ACP connection changed'))
      }
      if (e instanceof SdkRequestTimeoutError && stage === 'prompt') {
        this.permissions.cancel('session_cancelled', sessionId)
        this.elicitations.cancel('session_cancelled', sessionId)
        void endpoint.notify(ACP_METHODS.sessionCancel, { sessionId }).catch(() => undefined)
      }
      return err(
        rpcFailure(stage, e, 'ACP_PROTOCOL_ERROR', {
          method: stage === 'prompt' ? ACP_METHODS.sessionPrompt : undefined,
          classifyError: this.config.plugin.errors?.classifyError,
        }),
      )
    } finally {
      if (generation === this.connection.generation) {
        this.cancelling.delete(sessionId)
        this.inflightTrackers.delete(sessionId)
      }
    }
  }

  private sessionOperationError(stage: AcpErrorStage, sessionId: string): AppError | undefined {
    if (this.endedSessions.has(sessionId)) return { ...clientError(stage, 'INVALID_STATE', 'Session is closed or deleted'), nextAction: 'check_session' }
    if (this.mutatingSessions.has(sessionId) || this.restoringSessions.has(sessionId)) {
      return clientError(stage, 'INVALID_STATE', 'Session has an operation in progress')
    }
  }

  async cancelSession(sessionId: string): Promise<Result<void, AppError>> {
    const endpoint = this.connection.endpoint
    if (!endpoint || !this.connection.isConnected) return err(clientError('cancel', 'ACP_NOT_CONNECTED', 'Agent is not connected'))
    const unavailable = this.sessionOperationError('cancel', sessionId)
    if (unavailable) return err(unavailable)
    if (this.inflightTrackers.has(sessionId)) this.cancelling.add(sessionId)
    this.mcpRecovery.cancel(sessionId)
    const generation = this.connection.generation
    try {
      const notifying = endpoint.notify(ACP_METHODS.sessionCancel, { sessionId })
      this.permissions.cancel('session_cancelled', sessionId)
      this.elicitations.cancel('session_cancelled', sessionId)
      await notifying
      if (generation === this.connection.generation) return ok(undefined)
    } catch (error) {
      if (generation === this.connection.generation) {
        return err(
          rpcFailure('cancel', error, 'ACP_PROTOCOL_ERROR', {
            method: ACP_METHODS.sessionCancel,
            classifyError: this.config.plugin.errors?.classifyError,
          }),
        )
      }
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
    return this.connection.request('configure', ACP_METHODS.sessionSetConfigOption, { sessionId, configId, value })
  }

  async setSessionMode(
    sessionId: string,
    modeId: string,
  ): Promise<Result<unknown, AppError>> {
    if (typeof sessionId !== 'string' || !sessionId.trim() || typeof modeId !== 'string' || !modeId.trim()) {
      return err(clientError('set_mode', 'INVALID_ARGUMENT', 'Session ID and mode ID are required'))
    }
    const unavailable = this.sessionOperationError('set_mode', sessionId)
    if (unavailable) return err(unavailable)
    return this.connection.request('set_mode', ACP_METHODS.sessionSetMode, { sessionId, modeId })
  }

  async steerSession(
    sessionId: string,
    promptText: string,
    options?: AcpSteerOptions,
  ): Promise<Result<unknown, AppError>> {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return err(clientError('steer', 'INVALID_ARGUMENT', 'Session ID is required'))
    }
    const unavailable = this.sessionOperationError('steer', sessionId)
    if (unavailable) return err(unavailable)
    if (this.connection.capabilitiesFor(sessionId).steering !== 'inject') {
      return err(clientError('steer', 'ACP_UNSUPPORTED', 'Runtime does not support mid-turn steering'))
    }
    const prepared = this.preparePrompt('steer', sessionId, promptText, options)
    if (!prepared.ok) return prepared
    return this.connection.request('steer', ACP_METHODS.sessionSteer, { sessionId, prompt: prepared.value })
  }

  async forkSession(
    sessionId: string,
    options?: AcpForkSessionOptions,
  ): Promise<Result<AcpSessionOpened, AppError>> {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return err(clientError('fork_session', 'INVALID_ARGUMENT', 'Session ID is required'))
    }
    const unavailable = this.sessionOperationError('fork_session', sessionId)
    if (unavailable) return err(unavailable)
    if (this.connection.capabilitiesFor(sessionId).fork === false) {
      return err(clientError('fork_session', 'ACP_UNSUPPORTED', 'Runtime does not support session forking'))
    }
    const bounds = [options?.upToMessageId, options?.lastTurnId, options?.beforeTurnId].filter(v => v !== undefined)
    if (bounds.length && (bounds.length > 1 || typeof bounds[0] !== 'string' || !bounds[0].trim()
      || this.connection.capabilitiesFor(sessionId).fork !== 'checkpoint'
      || (this.config.plugin.dialect?.checkpointKind === 'message' && !options?.upToMessageId))) {
      return err(clientError('fork_session', 'INVALID_ARGUMENT', 'Invalid fork boundary for this runtime'))
    }
    const generation = this.connection.generation
    const res = await this.connection.request<Record<string, unknown>>('fork_session', ACP_METHODS.sessionFork, {
      sessionId,
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      ...(options?.upToMessageId ? { upToMessageId: options.upToMessageId } : {}),
      ...(options?.lastTurnId ? { lastTurnId: options.lastTurnId } : {}),
      ...(options?.beforeTurnId ? { beforeTurnId: options.beforeTurnId } : {}),
    })
    if (!res.ok) return res
    const forkedId = typeof res.value?.sessionId === 'string' ? res.value.sessionId : ''
    if (generation !== this.connection.generation || !this.sessionLedger.has(sessionId)) {
      return err(clientError('fork_session', 'CANCELLED', 'Source session changed during fork'))
    }
    if (!forkedId.trim() || forkedId === sessionId || this.sessionLedger.has(forkedId)) {
      return err(clientError('fork_session', 'ACP_PROTOCOL_ERROR', 'Agent did not return a forked sessionId'))
    }
    const prevLedger = this.sessionLedger.get(sessionId)
    const resourceSession: ResourceSession = prevLedger
      ? { ...prevLedger, restoreMethod: 'new', generation: this.connection.generation }
      : { restoreMethod: 'new', generation: this.connection.generation, skillsExposed: 'none', nativeRules: false }
    this.sessionLedger.set(forkedId, resourceSession)
    const nativeOptions = this.nativeSessionOptions.get(sessionId)
    if (nativeOptions) this.nativeSessionOptions.set(forkedId, nativeOptions)
    const prevTrusted = this.permissionBySession.get(sessionId)
    this.permissionBySession.set(forkedId, {
      approvals: new SessionApprovals(),
      rules: prevTrusted ? [...prevTrusted.rules] : [],
      registeredServers: prevTrusted ? new Set(prevTrusted.registeredServers) : new Set(),
      mcpHealth: prevTrusted?.mcpHealth,
    })
    this.endedSessions.delete(forkedId)
    const resourceReport = this.resources.reportSession(resourceSession)
    return ok({
      sessionId: forkedId,
      restoreMethod: 'new',
      ...(res.value.modes && typeof res.value.modes === 'object'
        ? { modes: res.value.modes as AcpSessionOpened['modes'] } : {}),
      configOptions: res.value.configOptions,
      resourceReport,
      openReport: {
        sessionId: forkedId,
        requestedSessionId: null,
        restoreMethod: 'new',
        sessionRestored: false,
        restoreAttempts: [],
        mcpStatus: 'none',
      },
    })
  }

  async rewindSession(
    sessionId: string,
    options?: AcpRewindSessionOptions,
  ): Promise<Result<unknown, AppError>> {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return err(clientError('rewind_session', 'INVALID_ARGUMENT', 'Session ID is required'))
    }
    const unavailable = this.sessionOperationError('rewind_session', sessionId)
    if (unavailable) return err(unavailable)
    if (this.inflightTrackers.has(sessionId)) {
      return err(clientError('rewind_session', 'INVALID_STATE', 'Wait for the active prompt before rewinding'))
    }
    if (!this.connection.capabilitiesFor(sessionId).rewind) {
      return err(clientError('rewind_session', 'ACP_UNSUPPORTED', 'Runtime does not support session rewind'))
    }
    const kind = this.config.plugin.dialect?.checkpointKind
    const bounds = [options?.userMessageId, options?.checkpointId, options?.beforeTurnId].filter(v => v !== undefined)
    if (bounds.length > 1 || bounds.some(v => typeof v !== 'string' || !v.trim())
      || (options?.dryRun !== undefined && typeof options.dryRun !== 'boolean')
      || (options?.numTurns !== undefined && (bounds.length || !Number.isSafeInteger(options.numTurns) || options.numTurns < 1))
      || (kind === 'turn' && options?.userMessageId !== undefined)
      || (kind === 'message' && !(options?.userMessageId || options?.checkpointId))) {
      return err(clientError('rewind_session', 'INVALID_ARGUMENT', 'Invalid rewind boundary for this runtime'))
    }
    const generation = this.connection.generation
    this.mutatingSessions.add(sessionId)
    try {
      const result = await this.connection.request('rewind_session', ACP_METHODS.sessionRewind, {
        sessionId,
        ...(options?.numTurns !== undefined ? { numTurns: options.numTurns } : {}),
        ...(options?.userMessageId ? { userMessageId: options.userMessageId } : {}),
        ...(options?.checkpointId ? { checkpointId: options.checkpointId } : {}),
        ...(options?.beforeTurnId ? { beforeTurnId: options.beforeTurnId } : {}),
        ...(options?.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
      })
      if (generation !== this.connection.generation) {
        return err(clientError('rewind_session', 'CANCELLED', 'Connection changed during rewind'))
      }
      return result
    } finally {
      if (generation === this.connection.generation) this.mutatingSessions.delete(sessionId)
    }
  }

  async compactSession(
    sessionId: string,
    options?: AcpCompactSessionOptions,
  ): Promise<Result<unknown, AppError>> {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return err(clientError('compact_session', 'INVALID_ARGUMENT', 'Session ID is required'))
    }
    const unavailable = this.sessionOperationError('compact_session', sessionId)
    if (unavailable) return err(unavailable)
    if (!this.connection.capabilitiesFor(sessionId).compaction) {
      return err(clientError('compact_session', 'ACP_UNSUPPORTED', 'Runtime does not support session compaction'))
    }
    if (options?.instructions !== undefined && typeof options.instructions !== 'string') {
      return err(clientError('compact_session', 'INVALID_ARGUMENT', 'Expected text instructions'))
    }
    if (options?.instructions?.trim() && !this.connection.capabilitiesFor(sessionId).compactionInstructions) {
      return err(clientError('compact_session', 'ACP_UNSUPPORTED', 'Runtime does not accept compaction instructions'))
    }
    if (this.inflightTrackers.has(sessionId)) {
      return err(clientError('compact_session', 'INVALID_STATE', 'Wait for the active prompt before compacting'))
    }
    const compactCommand = this.config.plugin.dialect?.compactCommand
    if (compactCommand && !this.config.plugin.transport) {
      const text = options?.instructions?.trim()
        ? `${compactCommand} ${options.instructions.trim()}`
        : compactCommand
      return this.promptSession(sessionId, text)
    }
    return this.connection.request('compact_session', ACP_METHODS.sessionCompact, {
      sessionId,
      ...(options?.instructions ? { instructions: options.instructions } : {}),
    })
  }

  /**
   * Update client-side trusted MCP auto-approval rules for an active session
   * without restarting the agent process.
   */
  setSessionPermissionMode(sessionId: string, mode: AcpPermissionMode): Result<void, AppError> {
    if (!isAcpPermissionMode(mode)) return err(clientError('configure', 'INVALID_ARGUMENT', 'Invalid permissionMode'))
    const unavailable = this.sessionOperationError('configure', sessionId)
    if (unavailable) return err(unavailable)
    const entry = this.permissionBySession.get(sessionId)
    if (!entry) return err(clientError('configure', 'INVALID_STATE', 'Unknown active session'))
    entry.approvals = new SessionApprovals(mode)
    return ok(undefined)
  }

  setSessionTrustedMcpTools(
    sessionId: string,
    rules: AcpTrustedMcpRule[],
  ): Result<void, AppError> {
    if (typeof sessionId !== 'string' || !sessionId.trim() || !Array.isArray(rules)) {
      return err(clientError('configure', 'INVALID_ARGUMENT', 'Session ID and trustedMcpTools array are required'))
    }
    const unavailable = this.sessionOperationError('configure', sessionId)
    if (unavailable) return err(unavailable)
    const entry = this.permissionBySession.get(sessionId)
    if (!entry) {
      return err(clientError('configure', 'INVALID_STATE', `Unknown active session: ${sessionId}`))
    }
    entry.rules = [...rules]
    return ok(undefined)
  }

  beginTeardown(): void {
    this.mcpRecovery.reset()
    this.suppressedSessions.clear()
    this.replayingSessions.clear()
    this.globalSuppressionCount = 0
    this.cancelling.clear()
    this.inflightTrackers.clear()
    this.permissions.cancel('connection_closed')
    this.elicitations.cancel('connection_closed')
  }

  getSessionsToClose(): string[] {
    return [...this.sessionLedger.keys()].filter(id => !this.mutatingSessions.has(id))
  }

  clear(): void {
    this.sessionLedger.clear()
    this.nativeSessionOptions.clear()
    this.permissionBySession.clear()
    this.resources.clearSessionGuides()
    this.commandsCache.clear()
    this.suppressedSessions.clear()
    this.replayingSessions.clear()
    this.globalSuppressionCount = 0
    this.mutatingSessions.clear()
    this.endedSessions.clear()
    this.restoringSessions.clear()
    this.events.clear()
  }
}
