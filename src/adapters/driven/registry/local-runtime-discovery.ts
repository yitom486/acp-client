import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { emptyAcpAuthPreflight, type AcpAuthPreflight } from '../../../domain/contracts'
import {
  partitionDiscoveredRuntimes,
  selectPreferredRuntime,
  type LocalRuntimeAvailability,
  type LocalRuntimeDiscoverySnapshot,
  type LocalRuntimeLaunchKind,
  type LocalRuntimeProbeEntry,
} from '../../../domain/registry/local-runtime-discovery'
import type { AcpRuntimePlugin, ReadonlyRuntimeRegistryPort } from '../../../ports'
import { probeOpencodeAuth } from '../runtimes/_shared/opencode-auth'
import { resolveAntigravityCliCommand } from '../runtimes/antigravity-cli'
import { resolveClaudeCliExecutablePath } from '../runtimes/claude/claude-native'
import { resolveCodexCliCommand } from '../runtimes/codex/codex-native'
import { probeCursorAuth, resolveCursorSpawnCommand } from '../runtimes/cursor'
import { resolveDeepseekSpawnBlocker } from '../runtimes/deepseek'
import { resolvePiCliCommand } from '../runtimes/pi'
import { DEFAULT_RUNTIME_REGISTRY } from '../runtimes/registry'

export { partitionDiscoveredRuntimes, selectPreferredRuntime }

export interface DiscoverLocalRuntimesOptions {
  registry?: ReadonlyRuntimeRegistryPort
  platform?: NodeJS.Platform
  arch?: string
  env?: NodeJS.ProcessEnv
  home?: string
  /** Optional package path resolver override (defaults to createRequire(import.meta.url).resolve). */
  resolvePackage?: (specifier: string) => string | null
  /** Optional host-provided executable path overrides keyed by runtime ID. */
  customResolvers?: Record<string, () => string | null | undefined>
  /** Optional auth preflight overrides keyed by runtime ID. */
  authOverrides?: Record<string, () => AcpAuthPreflight>
}

const CLAUDE_SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk'

function defaultResolvePackage(specifier: string): string | null {
  try {
    const req = createRequire(import.meta.url)
    return req.resolve(specifier)
  } catch {
    return null
  }
}

function getWindowsExtensions(command: string, env: NodeJS.ProcessEnv): string[] {
  if (/\.[a-z0-9]+$/i.test(command)) return [command]
  const rawPathext = env.PATHEXT ?? '.EXE;.CMD;.BAT'
  const exts = rawPathext
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean)
  const ordered = ['.exe', '.cmd', '.bat']
  const seen = new Set<string>()
  const names: string[] = []
  for (const ext of [...ordered, ...exts]) {
    const lower = ext.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    names.push(`${command}${ext.startsWith('.') ? ext : `.${ext}`}`)
  }
  return names
}

/**
 * Pure filesystem / PATH executable lookup (zero subprocess spawning).
 */
export function findExecutablePath(
  command: string,
  options?: {
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    extraDirs?: readonly string[]
  },
): string | null {
  const trimmed = command.trim()
  if (!trimmed) return null

  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const names = platform === 'win32' ? getWindowsExtensions(trimmed, env) : [trimmed]

  if (isAbsolute(trimmed)) {
    for (const candidate of platform === 'win32' && !/\.[a-z0-9]+$/i.test(trimmed)
      ? getWindowsExtensions(trimmed, env)
      : [trimmed]) {
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        // Skip unreadable path.
      }
    }
    return null
  }

  const pathValue = env.PATH ?? env.Path ?? ''
  const sep = platform === 'win32' ? ';' : ':'
  const dirs = [
    ...pathValue
      .split(sep)
      .map((dir) => dir.trim().replace(/^"|"$/g, ''))
      .filter(Boolean),
    ...(options?.extraDirs ?? []).filter(Boolean),
  ]

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name)
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        // Skip unreadable directory entry.
      }
    }
  }
  return null
}

function getExtraDirsForCommand(
  runtimeId: string,
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
): string[] {
  const dirs: string[] = []
  if (platform === 'win32') {
    const localAppData =
      env.LOCALAPPDATA?.trim() ||
      (env.USERPROFILE?.trim() ? join(env.USERPROFILE.trim(), 'AppData', 'Local') : '')
    const appData = env.APPDATA?.trim()
    const userProfile = env.USERPROFILE?.trim() || home
    if (command === 'bunx' || command === 'bun') {
      if (userProfile) dirs.push(join(userProfile, '.bun', 'bin'))
    } else if (runtimeId === 'opencode') {
      if (localAppData) dirs.push(join(localAppData, 'opencode'))
      if (appData) dirs.push(join(appData, 'npm'))
    } else if (appData) {
      dirs.push(join(appData, 'npm'))
    }
    return dirs
  }

  if (command === 'bunx' || command === 'bun') {
    if (home) dirs.push(join(home, '.bun', 'bin'))
    dirs.push('/opt/homebrew/bin', '/usr/local/bin')
    return dirs
  }

  if (runtimeId === 'opencode') {
    if (home) {
      dirs.push(join(home, '.opencode', 'bin'))
      dirs.push(join(home, '.local', 'bin'))
    }
    dirs.push('/opt/homebrew/bin', '/usr/local/bin')
    return dirs
  }

  if (home) dirs.push(join(home, '.local', 'bin'))
  dirs.push('/opt/homebrew/bin', '/usr/local/bin')
  return dirs
}

function resolveBundledClaudeSdkBinary(
  platform: NodeJS.Platform,
  arch: string,
  resolvePackage: (specifier: string) => string | null,
): string | null {
  const candidates: string[] = []
  if (platform === 'linux' && arch === 'x64') {
    candidates.push('@anthropic-ai/claude-agent-sdk-linux-x64', '@anthropic-ai/claude-agent-sdk-linux-x64-musl')
  } else if (platform === 'linux' && arch === 'arm64') {
    candidates.push('@anthropic-ai/claude-agent-sdk-linux-arm64', '@anthropic-ai/claude-agent-sdk-linux-arm64-musl')
  } else if (platform === 'win32' && arch === 'x64') {
    candidates.push('@anthropic-ai/claude-agent-sdk-win32-x64')
  } else if (platform === 'win32' && arch === 'arm64') {
    candidates.push('@anthropic-ai/claude-agent-sdk-win32-arm64')
  } else if (platform === 'darwin' && arch === 'arm64') {
    candidates.push('@anthropic-ai/claude-agent-sdk-darwin-arm64')
  } else if (platform === 'darwin' && arch === 'x64') {
    candidates.push('@anthropic-ai/claude-agent-sdk-darwin-x64')
  }

  for (const pkg of candidates) {
    const resolved = resolvePackage(`${pkg}/package.json`) ?? resolvePackage(pkg)
    if (resolved) return resolved
  }
  return null
}

function toAbsoluteResolvedCommand(
  resolvedCommand: string | null | undefined,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const trimmed = resolvedCommand?.trim()
  if (!trimmed) return undefined
  if (isAbsolute(trimmed)) return trimmed
  return findExecutablePath(trimmed, { platform, env }) ?? trimmed
}

function resolveRuntimeExecution(
  plugin: AcpRuntimePlugin,
  context: {
    platform: NodeJS.Platform
    arch: string
    env: NodeJS.ProcessEnv
    home: string
    resolvePackage: (specifier: string) => string | null
    customResolvers?: Record<string, () => string | null | undefined>
  },
): {
  launchKind: LocalRuntimeLaunchKind
  installed: boolean
  commandPath?: string
  sdkInstalled?: boolean
} {
  const { platform, arch, env, home, resolvePackage, customResolvers } = context

  const customFn = customResolvers?.[plugin.id]
  if (customFn) {
    let customPath: string | null | undefined
    try {
      customPath = customFn()
    } catch {
      customPath = null
    }
    const normalized = toAbsoluteResolvedCommand(customPath, platform, env)
    const launchKind: LocalRuntimeLaunchKind =
      plugin.id === 'claude-sdk'
        ? 'sdk'
        : plugin.manifest.command === 'bunx'
          ? 'bunx-bridge'
          : plugin.manifest.command === 'npx'
            ? 'npx-bridge'
            : plugin.transport
              ? 'native-cli'
              : 'acp-cli'
    if (plugin.id === 'claude-sdk') {
      const sdkInstalled = Boolean(resolvePackage(CLAUDE_SDK_PACKAGE))
      return {
        launchKind,
        installed: sdkInstalled && Boolean(normalized),
        sdkInstalled,
        ...(normalized ? { commandPath: normalized } : {}),
      }
    }
    return {
      launchKind,
      installed: Boolean(normalized),
      ...(normalized ? { commandPath: normalized } : {}),
    }
  }

  if (plugin.id === 'codex-native') {
    const resolved = resolveCodexCliCommand({ platform, env, home })
    const commandPath = toAbsoluteResolvedCommand(resolved?.command, platform, env)
    return { launchKind: 'native-cli', installed: Boolean(commandPath), ...(commandPath ? { commandPath } : {}) }
  }

  if (plugin.id === 'claude-native') {
    const commandPath = resolveClaudeCliExecutablePath({ platform, env, home }) ?? undefined
    return { launchKind: 'native-cli', installed: Boolean(commandPath), ...(commandPath ? { commandPath } : {}) }
  }

  if (plugin.id === 'claude-sdk') {
    const sdkInstalled = Boolean(resolvePackage(CLAUDE_SDK_PACKAGE))
    const localCliPath = resolveClaudeCliExecutablePath({ platform, env, home })
    const bundledPath = resolveBundledClaudeSdkBinary(platform, arch, resolvePackage)
    const commandPath = localCliPath ?? bundledPath ?? undefined
    return {
      launchKind: 'sdk',
      installed: sdkInstalled && Boolean(commandPath),
      sdkInstalled,
      ...(commandPath ? { commandPath } : {}),
    }
  }

  if (plugin.id === 'antigravity-cli') {
    const resolved = resolveAntigravityCliCommand({ platform, env, home })
    const commandPath = toAbsoluteResolvedCommand(resolved?.command, platform, env)
    return { launchKind: 'acp-cli', installed: Boolean(commandPath), ...(commandPath ? { commandPath } : {}) }
  }

  if (plugin.id === 'cursor-cli') {
    const resolved = resolveCursorSpawnCommand({ platform, env, home })
    const commandPath = toAbsoluteResolvedCommand(resolved?.command, platform, env)
    return { launchKind: 'acp-cli', installed: Boolean(commandPath), ...(commandPath ? { commandPath } : {}) }
  }

  if (plugin.id === 'pi-native') {
    const resolved = resolvePiCliCommand({ platform, env, home })
    const commandPath = toAbsoluteResolvedCommand(resolved?.command, platform, env)
    return { launchKind: 'native-cli', installed: Boolean(commandPath), ...(commandPath ? { commandPath } : {}) }
  }

  const manifestCommand = plugin.manifest.command.trim()
  if (manifestCommand === 'bunx' || manifestCommand === 'npx') {
    const launchKind: LocalRuntimeLaunchKind = manifestCommand === 'bunx' ? 'bunx-bridge' : 'npx-bridge'
    const extraDirs = getExtraDirsForCommand(plugin.id, manifestCommand, platform, env, home)
    const commandPath = findExecutablePath(manifestCommand, { platform, env, extraDirs }) ?? undefined
    return {
      launchKind,
      installed: Boolean(commandPath),
      ...(commandPath ? { commandPath } : {}),
    }
  }

  // Custom host-registered plugin with its own spawn.resolveCommand
  if (plugin.spawn?.resolveCommand && plugin.id !== 'opencode') {
    try {
      const customResolved = plugin.spawn.resolveCommand()
      const commandPath = toAbsoluteResolvedCommand(customResolved?.command, platform, env)
      return {
        launchKind: plugin.transport ? 'native-cli' : 'acp-cli',
        installed: Boolean(commandPath),
        ...(commandPath ? { commandPath } : {}),
      }
    } catch {
      return {
        launchKind: plugin.transport ? 'native-cli' : 'acp-cli',
        installed: false,
      }
    }
  }

  const extraDirs = getExtraDirsForCommand(plugin.id, manifestCommand, platform, env, home)
  const commandPath = findExecutablePath(manifestCommand, { platform, env, extraDirs }) ?? undefined
  return {
    launchKind: plugin.transport ? 'native-cli' : 'acp-cli',
    installed: Boolean(commandPath),
    ...(commandPath ? { commandPath } : {}),
  }
}

function probeRuntimeAuthSafely(
  plugin: AcpRuntimePlugin,
  context: {
    platform: NodeJS.Platform
    env: NodeJS.ProcessEnv
    home: string
    authOverrides?: Record<string, () => AcpAuthPreflight>
  },
): AcpAuthPreflight {
  const override = context.authOverrides?.[plugin.id]
  if (override) {
    try {
      return override()
    } catch {
      return emptyAcpAuthPreflight()
    }
  }
  try {
    if (plugin.id === 'opencode' || plugin.id === 'opencode-v2') {
      return probeOpencodeAuth({ platform: context.platform, env: context.env, home: context.home })
    }
    if (plugin.id === 'cursor-cli') {
      return probeCursorAuth({ platform: context.platform, env: context.env, home: context.home })
    }
    return plugin.auth?.probeAuth?.() ?? emptyAcpAuthPreflight()
  } catch {
    return emptyAcpAuthPreflight()
  }
}

function resolveRuntimeBlockerSafely(plugin: AcpRuntimePlugin, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const raw =
      plugin.id === 'deepseek'
        ? resolveDeepseekSpawnBlocker(env)
        : plugin.spawn?.resolveBlocker?.()
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    return trimmed || undefined
  } catch {
    return undefined
  }
}

function computeAvailability(input: {
  plugin: AcpRuntimePlugin
  installed: boolean
  launchKind: LocalRuntimeLaunchKind
  auth: AcpAuthPreflight
  blocker?: string
}): LocalRuntimeAvailability {
  if (input.blocker) return 'blocked'
  if (!input.installed) return 'not_installed'
  if (input.launchKind === 'bunx-bridge' || input.launchKind === 'npx-bridge') {
    return 'bridge_fallback'
  }
  if (input.auth.looksLoggedIn) return 'ready'
  if (
    input.plugin.id === 'antigravity-cli' ||
    input.plugin.id === 'pi-native' ||
    !input.plugin.auth?.probeAuth
  ) {
    return 'ready'
  }
  return 'needs_auth'
}

function probeSinglePlugin(
  plugin: AcpRuntimePlugin,
  options?: DiscoverLocalRuntimesOptions,
): LocalRuntimeProbeEntry {
  const platform = options?.platform ?? process.platform
  const arch = options?.arch ?? process.arch
  const env = options?.env ?? process.env
  const home = options?.home ?? homedir()
  const resolvePackage = options?.resolvePackage ?? defaultResolvePackage

  const execution = resolveRuntimeExecution(plugin, {
    platform,
    arch,
    env,
    home,
    resolvePackage,
    customResolvers: options?.customResolvers,
  })
  const auth = probeRuntimeAuthSafely(plugin, {
    platform,
    env,
    home,
    authOverrides: options?.authOverrides,
  })
  const blocker = resolveRuntimeBlockerSafely(plugin, env)
  const availability = computeAvailability({
    plugin,
    installed: execution.installed,
    launchKind: execution.launchKind,
    auth,
    blocker,
  })

  return {
    id: plugin.id,
    name: plugin.manifest.name,
    description: plugin.manifest.description,
    ...(plugin.manifest.authHint ? { authHint: plugin.manifest.authHint } : {}),
    ...(plugin.manifest.supportTier ? { supportTier: plugin.manifest.supportTier } : {}),
    ...(plugin.manifest.verifiedVersions ? { verifiedVersions: plugin.manifest.verifiedVersions } : {}),
    launchKind: execution.launchKind,
    availability,
    installed: execution.installed,
    ...(execution.commandPath ? { commandPath: execution.commandPath } : {}),
    ...(execution.sdkInstalled !== undefined ? { sdkInstalled: execution.sdkInstalled } : {}),
    auth,
    ...(blocker ? { blocker } : {}),
  }
}

/**
 * Probe a single registered runtime without spawning any subprocesses.
 */
export function discoverLocalRuntime(
  runtimeId: string,
  options?: DiscoverLocalRuntimesOptions,
): LocalRuntimeProbeEntry | undefined {
  const registry = options?.registry ?? DEFAULT_RUNTIME_REGISTRY
  const plugin = registry.get(runtimeId)
  if (!plugin) return undefined
  return probeSinglePlugin(plugin, options)
}

/**
 * Probe all registered runtimes without spawning any subprocesses, returning
 * local CLI/SDK availability and auth preflight status for dynamic UI grouping.
 */
export function discoverLocalRuntimes(
  options?: DiscoverLocalRuntimesOptions,
): LocalRuntimeDiscoverySnapshot {
  const registry = options?.registry ?? DEFAULT_RUNTIME_REGISTRY
  const runtimes = registry.list().map((plugin) => probeSinglePlugin(plugin, options))
  return {
    checkedAt: Date.now(),
    runtimes,
  }
}
