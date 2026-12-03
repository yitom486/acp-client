import { existsSync } from 'node:fs'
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
}

function isOnPath(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const pathValue = env.PATH ?? env.Path ?? ''
  if (!pathValue.trim()) return false
  const sep = platform === 'win32' ? ';' : delimiter
  for (const dir of pathValue.split(sep)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '')
    if (!trimmed) continue
    try {
      if (existsSync(join(trimmed, command))) return true
    } catch {
      // Skip unreadable PATH entry.
    }
  }
  return false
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
  const args = [...CLAUDE_NATIVE_STREAM_JSON_ARGS]

  const binaries = platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude']
  for (const binary of binaries) {
    if (isOnPath(binary, env, platform)) {
      return { command: binary, args }
    }
  }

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

  for (const candidate of candidates) {
    try {
      if (candidate && existsSync(candidate)) {
        return { command: candidate, args }
      }
    } catch {
      // Ignore unreadable path.
    }
  }
  return null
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
    resolveCommand: () => resolveClaudeCliCommand(),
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
    probeQuota: () => probeClaudeQuota(),
  },
  dialect: {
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
