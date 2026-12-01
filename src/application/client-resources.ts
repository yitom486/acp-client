import type { AcpSessionRestoreMethod, AppResourcePrep, AppResourceReport } from '../domain/contracts'
import { mergeSessionMeta } from '../domain/session/code-mode'
import { buildCompatGuideText } from '../domain/session/compat-guide'
import type { AgentInitializeResponse, ManagedAgentProcess, ProvisionedSessionConfigHome, ResourceProvisionerPort } from '../ports'
import type { ClientConfiguration } from './client-configuration'
import type { AcpCreateSessionOptions } from './client-types'

export interface ResourceSession {
  restoreMethod: AcpSessionRestoreMethod
  generation: number
  skillsExposed: 'mcp-exposed' | 'none'
  nativeRules: boolean
}

export class ClientResources {
  private sessionConfig: ProvisionedSessionConfigHome | null = null
  private report: AppResourceReport | null = null
  private readonly compatSentDigests = new Map<string, Set<string | null>>()

  constructor(private readonly config: ClientConfiguration, private readonly port: ResourceProvisionerPort) {}

  get enabled(): boolean {
    return this.config.resourcesDir !== null
  }

  get resourceReport(): AppResourceReport | null {
    const report = this.report
    return report ? { ...report, skillsFound: [...report.skillsFound] } : null
  }

  async prepare(command: string, env: Record<string, string | undefined>, isCurrent: () => boolean) {
    let resourceEnv: Record<string, string | undefined> = {}
    let profileTag: string | null = null
    if (this.config.resourcesDir && this.config.configurationScope === 'session') {
      const layout = this.config.plugin.resources?.sessionConfigLayout
      if (!layout) {
        throw new Error(`Session configuration home is not verified for runtime: ${this.config.runtimeInfo.id}`)
      }
      const profile = await this.port.createSessionConfigHome({
        runtimeId: this.config.runtimeInfo.id,
        resourcesDir: this.config.resourcesDir,
        layout,
      })
      if (!isCurrent()) {
        await profile.dispose()
        return null
      }
      this.sessionConfig = profile
      resourceEnv = profile.env
      const load = this.port.readResourcesDir(this.config.resourcesDir)
      this.report = {
        rulesApplied: false,
        rulesPrepared: false,
        skillsApplied: false,
        rulesChars: load.rules?.chars ?? 0,
        profileDigest: this.port.digestResources(load),
        skillsFound: load.skills.map((s) => s.name),
        configurationScope: 'session',
        configurationDirectory: profile.directory,
        configurationRulesFile: profile.rulesFile,
        reason: profile.nativeRules
          ? 'isolated-config-not-runtime-verified'
          : 'isolated-config-rule-discovery-not-verified',
      }
    } else if (this.config.resourcesDir && this.config.plugin.resources?.prepareOverlay) {
      try {
        const prep: AppResourcePrep = await this.config.plugin.resources.prepareOverlay({
          directory: this.config.resourcesDir,
          workspaceRoot: this.config.workspaceRoot,
          command,
          env,
        })
        if (prep.env) resourceEnv = prep.env
        prep.report.rulesPrepared = prep.report.rulesPrepared ?? prep.report.rulesApplied
        prep.report.rulesApplied = false
        prep.report.skillsApplied = false
        const digest = prep.report.profileDigest
        profileTag = digest ? `${this.config.runtimeInfo.id}:resources@${digest.slice(0, 16)}` : null
        this.report = prep.report
      } catch (error) {
        this.report = {
          rulesApplied: false,
          rulesChars: 0,
          profileDigest: null,
          skillsFound: [],
          reason: 'prepare-failed',
        }
        this.config.callbacks.onLog?.('warn', 'Application resource preparation failed; falling back to compatibility mode', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    } else if (this.config.resourcesDir) {
      const load = this.port.readResourcesDir(this.config.resourcesDir)
      this.report = {
        rulesApplied: false,
        rulesPrepared: false,
        skillsApplied: false,
        rulesChars: load.rules?.chars ?? 0,
        profileDigest: this.port.digestResources(load),
        skillsFound: load.skills.map((s) => s.name),
        reason: 'runtime-not-supported',
      }
    }
    return { env: resourceEnv, profileTag }
  }

  observeAgent(initResp: AgentInitializeResponse, processHandle: ManagedAgentProcess, reuseDegraded: boolean): void {
    const report = this.report
    if (report) {
      const bridgeVersion =
        typeof initResp.agentInfo?.version === 'string' ? initResp.agentInfo.version : undefined
      const normalizedVersion = bridgeVersion?.trim().replace(/^v/, '') ?? ''
      const allowedVersions = this.config.plugin.resources?.supportedBridgeVersions ?? []
      const supported = Boolean(normalizedVersion) && allowedVersions.includes(normalizedVersion)
      report.bridgeVersion = bridgeVersion
      report.bridgeSupported = supported
      processHandle.bridgeVersion = bridgeVersion
      if (supported && report.reason === 'native-session-version-not-verified') {
        delete report.reason
      }
      if (!supported) report.reason ??= 'unsupported-bridge-version'
      if (reuseDegraded) report.reason ??= 'busy-deferred-stale-rules'
    }
  }

  planSession(options: AcpCreateSessionOptions | undefined, capabilities: Record<string, unknown> | undefined) {
    let skillsExposed: 'mcp-exposed' | 'none' = 'none'
    let mcpServers = options?.mcpServers ?? []
    if (this.config.resourcesDir && this.config.attachSkillsMcp) {
      const descriptor = this.port.buildSkillsMcpServer(this.config.resourcesDir)
      if (!descriptor) {
        this.config.callbacks.onLog?.('warn', 'Failed to build app skills MCP descriptor; proceeding without skills MCP')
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
          this.config.callbacks.onLog?.('warn', 'Caller already provided an MCP server with the same name; keeping caller definition', {
            name: descriptor.name,
          })
        } else {
          mcpServers = [...mcpServers, descriptor]
          skillsExposed = 'mcp-exposed'
        }
      }
    }

    const sessionMeta = mergeSessionMeta(
      (!this.sessionConfig || this.config.plugin.resources?.allowSessionMetaWithIsolatedConfig === true) &&
        this.config.resourcesDir &&
        this.report?.bridgeSupported
        ? this.config.plugin.resources?.sessionMeta?.(this.config.resourcesDir)
        : undefined,
      options?.codeMode,
      capabilities,
    )
    return { skillsExposed, mcpServers, sessionMeta }
  }

  reportSession(entry: ResourceSession): AppResourceReport | null {
    const report = this.report
    return report
      ? {
          ...report,
          skillsFound: [...report.skillsFound],
          skillsExposed: entry.skillsExposed,
          rulesApplied:
            entry.nativeRules ||
            (!this.config.plugin.resources?.sessionMeta &&
              entry.restoreMethod === 'new' &&
              report.bridgeSupported === true &&
              report.rulesPrepared === true),
          ...(entry.restoreMethod !== 'new' && !entry.nativeRules
            ? { reason: 'session-restored-not-verified' }
            : {}),
        }
      : null
  }

  buildCompatPrepend(sessionId: string, generation: number, entry?: ResourceSession): string | null {
    if (!this.config.resourcesDir) return null
    if (this.sessionConfig?.nativeRules) return null
    if (!entry) return null
    const connReport = this.report
    const nativelyDelivered =
      entry.nativeRules ||
      (!this.config.plugin.resources?.sessionMeta &&
        entry.restoreMethod === 'new' &&
        entry.generation === generation &&
        connReport?.rulesPrepared === true &&
        connReport?.bridgeSupported === true)
    if (nativelyDelivered) return null

    const load = this.port.readResourcesDir(this.config.resourcesDir)
    const rulesText = this.port.readRulesText(this.config.resourcesDir)
    const digest = this.port.digestResources(load)
    const sentDigests = this.compatSentDigests.get(sessionId) ?? new Set<string | null>()
    if (sentDigests.has(digest)) return null

    const text = buildCompatGuideText({
      rulesText,
      skills: load.skills.map((s) => ({ name: s.name, description: s.description })),
      skillsViaMcp: entry.skillsExposed === 'mcp-exposed',
      digest,
      sessionId,
      generation,
    })
    if (!text) return null
    sentDigests.add(digest)
    this.compatSentDigests.set(sessionId, sentDigests)
    return text
  }

  isAbsolutePath(path: string): boolean {
    return this.port.isAbsolutePath(path)
  }

  forgetSession(sessionId: string): void {
    this.compatSentDigests.delete(sessionId)
  }

  clearSessionGuides(): void {
    this.compatSentDigests.clear()
  }

  clearReport(): void {
    this.report = null
  }

  async dispose(): Promise<void> {
    const config = this.sessionConfig
    this.sessionConfig = null
    if (config) {
      try {
        await config.dispose()
      } catch {
        this.config.log('warn', 'Session configuration cleanup failed; directory retained', {
          directory: config.directory,
        })
      }
    }
  }
}
