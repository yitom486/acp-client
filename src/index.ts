/**
 * @yitom/acp-client — Core Public API
 *
 * Stable host-facing entrypoint:
 * - `AcpClient` & `AcpSessionHandle` SDK facade
 * - Domain contracts, session capability/event/command/quota/permission/elicitation/prompt-block helpers
 * - `McpConnectionHealth`, `AcpMcpSessionRecovery`, `AcpSessionRestoreError`, `SdkRequestTimeoutError`
 * - Read-only built-in runtime discovery (`BUILTIN_ACP_RUNTIMES`, `DEFAULT_RUNTIME_REGISTRY`, `listAcpRuntimes`, `getAcpRuntime`)
 *
 * Plugin authors and custom engine/port integrators should import from `@yitom/acp-client/plugin`.
 * Low-level Node adapters & individual runtime internals live in `@yitom/acp-client/internal` (unstable).
 */

// ── Version ──
export { ACP_CLIENT_VERSION } from './version'

// ── Driving Adapters (Core SDK Facade) ──
export * from './adapters/driving/sdk/acp-client'

// ── Domain Contracts & Pure Host Helpers ──
export * from './domain/contracts'
export * from './domain/registry/acp-registry'
export * from './domain/registry/local-runtime-discovery'
export * from './domain/session/available-commands'
export * from './domain/session/code-mode'
export * from './domain/session/config-options'
export * from './domain/session/elicitation'
export * from './domain/session/permission'
export * from './domain/session/prompt-blocks'
export * from './domain/session/quota'
export * from './domain/session/session-capabilities'
export * from './domain/session/session-events'
export * from './domain/session/token-usage'
export * from './domain/transport/connection-health'

// ── Curated Application Errors & MCP Recovery ──
export { AcpSessionRestoreError } from './application/session-open'
export {
  AcpMcpRecoveryCancelledError,
  AcpMcpSessionRecovery,
  type AcpMcpProcessRestartInput,
  type AcpMcpRecoveryEvent,
  type AcpMcpRecoveryOptions,
  type AcpMcpSessionBinding,
} from './application/mcp-session-recovery'

// ── Core Port Types & Timeout Error ──
export {
  SdkRequestTimeoutError,
  type AgentInitializeResponse,
  type SdkRequestTimeoutKind,
  type TerminalCreateApprovalDecision,
  type TerminalCreateApprovalRequest,
  type AcpNativeNotification,
  type AcpNativeRequest,
} from './ports/transport'
export type {
  AcpRuntimePlugin,
  ReadonlyRuntimeRegistryPort,
  RuntimeDialectCapability,
  RuntimeDialectNotificationContext,
  RuntimeDialectRequestContext,
  RuntimeDialectSessionUpdateResult,
} from './ports/runtime-plugin'
export type {
  AcpRegistryCatalogPort,
  AcpRegistryLookupOptions,
  InstalledManagedRuntime,
  RuntimeCompatibilityProbeInput,
  RuntimeCompatibilityProbePort,
  RuntimeCompatibilityProbeResult,
  RuntimeInstallOptions,
  RuntimeInstallerPort,
  RuntimeProbeStatus,
} from './ports/registry-catalog'
export type {
  HostFsPort,
  HostTerminalEnvOptions,
  HostTerminalEnvPolicy,
  HostTerminalPort,
} from './ports/host-capabilities'

// ── Read-only Runtime Discovery Facade ──
export {
  APP_RESOURCE_CAPABILITIES,
  BUILTIN_ACP_RUNTIMES,
  DEFAULT_RUNTIME_REGISTRY,
  NATIVE_ELIGIBLE_BRIDGE_VERSIONS,
  discoverLocalRuntime,
  discoverLocalRuntimes,
  getAcpRuntime,
  getDefaultAcpRuntime,
  listAcpRuntimes,
  probeRuntimeQuota,
  type DiscoverLocalRuntimesOptions,
  type ProbeRuntimeQuotaOptions,
} from './bootstrap/default-ports'
