import { DEFAULT_ACP_RUNTIME_ID, type AcpRuntimeInfo } from '../domain/contracts'
import {
  ACP_PROMPT_IDLE_TIMEOUT_MS, ACP_PROMPT_MAX_DURATION_MS, ACP_SDK_REQUEST_TIMEOUT_MS, isAcpRuntimePlugin,
  type AcpRuntimePlugin,
} from '../ports'
import type { AcpClientEngineOptions, AcpClientEnginePorts } from './client-types'

export function resolveClientConfiguration(options: AcpClientEngineOptions, ports: AcpClientEnginePorts) {
  const workspaceRoot = options.workspaceRoot
  const { hostCapabilities } = options
  if (hostCapabilities !== undefined && (
    !hostCapabilities || typeof hostCapabilities !== 'object' || Array.isArray(hostCapabilities) ||
    [hostCapabilities.readTextFile, hostCapabilities.writeTextFile, hostCapabilities.terminal]
      .some(value => value !== undefined && typeof value !== 'boolean')
  )) {
    throw new TypeError('hostCapabilities must contain boolean readTextFile, writeTextFile and terminal values')
  }
  const elicitationCap = hostCapabilities?.elicitation
  if (elicitationCap !== undefined && (
    !elicitationCap || typeof elicitationCap !== 'object' || Array.isArray(elicitationCap) ||
    [elicitationCap.form, elicitationCap.url].some(value => value !== undefined && typeof value !== 'boolean')
  )) {
    throw new TypeError('hostCapabilities.elicitation must contain boolean form and url values')
  }
  const hasElicitationCallback = typeof options.callbacks?.onElicitationRequest === 'function'
  const resolvedHostCapabilities = {
    readTextFile: hostCapabilities?.readTextFile ?? true,
    writeTextFile: hostCapabilities?.writeTextFile ?? true,
    terminal: hostCapabilities?.terminal ?? true,
    elicitation: {
      form: elicitationCap?.form ?? hasElicitationCallback,
      url: elicitationCap?.url ?? false,
    },
  }
  const clientInfo = {
    name: options.clientInfo?.name ?? 'acp-client',
    version: options.clientInfo?.version ?? ports.defaultClientVersion,
  }
  const dataDir = options.dataDir ?? ports.paths.getDefaultDataDir()
  const proxyOverride = options.proxy
  const extraEnv = options.env ?? {}
  const requestTimeoutMs =
    typeof options.requestTimeoutMs === 'number' && options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : ACP_SDK_REQUEST_TIMEOUT_MS
  const promptIdleTimeoutMs =
    typeof options.promptIdleTimeoutMs === 'number' && options.promptIdleTimeoutMs >= 0
      ? options.promptIdleTimeoutMs
      : ACP_PROMPT_IDLE_TIMEOUT_MS
  const promptMaxDurationMs =
    typeof options.promptMaxDurationMs === 'number' && options.promptMaxDurationMs >= 0
      ? options.promptMaxDurationMs
      : ACP_PROMPT_MAX_DURATION_MS
  const quotaCacheTtlMs =
    typeof options.quotaCacheTtlMs === 'number' && options.quotaCacheTtlMs >= 0
      ? options.quotaCacheTtlMs
      : 30_000
  const maxReadBytes =
    typeof options.maxReadBytes === 'number' && options.maxReadBytes > 0
      ? options.maxReadBytes
      : ports.defaultMaxReadBytes

  if (options.resources && !ports.resources.isAbsolutePath(options.resources.directory)) {
    throw new Error('resources.directory 必须是本机绝对路径')
  }
  const configurationScope = options.resources?.configurationScope ?? 'overlay'
  if (configurationScope !== 'overlay' && configurationScope !== 'session') {
    throw new Error('Invalid resources.configurationScope')
  }
  const resourcesDir = options.resources?.directory ?? null
  const attachSkillsMcp = options.resources?.attachSkillsMcp !== false
  const callbacks = options.callbacks ?? {}
  const processScopeKey = ports.generateScopeKey()
  const runtime = options.runtime
  let plugin: AcpRuntimePlugin
  let runtimeInfo: AcpRuntimeInfo
  let hasCustomRuntime = false
  if (isAcpRuntimePlugin(runtime)) {
    plugin = runtime
    runtimeInfo = runtime.manifest
  } else if (typeof runtime === 'object' && runtime !== null) {
    hasCustomRuntime = true
    runtimeInfo = runtime
    plugin = ports.runtimeRegistry.resolve(runtime.id)
  } else {
    const runtimeId = runtime ?? DEFAULT_ACP_RUNTIME_ID
    const found = ports.runtimeRegistry.get(runtimeId)
    if (!found) throw new Error(`未知或未注册的 ACP 运行时模板: ${runtimeId}`)
    plugin = found
    runtimeInfo = found.manifest
  }

  function log(level: 'info' | 'warn' | 'error', message: string, meta?: unknown): void {
    try {
      callbacks.onLog?.(level, message, meta)
    } catch {
      // Logging must not interrupt session or connection cleanup.
    }
  }

  return {
    workspaceRoot, hostCapabilities: resolvedHostCapabilities, clientInfo, dataDir, proxyOverride, extraEnv,
    requestTimeoutMs, promptIdleTimeoutMs, promptMaxDurationMs, quotaCacheTtlMs, maxReadBytes,
    configurationScope, resourcesDir, attachSkillsMcp, callbacks, processScopeKey,
    runtimeInfo, plugin, hasCustomRuntime, log,
  }
}

export type ClientConfiguration = ReturnType<typeof resolveClientConfiguration>
