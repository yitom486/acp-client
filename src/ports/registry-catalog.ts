import type { AcpRegistryAgent } from '../domain/registry/acp-registry'

export interface AcpRegistryLookupOptions {
  /** Force a fresh network lookup even if the cached catalog has not expired. */
  forceRefresh?: boolean
  signal?: AbortSignal
}

/**
 * Driven port for discovering official ACP Registry agents (with caching and
 * graceful fallback to the last known snapshot when offline).
 */
export interface AcpRegistryCatalogPort {
  listAgents(options?: AcpRegistryLookupOptions): Promise<AcpRegistryAgent[]>
  getAgent(id: string, options?: AcpRegistryLookupOptions): Promise<AcpRegistryAgent | null>
  /** Return the last cached agent listing synchronously without network IO. */
  getCachedAgent(id: string): AcpRegistryAgent | null | undefined
}

export interface InstalledManagedRuntime {
  registryId: string
  version: string
  targetKey: string
  executablePath: string
  args: string[]
  env?: Record<string, string>
  installDir: string
  installedAt: number
}

export interface RuntimeInstallOptions {
  /** Force re-download even if the exact version is already installed. */
  force?: boolean
  /** Require SHA-256 verification before activating an extracted binary (default true). */
  requireSha256?: boolean
  signal?: AbortSignal
  onProgress?: (event: { stage: 'downloading' | 'verifying' | 'extracting' | 'ready'; bytes?: number }) => void
}

/**
 * Driven port for managing locally cached official ACP binary installations.
 * Host/user PATH installations always take precedence over managed copies.
 */
export interface RuntimeInstallerPort {
  getInstalled(registryId: string): InstalledManagedRuntime | null
  listInstalled(): InstalledManagedRuntime[]
  install(agent: AcpRegistryAgent, options?: RuntimeInstallOptions): Promise<InstalledManagedRuntime>
  remove(registryId: string): Promise<void>
}

export type RuntimeProbeStatus = 'ready' | 'signed_out' | 'incompatible' | 'unanswered'

export interface RuntimeCompatibilityProbeResult {
  status: RuntimeProbeStatus
  binaryPath: string
  /** Binary identity fingerprint (`${size}:${mtimeMs}`); invalidates cache on upgrade/reinstall. */
  fingerprint: string
  agentName?: string
  agentVersion?: string
  protocolVersion?: number
  capabilities?: Record<string, unknown>
  checkedAt: number
  reason?: string
}

export interface RuntimeCompatibilityProbeInput {
  binaryPath: string
  args: readonly string[]
  env?: Record<string, string | undefined>
  /** Optional cache namespace key (e.g. account home path when checking session readiness). */
  scopeKey?: string
  /** When true, also invoke `session/list` in a disposable folder to detect signed-out state. */
  checkSessions?: boolean
  timeoutMs?: number
  /** Custom compatibility assertion on `initialize` response; return a reason string to mark incompatible. */
  validateInitialize?: (init: {
    protocolVersion?: number
    agentInfo?: { name?: string; version?: string }
    agentCapabilities?: Record<string, unknown>
  }) => string | null | undefined
}

/**
 * Driven port for probing an ACP binary's live compatibility with fingerprint-based caching.
 */
export interface RuntimeCompatibilityProbePort {
  probe(input: RuntimeCompatibilityProbeInput): Promise<RuntimeCompatibilityProbeResult>
  forget(binaryPath?: string): void
}
