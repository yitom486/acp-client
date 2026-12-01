import type {
  AcpConnectionStatus, AcpElicitationCompleteNotification, AcpHostCapabilities, AcpPromptContentBlock,
  AcpProxySettings, AcpRuntimeInfo, AcpSessionOpenReport, AcpSessionRestoreMethod,
  AcpSessionRestorePolicy, AppResourceReport,
} from '../domain/contracts'
import type { AcpCodeMode } from '../domain/session/code-mode'
import type { AcpSessionEventListener } from '../domain/session/session-events'
import type { AcpMcpHealthMonitor } from '../domain/transport/connection-health'
import type {
  AcpRuntimePlugin, AgentTransportPort, HostPathsPort, ProcessLauncherPort,
  ProxySettingsStorePort, ReadonlyRuntimeRegistryPort, ResourceProvisionerPort,
} from '../ports'
import type { ElicitationCallback } from './elicitation-coordinator'
import type { PermissionCallback } from './permission-coordinator'

export interface AcpClientCallbacks {
  onPermissionRequest?: PermissionCallback
  onElicitationRequest?: ElicitationCallback
  onElicitationComplete?: (params: AcpElicitationCompleteNotification) => void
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
}

export interface AcpCreateSessionOptions {
  resumeSessionId?: string | null
  restorePolicy?: AcpSessionRestorePolicy
  mcpServers?: unknown[]
  mcpHealth?: AcpMcpHealthMonitor
  codeMode?: AcpCodeMode
  /** When true, drop historical session/update notifications replayed during session/load for this session. Default false (replayed events are emitted with isReplay: true). */
  suppressReplayUpdates?: boolean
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
