import type {
  AcpConnectionStatus, AcpElicitationCompleteNotification, AcpHostCapabilities, AcpPromptContentBlock,
  AcpProxySettings, AcpRuntimeInfo, AcpSessionModes, AcpSessionOpenReport, AcpSessionRestoreMethod,
  AcpSessionRestorePolicy, AppResourceReport,
} from '../domain/contracts'
import type { AcpCodeMode } from '../domain/session/code-mode'
import type { AcpPermissionMode, AcpTrustedMcpRule } from '../domain/session/permission'
import type { AcpSessionEventListener } from '../domain/session/session-events'
import type { AcpMcpHealthMonitor } from '../domain/transport/connection-health'
import type {
  AcpNativeNotification, AcpNativeRequest, AcpRuntimePlugin, AgentTransportPort, HostPathsPort, ProcessLauncherPort,
  ProxySettingsStorePort, ReadonlyRuntimeRegistryPort, ResourceProvisionerPort,
  TerminalCreateApprovalDecision, TerminalCreateApprovalRequest,
} from '../ports'
import type { AcpMcpProcessRestartInput } from './mcp-session-recovery'
import type { ElicitationCallback } from './elicitation-coordinator'
import type { PermissionCallback } from './permission-coordinator'

export interface AcpClientCallbacks {
  onPermissionRequest?: PermissionCallback
  onBeforeTerminalCreate?: (
    payload: TerminalCreateApprovalRequest,
  ) => Promise<TerminalCreateApprovalDecision | void>
  onMcpColdRestart?: (input: AcpMcpProcessRestartInput) => Promise<void>
  onElicitationRequest?: ElicitationCallback
  onElicitationComplete?: (params: AcpElicitationCompleteNotification) => void
  onNativeNotification?: (notification: AcpNativeNotification) => void
  onNativeRequest?: (request: AcpNativeRequest) => Promise<unknown>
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
  /** Full ACP v1 ContentBlock entries (`text`, `image`, `audio`, `resource_link`, `resource`). */
  blocks?: AcpPromptContentBlock[]
  /** Caller-provided transcript for all audio blocks, only used if direct audio is unavailable. */
  audioFallbackText?: string
}

export interface AcpSteerOptions {
  images?: Array<{ mimeType: string; data: string }>
  blocks?: AcpPromptContentBlock[]
  /** Caller-provided transcript for all audio blocks, only used if direct audio is unavailable. */
  audioFallbackText?: string
}

export interface AcpForkSessionOptions {
  cwd?: string
  /** Optional message/checkpoint id to fork from (supported by checkpoint-fork providers). */
  upToMessageId?: string
  /** Codex turn ID to include at the end of the fork. */
  lastTurnId?: string
  /** Codex turn ID to exclude, along with every later turn. */
  beforeTurnId?: string
}

export interface AcpRewindSessionOptions {
  /** Number of turns to roll back. Default 1. */
  numTurns?: number
  /** Codex turn ID to exclude, along with every later turn. */
  beforeTurnId?: string
  /** Target user message / checkpoint id (e.g. Claude `rewind_files`). */
  userMessageId?: string
  checkpointId?: string
  dryRun?: boolean
}

export interface AcpCompactSessionOptions {
  /** Optional focus instructions when provider supports `compactionInstructions`. */
  instructions?: string
}

export interface AcpCreateSessionOptions {
  /** Host approval policy for this session. Defaults to manual, independent of agent mode. */
  permissionMode?: AcpPermissionMode
  /** Provider-specific startup options for a native transport, including Codex dynamic tools. */
  nativeOptions?: Record<string, unknown>
  resumeSessionId?: string | null
  restorePolicy?: AcpSessionRestorePolicy
  mcpServers?: unknown[]
  mcpHealth?: AcpMcpHealthMonitor
  /**
   * Client-side auto-approval allowlist for MCP tools registered on this session.
   * Only matches structured `toolCall.name` for servers present in `mcpServers`
   * and only responds with a single-use `allow_once` option.
   */
  trustedMcpTools?: AcpTrustedMcpRule[]
  codeMode?: AcpCodeMode
  /** When true, drop historical session/update notifications replayed during session/load for this session. Default false (replayed events are emitted with isReplay: true). */
  suppressReplayUpdates?: boolean
}

export interface AcpSessionOpened {
  sessionId: string
  restoreMethod: AcpSessionRestoreMethod
  modes?: AcpSessionModes
  configOptions?: unknown
  resourceReport?: AppResourceReport | null
  openReport: AcpSessionOpenReport
}

export interface AcpClientGetQuotaOptions {
  sessionId?: string
  force?: boolean
  env?: NodeJS.ProcessEnv
  proxySettings?: Partial<AcpProxySettings>
  signal?: AbortSignal
}

export interface AcpDisconnectOptions {
  /** Keep a live agent process in the registry across disconnect for warm reuse. */
  keepProcessWarm?: boolean
}

export interface AcpClientEngineOptions {
  /** Runtime id string, bare AcpRuntimeInfo, or a full self-contained AcpRuntimePlugin. */
  runtime?: string | AcpRuntimeInfo | AcpRuntimePlugin
  workspaceRoot: string
  /** Stable host process isolation scope (e.g. window id) used for warm process reuse. */
  processScopeKey?: string
  /** Execution environment tag (e.g. 'native' or 'wsl:<distro>') matched during warm reuse. */
  executionContext?: string
  /** Reuse a matching live process from the launcher pool even without resource profile tags. */
  reuseWarmProcess?: boolean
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
