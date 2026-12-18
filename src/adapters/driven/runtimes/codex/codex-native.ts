import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { AcpRuntimePlugin } from '../../../../ports'
import { prepareCompatibilityResources } from '../../resources/runtime-bindings'
import { createCodexAppServerTransport } from '../../transport/codex-app-server-transport'
import { isWindowsPlatform } from '../_shared/platform'
import { probeCodexAuth } from './codex-auth-preflight'
import { probeCodexQuota } from './quota'

export interface CodexCliPathOverrides {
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

/** Resolve local host `codex` CLI executable for native `codex app-server` mode (zero bunx). */
export function resolveCodexCliCommand(
  overrides?: CodexCliPathOverrides,
): { command: string; args: string[] } | null {
  const platform = overrides?.platform ?? process.platform
  const env = overrides?.env ?? process.env
  const home = overrides?.home ?? homedir()
  const args = ['app-server']

  const binaries = platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex']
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
    if (localAppData) candidates.push(join(localAppData, 'Programs', 'codex', 'codex.exe'))
    if (appData) candidates.push(join(appData, 'npm', 'codex.cmd'))
  } else if (home) {
    candidates.push(join(home, '.local', 'bin', 'codex'))
    candidates.push('/opt/homebrew/bin/codex')
    candidates.push('/usr/local/bin/codex')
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
 * Native OpenAI Codex CLI plugin connecting directly to `codex app-server` over stdio.
 * Avoids `bunx` and `@agentclientprotocol/codex-acp`, unlocking native thread/turn
 * capabilities while staying compatible with standard `AcpClient` APIs.
 */
export const codexNativeRuntimePlugin: AcpRuntimePlugin = {
  id: 'codex-native',
  aliases: ['codex-app-server'],
  capabilities: {
    steering: 'inject',
    compaction: true,
    compactionInstructions: false,
    fork: 'checkpoint',
    rewind: true,
    imagePrompts: true,
    approvalEnforcement: 'provider',
  },
  manifest: {
    id: 'codex-native',
    name: 'Codex (Native)',
    description:
      '直连本机 OpenAI Codex CLI 的原生 `codex app-server` 协议（零 bunx / 零桥接包）',
    authHint:
      '复用本机 ~/.codex 登录（auth.json 或 OPENAI_API_KEY / CODEX_API_KEY）；未登录先跑 codex login',
    command: isWindowsPlatform() ? 'codex.exe' : 'codex',
    args: ['app-server'],
    requiredEnvKeys: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    supportTier: 'experimental',
  },
  auth: {
    probeAuth: () => probeCodexAuth(),
    tryDirectSessionFirst: true,
  },
  spawn: {
    resolveCommand: () => resolveCodexCliCommand(),
  },
  resources: {
    capability: { entry: 'CODEX_CONFIG', strategy: 'native-overlay', configHome: 'CODEX_HOME' },
    sessionConfigLayout: {
      kind: 'simple-config',
      rulesFileName: 'AGENTS.md',
      nativeRules: true,
      buildEnv: ({ configDir }) => ({ CODEX_HOME: configDir }),
    },
    prepareOverlay: async ({ directory }) =>
      prepareCompatibilityResources(directory, 'native-entry-not-verified'),
  },
  quota: {
    probeQuota: (options) => probeCodexQuota({ ...options, runtimeId: 'codex-native' }),
  },
  dialect: {
    checkpointKind: 'turn',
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
  transport: createCodexAppServerTransport(),
}
