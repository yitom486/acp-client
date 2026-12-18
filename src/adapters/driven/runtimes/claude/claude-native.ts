import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { AcpRuntimePlugin } from '../../../../ports'
import { prepareCompatibilityResources } from '../../resources/runtime-bindings'
import { createClaudeStreamJsonTransport } from '../../transport/claude-stream-json-transport'
import { isWindowsPlatform } from '../_shared/platform'
import { probeClaudeAuth } from './index'
import { probeClaudeQuota } from './quota'

export const CLAUDE_NATIVE_STREAM_JSON_ARGS = [
  '--output-format',
  'stream-json',
  '--input-format',
  'stream-json',
  '--verbose',
  '--include-partial-messages',
  '--permission-prompt-tool',
  'stdio',
] as const

export interface ClaudeCliPathOverrides {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  /** Optional session ID to resume from disk on spawn (`--resume <id>`). */
  resumeSessionId?: string
  /** When resuming, fork into a new session (`--fork-session`). */
  forkSession?: boolean
  /** When true, probe `claude --help` (cached by file `size:mtimeMs`) to drop flags unsupported by older CLIs. */
  probeFlags?: boolean
}

const flagSupportCache = new Map<string, { partialMessages: boolean; permissionPromptTool: boolean }>()

export function clearClaudeCliFlagCache(): void {
  flagSupportCache.clear()
}

function resolveExecutableFingerprint(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  try {
    if (existsSync(command)) {
      const st = statSync(command)
      return `${command}:${st.size}:${Math.trunc(st.mtimeMs)}`
    }
  } catch {
    // Fall through to PATH lookup.
  }
  const pathValue = env.PATH ?? env.Path ?? ''
  const sep = platform === 'win32' ? ';' : delimiter
  for (const dir of pathValue.split(sep)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '')
    if (!trimmed) continue
    const candidate = join(trimmed, command)
    try {
      if (existsSync(candidate)) {
        const st = statSync(candidate)
        return `${candidate}:${st.size}:${Math.trunc(st.mtimeMs)}`
      }
    } catch {
      // Skip unreadable entry.
    }
  }
  return null
}

/**
 * Probe `claude --help` once per binary `(size:mtimeMs)` fingerprint and return
 * compatible stream-json CLI arguments (safely omitting newer flags on older CLIs).
 */
export function probeClaudeCliFlags(
  command: string,
  options?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv },
): string[] {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const fingerprint = resolveExecutableFingerprint(command, env, platform) ?? command
  let support = flagSupportCache.get(fingerprint)
  if (!support) {
    try {
      const res = spawnSync(command, ['--help'], {
        encoding: 'utf8',
        timeout: 4_000,
        windowsHide: true,
        shell: platform === 'win32' && command.toLowerCase().endsWith('.cmd'),
        env,
      })
      const help = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
      if (!res.error && help.trim().length > 0) {
        support = {
          partialMessages: help.includes('--include-partial-messages'),
          permissionPromptTool: help.includes('--permission-prompt-tool'),
        }
        flagSupportCache.set(fingerprint, support)
      }
    } catch {
      // Keep default full flags when help probe fails.
    }
  }
  if (!support) return [...CLAUDE_NATIVE_STREAM_JSON_ARGS]
  const args = ['--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose']
  if (support.partialMessages) args.push('--include-partial-messages')
  if (support.permissionPromptTool) args.push('--permission-prompt-tool', 'stdio')
  return args
}

function appendResumeArgs(
  args: string[],
  options?: { resumeSessionId?: string; forkSession?: boolean },
): string[] {
  const resumeId = options?.resumeSessionId?.trim()
  if (!resumeId) return args
  const out = [...args, '--resume', resumeId]
  if (options?.forkSession) out.push('--fork-session')
  return out
}

function findOnPath(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const pathValue = env.PATH ?? env.Path ?? ''
  if (!pathValue.trim()) return null
  const sep = platform === 'win32' ? ';' : delimiter
  for (const dir of pathValue.split(sep)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '')
    if (!trimmed) continue
    const candidate = join(trimmed, command)
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // Skip unreadable PATH entry.
    }
  }
  return null
}

function getClaudeCliFallbackCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
): string[] {
  const candidates: string[] = []
  if (platform === 'win32') {
    const localAppData =
      env.LOCALAPPDATA?.trim() ||
      (env.USERPROFILE?.trim() ? join(env.USERPROFILE.trim(), 'AppData', 'Local') : '')
    const appData = env.APPDATA?.trim()
    const userProfile = env.USERPROFILE?.trim() || home
    if (userProfile) {
      candidates.push(join(userProfile, '.local', 'bin', 'claude.exe'))
      candidates.push(join(userProfile, '.claude', 'local', 'claude.exe'))
    }
    if (localAppData) {
      candidates.push(join(localAppData, 'Programs', 'claude', 'claude.exe'))
    }
    if (appData) {
      candidates.push(join(appData, 'npm', 'claude.cmd'))
    }
  } else if (home) {
    candidates.push(join(home, '.local', 'bin', 'claude'))
    candidates.push(join(home, '.claude', 'local', 'claude'))
    candidates.push('/opt/homebrew/bin/claude')
    candidates.push('/usr/local/bin/claude')
  }
  return candidates
}

/**
 * Resolve the absolute filesystem path to a local `claude` CLI executable
 * without spawning any subprocess (safe for SDK `pathToClaudeCodeExecutable` and discovery).
 */
export function resolveClaudeCliExecutablePath(
  overrides?: Pick<ClaudeCliPathOverrides, 'platform' | 'env' | 'home'>,
): string | null {
  const platform = overrides?.platform ?? process.platform
  const env = overrides?.env ?? process.env
  const home = overrides?.home ?? homedir()

  const binaries = platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude']
  for (const binary of binaries) {
    const onPath = findOnPath(binary, env, platform)
    if (onPath) return onPath
  }

  for (const candidate of getClaudeCliFallbackCandidates(platform, env, home)) {
    try {
      if (candidate && existsSync(candidate)) {
        return candidate
      }
    } catch {
      // Ignore unreadable path.
    }
  }
  return null
}

/**
 * Resolve local host `claude` CLI executable strictly preferring host PATH first,
 * then official user-level installation directories (zero bunx dependency).
 */
export function resolveClaudeCliCommand(
  overrides?: ClaudeCliPathOverrides,
): { command: string; args: string[] } | null {
  const platform = overrides?.platform ?? process.platform
  const env = overrides?.env ?? process.env
  const home = overrides?.home ?? homedir()
  const buildArgs = (cmd: string) =>
    appendResumeArgs(
      overrides?.probeFlags ? probeClaudeCliFlags(cmd, { platform, env }) : [...CLAUDE_NATIVE_STREAM_JSON_ARGS],
      overrides,
    )

  const binaries = platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude']
  for (const binary of binaries) {
    if (findOnPath(binary, env, platform)) {
      return { command: binary, args: buildArgs(binary) }
    }
  }

  for (const candidate of getClaudeCliFallbackCandidates(platform, env, home)) {
    try {
      if (candidate && existsSync(candidate)) {
        return { command: candidate, args: buildArgs(candidate) }
      }
    } catch {
      // Ignore unreadable path.
    }
  }
  return null
}

/**
 * Create a customized `claude-native` plugin (e.g. spawning directly with
 * `--resume <sessionId>` / `--fork-session` and/or binary `--help` flag probing).
 */
export function createClaudeNativePlugin(options?: {
  resumeSessionId?: string
  forkSession?: boolean
  probeFlags?: boolean
}): AcpRuntimePlugin {
  return {
    ...claudeNativeRuntimePlugin,
    manifest: {
      ...claudeNativeRuntimePlugin.manifest,
      args: appendResumeArgs([...CLAUDE_NATIVE_STREAM_JSON_ARGS], options),
    },
    spawn: {
      ...claudeNativeRuntimePlugin.spawn,
      resolveCommand: () =>
        resolveClaudeCliCommand({
          resumeSessionId: options?.resumeSessionId,
          forkSession: options?.forkSession,
          probeFlags: options?.probeFlags ?? true,
        }),
    },
  }
}

/**
 * Native Claude Code CLI plugin speaking `--input-format stream-json --output-format stream-json`
 * directly over stdio to the host's `claude` binary — zero `bunx` or ACP bridge package required.
 */
export const claudeNativeRuntimePlugin: AcpRuntimePlugin = {
  id: 'claude-native',
  aliases: ['claude-stream-json'],
  capabilities: {
    steering: 'inject',
    compaction: true,
    compactionInstructions: true,
    fork: 'checkpoint',
    rewind: true,
    imagePrompts: true,
    approvalEnforcement: 'provider',
  },
  manifest: {
    id: 'claude-native',
    name: 'Claude (Native)',
    description:
      '直连本机 Claude Code CLI 原生 `stream-json` 双向控制协议（零 bunx / 零桥接包）',
    authHint:
      '复用本机 Claude Code 登录（~/.claude.json / ~/.claude/.credentials.json 或 ANTHROPIC_API_KEY）；未登录先跑 claude login',
    command: isWindowsPlatform() ? 'claude.exe' : 'claude',
    args: [...CLAUDE_NATIVE_STREAM_JSON_ARGS],
    requiredEnvKeys: ['ANTHROPIC_API_KEY'],
    supportTier: 'experimental',
  },
  auth: {
    probeAuth: () => probeClaudeAuth(),
    tryDirectSessionFirst: true,
  },
  spawn: {
    resolveCommand: () => resolveClaudeCliCommand({ probeFlags: true }),
  },
  resources: {
    capability: { entry: null, strategy: 'compatibility', configHome: 'CLAUDE_CONFIG_DIR' },
    sessionConfigLayout: {
      kind: 'simple-config',
      rulesFileName: 'CLAUDE.md',
      nativeRules: true,
      buildEnv: ({ configDir }) => ({ CLAUDE_CONFIG_DIR: configDir }),
    },
    prepareOverlay: async ({ directory }) =>
      prepareCompatibilityResources(directory, 'native-entry-not-verified'),
  },
  quota: {
    probeQuota: (options) => probeClaudeQuota({ ...options, runtimeId: options?.runtimeId ?? 'claude-native' }),
  },
  dialect: {
    checkpointKind: 'message',
    transformPermissionRequest: ({ params }) => {
      const toolCall = params.toolCall
      const id =
        toolCall && typeof toolCall === 'object' && !Array.isArray(toolCall)
          ? (toolCall as { toolCallId?: unknown }).toolCallId
          : undefined
      if (typeof id === 'string' && id.startsWith('interaction_')) {
        return { kind: 'question', nonAutoApprovable: true }
      }
      return undefined
    },
  },
  transport: createClaudeStreamJsonTransport(),
}
