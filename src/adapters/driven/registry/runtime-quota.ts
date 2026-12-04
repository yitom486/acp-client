import type { AcpAgentQuota } from '../../../domain/contracts'
import type { ReadonlyRuntimeRegistryPort, RuntimeQuotaProbeOptions } from '../../../ports'
import { DEFAULT_RUNTIME_REGISTRY } from '../runtimes/registry'

export interface ProbeRuntimeQuotaOptions extends RuntimeQuotaProbeOptions {
  runtimeId: string
  registry?: ReadonlyRuntimeRegistryPort
}

/**
 * Unified public quota-probing entry point across built-in and custom runtimes.
 *
 * Host applications can query quota for any runtime (e.g. `opencode`, `antigravity-cli`,
 * `claude`, `claude-sdk`, `codex-native`, `deepseek`) uniformly without coupling to
 * runtime-specific CLI invocations, SQLite schemas, or HTTP endpoints.
 */
export async function probeRuntimeQuota(
  runtimeId: string,
  options?: RuntimeQuotaProbeOptions & { registry?: ReadonlyRuntimeRegistryPort },
): Promise<AcpAgentQuota | null>
export async function probeRuntimeQuota(
  options: ProbeRuntimeQuotaOptions,
): Promise<AcpAgentQuota | null>
export async function probeRuntimeQuota(
  runtimeIdOrOptions: string | ProbeRuntimeQuotaOptions,
  options?: RuntimeQuotaProbeOptions & { registry?: ReadonlyRuntimeRegistryPort },
): Promise<AcpAgentQuota | null> {
  const rawRuntimeId =
    typeof runtimeIdOrOptions === 'string' ? runtimeIdOrOptions : runtimeIdOrOptions.runtimeId
  const runtimeId = rawRuntimeId?.trim() ?? ''
  if (!runtimeId) return null

  const mergedOptions: RuntimeQuotaProbeOptions & { registry?: ReadonlyRuntimeRegistryPort } =
    typeof runtimeIdOrOptions === 'string'
      ? { ...(options ?? {}), runtimeId }
      : { ...runtimeIdOrOptions, runtimeId }

  const registry = mergedOptions.registry ?? DEFAULT_RUNTIME_REGISTRY
  const plugin = registry.get(runtimeId) ?? registry.resolve(runtimeId)
  if (!plugin.quota?.probeQuota) return null

  try {
    return await plugin.quota.probeQuota(mergedOptions)
  } catch {
    return null
  }
}
