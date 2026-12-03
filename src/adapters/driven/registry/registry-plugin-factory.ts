import { existsSync } from 'node:fs'
import { basename, delimiter, join } from 'node:path'
import { emptyAcpAuthPreflight } from '../../../domain/contracts'
import {
  resolveAcpRegistryTargetKey,
  resolveSafeArchiveMemberPath,
  selectRegistryDistribution,
  type AcpRegistryAgent,
} from '../../../domain/registry/acp-registry'
import type {
  AcpRuntimePlugin,
  RuntimeInstallerPort,
  RuntimeRegistryPort,
} from '../../../ports'
import { resolveRegistryDialectBundle } from '../runtimes/_shared/dialects/catalog'

export interface LocalExecutableLookupOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}

/** Check whether any candidate executable name exists on the host PATH. */
export function findExecutableOnPath(
  names: readonly string[],
  options?: LocalExecutableLookupOptions,
): string | null {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const pathValue = env.PATH ?? env.Path ?? ''
  if (!pathValue.trim()) return null
  const sep = platform === 'win32' ? ';' : delimiter
  const dirs = pathValue
    .split(sep)
    .map((dir) => dir.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)

  for (const name of names) {
    const trimmed = name.trim()
    if (!trimmed) continue
    for (const dir of dirs) {
      try {
        if (existsSync(join(dir, trimmed))) return trimmed
      } catch {
        // Skip unreadable PATH segment.
      }
    }
  }
  return null
}

export interface LocalOrManagedCommandInput {
  /** Candidate command names to check on host PATH first (host always wins). */
  localCommands: readonly string[]
  /** Arguments passed to the local executable when found on PATH. */
  args: readonly string[]
  /** Registry ID used to look up a locally managed copy when host PATH misses. */
  registryId: string
  installer?: Pick<RuntimeInstallerPort, 'getInstalled'>
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}

/**
 * Resolve an agent executable strictly preferring the user's host installation:
 * 1. Host PATH executable (`localCommands`)
 * 2. Locally installed managed copy (`installer.getInstalled(registryId)`)
 * 3. `null` when neither is present
 */
export function resolveLocalOrManagedCommand(
  input: LocalOrManagedCommandInput,
): { command: string; args: string[]; source: 'local' | 'managed' } | null {
  const local = findExecutableOnPath(input.localCommands, {
    platform: input.platform,
    env: input.env,
  })
  if (local) {
    return { command: local, args: [...input.args], source: 'local' }
  }
  const managed = input.installer?.getInstalled(input.registryId)
  if (managed) {
    return {
      command: managed.executablePath,
      args: managed.args.length > 0 ? [...managed.args] : [...input.args],
      source: 'managed',
    }
  }
  return null
}

export interface RegistryPluginFactoryOptions {
  installer?: Pick<RuntimeInstallerPort, 'getInstalled'>
  platform?: NodeJS.Platform
  arch?: string
  musl?: boolean
  env?: NodeJS.ProcessEnv
  /** Runner command for `npx` registry distributions (default `'npx'`, or e.g. `'bunx'`). */
  npxCommand?: string
  /** Runner command for `uvx` registry distributions (default `'uvx'`). */
  uvxCommand?: string
}

function localCommandCandidates(cmd: string, platform: NodeJS.Platform): string[] {
  const member = resolveSafeArchiveMemberPath(cmd)
  const base = member ? basename(member) : basename(cmd)
  if (!base) return []
  if (platform === 'win32') {
    if (/\.(?:exe|cmd|bat)$/i.test(base)) return [base]
    return [`${base}.exe`, `${base}.cmd`, base]
  }
  return [base]
}

/**
 * Turn any official ACP Registry agent listing into a standard `AcpRuntimePlugin`.
 * Binary distributions strictly prefer host PATH installations before falling back
 * to a managed copy installed via `RuntimeInstallerPort`.
 */
export function createPluginFromRegistryAgent(
  agent: AcpRegistryAgent,
  options?: RegistryPluginFactoryOptions,
): AcpRuntimePlugin | null {
  const platform = options?.platform ?? process.platform
  const arch = options?.arch ?? process.arch
  const targetKey = resolveAcpRegistryTargetKey(platform, arch, { musl: options?.musl })
  const selected = selectRegistryDistribution(agent, targetKey)
  if (!selected) return null
  const bundle = resolveRegistryDialectBundle(agent.id)
  const selectedEnv = selected.target.env
  const targetEnv = bundle?.spawnEnv ? { ...selectedEnv, ...bundle.spawnEnv } : selectedEnv
  const bundleExtras = {
    ...(bundle?.capabilities ? { capabilities: bundle.capabilities } : {}),
    ...(bundle?.dialect ? { dialect: bundle.dialect } : {}),
    ...(bundle?.classifyError ? { errors: { classifyError: bundle.classifyError } } : {}),
  }

  if (selected.kind === 'binary') {
    const candidates = localCommandCandidates(selected.target.cmd, platform)
    const defaultCommand = candidates[0] ?? agent.id
    const defaultArgs = [...(selected.target.args ?? [])]

    return {
      id: agent.id,
      ...bundleExtras,
      manifest: {
        id: agent.id,
        name: agent.name,
        description: agent.description ?? `Official ACP Registry runtime (${agent.name} ${agent.version})`,
        command: defaultCommand,
        args: defaultArgs,
        requiredEnvKeys: [],
        supportTier: 'experimental',
      },
      auth: {
        probeAuth: emptyAcpAuthPreflight,
        tryDirectSessionFirst: true,
      },
      spawn: {
        resolveCommand: () => {
          const resolved = resolveLocalOrManagedCommand({
            localCommands: candidates,
            args: defaultArgs,
            registryId: agent.id,
            installer: options?.installer,
            platform,
            env: options?.env,
          })
          return resolved ? { command: resolved.command, args: resolved.args } : null
        },
        ...(targetEnv
          ? {
              getSpawnEnv: () => ({ env: { ...targetEnv }, envRemove: [] }),
            }
          : {}),
      },
    }
  }

  if (selected.kind === 'npx') {
    const runner = options?.npxCommand?.trim() || 'npx'
    const args = ['-y', selected.target.package, ...(selected.target.args ?? [])]
    return {
      id: agent.id,
      ...bundleExtras,
      manifest: {
        id: agent.id,
        name: agent.name,
        description: agent.description ?? `Official ACP Registry runtime (${agent.name} ${agent.version})`,
        command: runner,
        args,
        requiredEnvKeys: [],
        supportTier: 'experimental',
      },
      auth: {
        probeAuth: emptyAcpAuthPreflight,
        tryDirectSessionFirst: true,
      },
      ...(targetEnv
        ? {
            spawn: {
              getSpawnEnv: () => ({ env: { ...targetEnv }, envRemove: [] }),
            },
          }
        : {}),
    }
  }

  const runner = options?.uvxCommand?.trim() || 'uvx'
  const args = [selected.target.package, ...(selected.target.args ?? [])]
  return {
    id: agent.id,
    ...bundleExtras,
    manifest: {
      id: agent.id,
      name: agent.name,
      description: agent.description ?? `Official ACP Registry runtime (${agent.name} ${agent.version})`,
      command: runner,
      args,
      requiredEnvKeys: [],
      supportTier: 'experimental',
    },
    auth: {
      probeAuth: emptyAcpAuthPreflight,
      tryDirectSessionFirst: true,
    },
    ...(targetEnv
      ? {
          spawn: {
            getSpawnEnv: () => ({ env: { ...targetEnv }, envRemove: [] }),
          },
        }
      : {}),
  }
}

export interface RegisterRegistryAgentsOptions extends RegistryPluginFactoryOptions {
  /** Whether to overwrite plugins already registered in `runtimeRegistry` (default false). */
  overwriteExisting?: boolean
}

/**
 * Register official ACP Registry agents into a `RuntimeRegistryPort`.
 * Existing first-party curated plugins (with custom dialects/quotas) are preserved
 * by default unless `overwriteExisting: true` is specified.
 */
export function registerRegistryAgents(
  runtimeRegistry: RuntimeRegistryPort,
  agents: readonly AcpRegistryAgent[],
  options?: RegisterRegistryAgentsOptions,
): { registered: string[]; skipped: string[] } {
  const registered: string[] = []
  const skipped: string[] = []
  const overwrite = options?.overwriteExisting === true

  for (const agent of agents) {
    if (!overwrite && runtimeRegistry.get(agent.id)) {
      skipped.push(agent.id)
      continue
    }
    const plugin = createPluginFromRegistryAgent(agent, options)
    if (!plugin) {
      skipped.push(agent.id)
      continue
    }
    runtimeRegistry.register(plugin)
    registered.push(plugin.id)
  }

  return { registered, skipped }
}
