/**
 * @yitom/acp-client/plugin — Extension & Custom Port API
 *
 * Semi-stable API for runtime plugin authors, custom port implementations,
 * isolated runtime registries, and headless `AcpClientEngine` composition.
 */

export * from './ports'
export * from './application'
export {
  createDefaultAcpPorts,
  getDefaultRuntimeRegistry,
  type DefaultPortsOptions,
} from './bootstrap/default-ports'

export * from './domain/contracts'
export * from './domain/registry/acp-registry'
export * from './domain/registry/local-runtime-discovery'
export * from './domain/auth/auth-method-order'
export * from './domain/auth/connect-auth-decision'
export * from './domain/auth/connect-auth-gate'
export * from './domain/session/compat-guide'

export * from './adapters/driven/registry'
export * from './adapters/driven/runtimes/_shared/dialects/catalog'
export * from './adapters/driven/runtimes/registry'
export {
  JsonRpcResponseError,
  NdjsonJsonRpcPeer,
  type NdjsonJsonRpcPeerHandlers,
} from './adapters/driven/transport/ndjson-jsonrpc-peer'
export { createCodexAppServerTransport } from './adapters/driven/transport/codex-app-server-transport'
export { createClaudeStreamJsonTransport } from './adapters/driven/transport/claude-stream-json-transport'
export {
  createClaudeAgentSdkTransport,
  type ClaudeAgentSdkTransportOptions,
} from './adapters/driven/transport/claude-agent-sdk-transport'
export {
  claudeSdkRuntimePlugin,
  createClaudeSdkPlugin,
  type CreateClaudeSdkPluginOptions,
} from './adapters/driven/runtimes/claude/claude-sdk'
export { createPiJsonlRpcTransport } from './adapters/driven/transport/pi-jsonl-rpc-transport'
export {
  clearClaudeCliFlagCache,
  createClaudeNativePlugin,
  probeClaudeCliFlags,
  resolveClaudeCliExecutablePath,
} from './adapters/driven/runtimes/claude/claude-native'
export { prepareCompatibilityResources } from './adapters/driven/resources/runtime-bindings'
export {
  digestAppResources,
  readAppResourcesDir,
  readAppRulesText,
} from './adapters/driven/resources/app-resources'
