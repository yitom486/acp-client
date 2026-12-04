import { randomUUID } from 'node:crypto'
import type { AcpClientEnginePorts } from '../application'
import type { HostFsPort, HostTerminalEnvOptions, ReadonlyRuntimeRegistryPort } from '../ports'
import { ACP_FS_MAX_READ_BYTES, createNodeHostFs } from '../adapters/driven/host/acp-fs'
import { getDefaultAgentDataDir } from '../adapters/driven/host/acp-paths'
import { createFsProxySettingsStore } from '../adapters/driven/host/acp-proxy-service'
import {
  ACP_TERMINAL_DEFAULT_OUTPUT_BYTE_LIMIT,
  AcpTerminalManager,
} from '../adapters/driven/host/acp-terminal'
import { createNodeProcessLauncher } from '../adapters/driven/process/process-manager'
import { createNodeResourceProvisioner } from '../adapters/driven/resources/resource-provisioner'
import { DEFAULT_RUNTIME_REGISTRY } from '../adapters/driven/runtimes/registry'
import { createSdkTransportAdapter } from '../adapters/driven/transport/sdk-client'
import { ACP_CLIENT_VERSION } from '../version'

export {
  APP_RESOURCE_CAPABILITIES,
  BUILTIN_ACP_RUNTIMES,
  DEFAULT_RUNTIME_REGISTRY,
  NATIVE_ELIGIBLE_BRIDGE_VERSIONS,
  getAcpRuntime,
  getDefaultAcpRuntime,
  listAcpRuntimes,
} from '../adapters/driven/runtimes/registry'
export {
  discoverLocalRuntime,
  discoverLocalRuntimes,
  type DiscoverLocalRuntimesOptions,
} from '../adapters/driven/registry/local-runtime-discovery'
export {
  probeRuntimeQuota,
  type ProbeRuntimeQuotaOptions,
} from '../adapters/driven/registry/runtime-quota'

export interface DefaultPortsOptions {
  runtimeRegistry?: ReadonlyRuntimeRegistryPort
  terminalOutputByteLimit?: number
  terminalEnv?: HostTerminalEnvOptions
  hostFs?: HostFsPort
  wrapFs?: (baseFs: HostFsPort) => HostFsPort
  overrides?: Partial<AcpClientEnginePorts>
}

export function getDefaultRuntimeRegistry(): ReadonlyRuntimeRegistryPort {
  return DEFAULT_RUNTIME_REGISTRY
}

/**
 * Composition root: wires default Node.js Driven Adapters into the pure
 * Hexagonal Application Engine.
 */
export function createDefaultAcpPorts(options?: DefaultPortsOptions): AcpClientEnginePorts {
  const baseFs = createNodeHostFs()
  const fs = options?.hostFs ?? (options?.wrapFs ? options.wrapFs(baseFs) : baseFs)
  const terminalByteLimit = options?.terminalOutputByteLimit ?? ACP_TERMINAL_DEFAULT_OUTPUT_BYTE_LIMIT

  const defaults: AcpClientEnginePorts = {
    runtimeRegistry: options?.runtimeRegistry ?? DEFAULT_RUNTIME_REGISTRY,
    transport: createSdkTransportAdapter({
      fs,
      createTerminals: (onActivity) =>
        new AcpTerminalManager({
          defaultOutputByteLimit: terminalByteLimit,
          env: options?.terminalEnv,
          onActivity,
        }),
    }),
    processLauncher: createNodeProcessLauncher(),
    proxyStore: createFsProxySettingsStore(),
    paths: { getDefaultDataDir: getDefaultAgentDataDir },
    resources: createNodeResourceProvisioner(),
    defaultClientVersion: ACP_CLIENT_VERSION,
    defaultMaxReadBytes: ACP_FS_MAX_READ_BYTES,
    generateScopeKey: () => `sdk-${randomUUID()}`,
  }

  return {
    ...defaults,
    ...(options?.overrides ?? {}),
  }
}
