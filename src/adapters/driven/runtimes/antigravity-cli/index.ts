import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { emptyAcpAuthPreflight, type AcpAuthMethod } from '../../../../domain/contracts'
import type { AcpRuntimePlugin, RuntimeEnvOverrides } from '../../../../ports'
import { prepareCompatibilityResources } from '../../resources/runtime-bindings'
import { isWindowsPlatform } from '../_shared/platform'
import { antigravityCliDialect, classifyAntigravityError } from './dialect'
import {
  buildAntigravityLaunchArgs,
  type AntigravityIsolatedHomeOptions,
} from './home-isolation'
import { probeAntigravityCliQuota } from './quota'

export { probeAntigravityCliQuota } from './quota'
export * from './dialect'
export * from './home-isolation'
export * from './model-families'

export interface AntigravityCliPathOverrides {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  /** Run `agy acp` against an isolated `--gemini-dir` instead of the user's `~/.gemini`. */
  isolatedHome?: AntigravityIsolatedHomeOptions
  /** Optional extra CLI flags appended after `acp`. */
  extraArgs?: readonly string[]
}

export interface AntigravityCliPluginOptions {
  /** Override plugin id when registering multiple isolated Antigravity instances. */
  id?: string
  /** Optional display name override. */
  name?: string
  /** Run `agy acp` against an isolated `--gemini-dir` instead of the user's `~/.gemini`. */
  isolatedHome?: AntigravityIsolatedHomeOptions
  /** Optional extra CLI flags appended after `acp`. */
  extraArgs?: readonly string[]
  /** Optional extra spawn environment variables merged with `AGY_CLI_DISABLE_AUTO_UPDATE=true`. */
  env?: Record<string, string | undefined>
}

function isExecutableOnPath(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const pathValue = env.PATH ?? env.Path ?? ''
  if (!pathValue.trim()) return false
  const sep = platform === 'win32' ? ';' : delimiter
  for (const dir of pathValue.split(sep)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '')
    if (!trimmed) continue
    try {
      if (existsSync(join(trimmed, command))) return true
    } catch {
      // skip unreadable PATH entry
    }
  }
  return false
}

export function resolveAntigravityCliCommand(
  overrides?: AntigravityCliPathOverrides,
): { command: string; args: string[] } | null {
  const args = buildAntigravityLaunchArgs({
    isolatedHome: overrides?.isolatedHome,
    extraArgs: overrides?.extraArgs,
  })
  const platform = overrides?.platform ?? process.platform
  const env = overrides?.env ?? process.env
  const home = overrides?.home ?? homedir()

  const binaries = platform === 'win32' ? ['agy.exe', 'agy.cmd'] : ['agy']
  for (const binary of binaries) {
    if (isExecutableOnPath(binary, env, platform)) {
      return { command: binary, args }
    }
  }

  const candidates: string[] = []
  if (platform === 'win32') {
    const localAppData =
      env.LOCALAPPDATA?.trim() ||
      (env.USERPROFILE?.trim() ? join(env.USERPROFILE.trim(), 'AppData', 'Local') : '')
    const userProfile = env.USERPROFILE?.trim() || home
    if (localAppData) {
      candidates.push(join(localAppData, 'agy', 'bin', 'agy.exe'))
      candidates.push(join(localAppData, 'antigravity', 'agy.exe'))
    }
    if (userProfile) candidates.push(join(userProfile, '.local', 'bin', 'agy.exe'))
  } else if (home) {
    candidates.push(join(home, '.local', 'bin', 'agy'))
  }

  for (const candidate of candidates) {
    try {
      if (candidate && existsSync(candidate)) {
        return { command: candidate, args }
      }
    } catch {
      // ignore unreadable path
    }
  }
  return null
}

export function buildAntigravityCliSpawnEnv(
  platform: NodeJS.Platform = process.platform,
  inherited: NodeJS.ProcessEnv = process.env,
): RuntimeEnvOverrides {
  const envRemove =
    platform === 'win32'
      ? Object.keys(inherited).filter(
          (key) =>
            key.toUpperCase() === 'AGY_CLI_DISABLE_AUTO_UPDATE' &&
            key !== 'AGY_CLI_DISABLE_AUTO_UPDATE',
        )
      : []
  return {
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    envRemove,
  }
}

/**
 * Create an Antigravity CLI (`agy acp`) runtime plugin, optionally pointing at an
 * isolated `--gemini-dir` home so API-key / Agent Platform credentials never mutate `~/.gemini`.
 */
export function createAntigravityCliPlugin(
  options?: AntigravityCliPluginOptions,
): AcpRuntimePlugin {
  const id = options?.id?.trim() || 'antigravity-cli'
  const args = buildAntigravityLaunchArgs({
    isolatedHome: options?.isolatedHome,
    extraArgs: options?.extraArgs,
  })
  return {
    id,
    capabilities: {
      steering: 'inject',
      compaction: true,
      compactionInstructions: false,
      fork: false,
      rewind: false,
      imagePrompts: true,
      approvalEnforcement: 'host',
    },
    manifest: {
      id,
      name: options?.name?.trim() || 'Antigravity',
      description: options?.isolatedHome
        ? '启动隔离目录模式下的 Google Antigravity CLI（agy acp --gemini-dir）'
        : '启动 Google Antigravity CLI 自带的 agy acp 服务',
      authHint: '复用 Antigravity CLI 登录。需要登录时选择 Agent 提供的方式，或在终端运行 agy acp --login',
      command: isWindowsPlatform() ? 'agy.exe' : 'agy',
      args,
      requiredEnvKeys: [],
      supportTier: 'tier2-contract',
    },
    auth: {
      probeAuth: () => emptyAcpAuthPreflight(),
      orderAuthMethods: (methods: AcpAuthMethod[]) => methods,
      canSkipInteractiveAuth: () => false,
      tryDirectSessionFirst: true,
    },
    spawn: {
      resolveCommand: () =>
        resolveAntigravityCliCommand({
          isolatedHome: options?.isolatedHome,
          extraArgs: options?.extraArgs,
        }),
      getSpawnEnv: () => {
        const base = buildAntigravityCliSpawnEnv()
        return options?.env
          ? { env: { ...base.env, ...options.env }, envRemove: base.envRemove }
          : base
      },
    },
    resources: {
      capability: { entry: null, strategy: 'compatibility', configHome: null },
      prepareOverlay: async ({ directory }) =>
        prepareCompatibilityResources(directory, 'runtime-not-supported'),
    },
    quota: {
      probeQuota: (probeOptions) => probeAntigravityCliQuota({ ...probeOptions, runtimeId: id }),
    },
    errors: {
      classifyError: classifyAntigravityError,
    },
    dialect: antigravityCliDialect,
  }
}

export const antigravityCliRuntimePlugin: AcpRuntimePlugin = createAntigravityCliPlugin()
