import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { emptyAcpAuthPreflight } from '../../../../domain/contracts'
import type { AcpRuntimePlugin } from '../../../../ports'
import { createPiJsonlRpcTransport } from '../../transport/pi-jsonl-rpc-transport'
import { isWindowsPlatform } from '../_shared/platform'

export interface PiCliPathOverrides {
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

/** Resolve local host `pi` CLI strictly preferring host PATH first. */
export function resolvePiCliCommand(
  overrides?: PiCliPathOverrides,
): { command: string; args: string[] } | null {
  const platform = overrides?.platform ?? process.platform
  const env = overrides?.env ?? process.env
  const home = overrides?.home ?? homedir()
  const args = ['--mode', 'rpc']

  const binaries = platform === 'win32' ? ['pi.exe', 'pi.cmd'] : ['pi']
  for (const binary of binaries) {
    if (isOnPath(binary, env, platform)) {
      return { command: binary, args }
    }
  }

  const candidates: string[] = []
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim()
    if (appData) candidates.push(join(appData, 'npm', 'pi.cmd'))
  } else if (home) {
    candidates.push(join(home, '.local', 'bin', 'pi'))
    candidates.push('/opt/homebrew/bin/pi')
    candidates.push('/usr/local/bin/pi')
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

/** Native Pi CLI plugin (`pi --mode rpc`) speaking JSONL-RPC directly over stdio. */
export const piNativeRuntimePlugin: AcpRuntimePlugin = {
  id: 'pi-native',
  aliases: ['pi'],
  capabilities: {
    steering: 'inject',
    compaction: true,
    compactionInstructions: true,
    fork: false,
    rewind: false,
    imagePrompts: true,
    approvalEnforcement: 'provider',
  },
  manifest: {
    id: 'pi-native',
    name: 'Pi (Native)',
    description: '直连本机 Pi CLI 原生 JSONL-RPC（pi --mode rpc），零桥接包',
    authHint: '复用本机 Pi 凭证配置（PI_CODING_AGENT_DIR / ~/.pi）或供应商 API Key',
    command: isWindowsPlatform() ? 'pi.exe' : 'pi',
    args: ['--mode', 'rpc'],
    requiredEnvKeys: [],
    supportTier: 'experimental',
  },
  auth: {
    probeAuth: emptyAcpAuthPreflight,
    tryDirectSessionFirst: true,
  },
  spawn: {
    resolveCommand: () => resolvePiCliCommand(),
    getSpawnEnv: () => ({ env: { PI_NO_PTY: '1' }, envRemove: [] }),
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
  transport: createPiJsonlRpcTransport(),
}
