import type {
  AcpAgentQuota,
  AcpAuthMethod,
  AcpAuthPreflight,
  AcpErrorNextAction,
  AcpErrorStage,
  AcpElicitationResponse,
  AcpPermissionOutcome,
  AcpProxySettings,
  AcpRuntimeInfo,
  AppErrorCode,
  AppResourceCapability,
  AppResourcePrep,
  NativeEligibility,
  SessionConfigLayoutSpec,
} from '../domain/contracts'
import type { AcpModelVariantFamilies } from '../domain/session/config-options'
import type { AcpNormalizedPermissionRequest } from '../domain/session/permission'
import type { AcpAgentCapabilities } from '../domain/session/session-capabilities'
import type { AcpSessionEvent } from '../domain/session/session-events'
import type { AgentTransportPort } from './transport'

export interface RuntimeEnvOverrides {
  env: Record<string, string | undefined>
  envRemove: string[]
}

export interface RuntimeResourcePrepInput {
  directory: string
  workspaceRoot: string
  command?: string
  /** Effective child process environment; avoid reading global process.env. */
  env?: Record<string, string | undefined>
}

export interface RuntimeAuthCapability {
  probeAuth?: () => AcpAuthPreflight
  orderAuthMethods?: (methods: AcpAuthMethod[]) => AcpAuthMethod[]
  canSkipInteractiveAuth?: (methodId: string, force?: boolean) => boolean
  /**
   * Keychain-backed credential fallback: when file preflight misses, attempt a
   * direct session open before entering interactive needs_auth.
   */
  tryDirectSessionFirst?: boolean
}

export interface RuntimeSpawnCapability {
  /** Pre-spawn CLI resolver: return null when CLI is missing to fail fast. */
  resolveCommand?: () => { command: string; args: string[] } | null
  /** Pre-spawn blocker message (e.g. missing required API key). */
  resolveBlocker?: () => string | null | undefined
  getSpawnEnv?: (proxySettings?: Partial<AcpProxySettings>) => RuntimeEnvOverrides
  beforeSpawn?: () => Promise<void>
  onColdStart?: () => Promise<void>
}

export interface RuntimeResourceCapability {
  capability: AppResourceCapability
  /** Verified exact bridge versions eligible for native resource delivery. */
  supportedBridgeVersions?: readonly string[]
  prepareOverlay?: (input: RuntimeResourcePrepInput) => Promise<AppResourcePrep>
  sessionMeta?: (directory: string) => Record<string, unknown> | undefined
  /** Allow `sessionMeta` even when `configurationScope: 'session'` created an isolated config home. */
  allowSessionMetaWithIsolatedConfig?: boolean
  /** Declarative layout for `configurationScope: 'session'` isolated config homes. */
  sessionConfigLayout?: SessionConfigLayoutSpec
}

export interface RuntimeQuotaProbeOptions {
  sessionId?: string
  runtimeId?: string
  /** Bypass any plugin-local caching when true (host cache TTL is managed by caller). */
  force?: boolean
  /** Explicit environment variables (GUI hosts, tests, custom endpoints). */
  env?: NodeJS.ProcessEnv
  /** Optional explicit home directory override (primarily for tests). */
  home?: string
  /** Optional explicit platform override (primarily for tests). */
  platform?: NodeJS.Platform
  /** Optional proxy settings honored when issuing outbound HTTP usage requests. */
  proxySettings?: Partial<AcpProxySettings>
  /** Optional abort signal for CLI or HTTP quota probes. */
  signal?: AbortSignal
  /** Optional raw agent RPC requester when the client is currently connected. */
  requestAgent?: <T = unknown>(method: string, params?: unknown) => Promise<T>
}

export interface RuntimeQuotaCapability {
  probeQuota: (options?: RuntimeQuotaProbeOptions) => Promise<AcpAgentQuota | null>
}

export interface RuntimeCustomProviderResult {
  provider: unknown | null
  customEnv: Record<string, string | undefined>
  isCustom: boolean
}

export type RuntimeErrorKind =
  | 'auth_required'
  | 'transient'
  | 'unsupported_meta'
  | 'rate_limited'
  | 'protocol'

export interface RuntimeErrorContext {
  stage: AcpErrorStage
  method?: string
}

export interface RuntimeErrorClassification {
  kind: RuntimeErrorKind
  code?: AppErrorCode
  retryable?: boolean
  nextAction?: AcpErrorNextAction
}

export type RuntimeErrorClassifier = (
  error: unknown,
  context: RuntimeErrorContext,
) => RuntimeErrorClassification | undefined

export interface RuntimeErrorCapability {
  classifyError?: RuntimeErrorClassifier
}

export interface RuntimeDialectRequestContext {
  sessionId?: string
  method: 'session/request_permission'
  params: Record<string, unknown>
}

export interface RuntimeDialectNotificationContext {
  sessionId: string
  raw: Record<string, unknown>
  isReplay?: boolean
  now: number
}

export interface RuntimeDialectSessionUpdateResult {
  events?: AcpSessionEvent[]
  /** When true, skip emitting the default normalized event for this raw update. */
  suppressDefault?: boolean
}

export interface RuntimeDialectExtensionRequestContext {
  params: Record<string, unknown>
  askQuestion: (params: Record<string, unknown>) => Promise<AcpPermissionOutcome>
  elicit: (params: Record<string, unknown>) => Promise<AcpElicitationResponse>
  emitUpdate: (update: Record<string, unknown>) => boolean
}

/**
 * Runtime-specific ACP dialect hooks for normalizing provider quirks into
 * standard domain semantics without leaking vendor conditionals into core.
 */
export interface RuntimeDialectCapability {
  /** Describes checkpoint semantics, never grants an unavailable capability. */
  checkpointKind?: 'turn' | 'message'
  /** Extra client handshake metadata needed to opt into provider extensions. */
  clientMetadata?: Readonly<Record<string, unknown>>
  /** Provider-specific inbound methods, dispatched after built-in ACP handlers. */
  extensionRequests?: Readonly<Record<string, (
    context: RuntimeDialectExtensionRequestContext,
  ) => unknown | Promise<unknown>>>
  extensionNotifications?: Readonly<Record<string, (
    params: Record<string, unknown>,
  ) => Record<string, unknown> | undefined>>
  extensionElicitationCompleteMethods?: readonly string[]
  /** Classify provider-specific permission requests (e.g. question prompts or risk warnings). */
  transformPermissionRequest?: (
    context: RuntimeDialectRequestContext,
  ) => AcpNormalizedPermissionRequest | undefined
  /** Encode replies to permission-shaped provider questions. Return undefined for standard ACP replies. */
  encodePermissionReply?: (
    params: Record<string, unknown>,
    outcome: AcpPermissionOutcome,
  ) => ({ outcome: AcpPermissionOutcome } & Record<string, unknown>) | undefined
  /** Extract provider-specific events from a raw `session/update` payload. */
  transformSessionUpdate?: (
    context: RuntimeDialectNotificationContext,
  ) => RuntimeDialectSessionUpdateResult | undefined
  /** Normalize provider-specific field aliases on `tool_call` / `tool_call_update` payloads. */
  normalizeToolCallUpdate?: (
    update: Record<string, unknown>,
  ) => Record<string, unknown> | undefined
  /** Collapse/resolve flat per-effort model variants (e.g. `<family>:<level>`) for UI pickers. */
  modelVariantFamilies?: AcpModelVariantFamilies
  /** Slash command used to trigger compaction on standard ACP runtimes (e.g. `'/compact'`, `'/compress'`). */
  compactCommand?: string
}

/**
 * Self-contained ACP runtime plugin (Driven Adapter port).
 *
 * Adding a new ACP agent requires creating a single plugin object implementing
 * this interface and registering it in a RuntimeRegistry (or passing it directly
 * to `new AcpClient({ runtime: myPlugin })`).
 */
export interface AcpRuntimePlugin {
  readonly id: string
  readonly manifest: AcpRuntimeInfo
  readonly aliases?: readonly string[]
  /** Static upper-bound capability declarations; handshake may only narrow them. */
  readonly capabilities?: Partial<AcpAgentCapabilities>
  readonly auth?: RuntimeAuthCapability
  readonly spawn?: RuntimeSpawnCapability
  readonly resources?: RuntimeResourceCapability
  readonly quota?: RuntimeQuotaCapability
  readonly errors?: RuntimeErrorCapability
  readonly dialect?: RuntimeDialectCapability
  /** Optional custom transport adapter for native non-ACP protocols (e.g. codex app-server, claude sdk). */
  readonly transport?: AgentTransportPort
  readonly getCustomProvider?: () => Promise<RuntimeCustomProviderResult>
}

export function isAcpRuntimePlugin(value: unknown): value is AcpRuntimePlugin {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.id === 'string' &&
    Boolean(candidate.manifest) &&
    typeof candidate.manifest === 'object' &&
    typeof (candidate.manifest as Record<string, unknown>).command === 'string'
  )
}

export interface ReadonlyRuntimeRegistryPort {
  get(runtimeId: string): AcpRuntimePlugin | undefined
  resolve(runtimeId: string): AcpRuntimePlugin
  list(): AcpRuntimePlugin[]
  listManifests(): AcpRuntimeInfo[]
  findManifest(runtimeId: string): AcpRuntimeInfo | undefined
  getDefaultManifest(): AcpRuntimeInfo
  resolveResourceEligibility(runtimeId: string): NativeEligibility
  isSupportedBridgeVersion(runtimeId: string, version?: string): NativeEligibility
  clone(): RuntimeRegistryPort
}

export interface RuntimeRegistryPort extends ReadonlyRuntimeRegistryPort {
  register(plugin: AcpRuntimePlugin): RuntimeRegistryPort
}
