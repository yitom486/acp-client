import type { AcpRuntimePlugin } from '../../../../ports'
import {
  createClaudeAgentSdkTransport,
  type ClaudeAgentSdkModule,
} from '../../transport/claude-agent-sdk-transport'
import { claudeNativeRuntimePlugin, resolveClaudeCliExecutablePath } from './claude-native'

export interface CreateClaudeSdkPluginOptions {
  loadSdk?: () => Promise<ClaudeAgentSdkModule>
  resolveExecutable?: () => string | null | undefined
  /**
   * When true (for example when the host bundles only the JS SDK package
   * without platform binary optional dependencies), fail fast at connect
   * if no local `claude` CLI executable can be resolved.
   */
  requireLocalCli?: boolean
}

/**
 * Build a `claude-sdk` plugin that uses the official `@anthropic-ai/claude-agent-sdk`
 * while safely forwarding a trusted host-resolved `claude` CLI path when available.
 */
export function createClaudeSdkPlugin(options?: CreateClaudeSdkPluginOptions): AcpRuntimePlugin {
  const resolveExec = options?.resolveExecutable ?? (() => resolveClaudeCliExecutablePath())

  return {
    ...claudeNativeRuntimePlugin,
    id: 'claude-sdk',
    quota: {
      probeQuota: (options) =>
        claudeNativeRuntimePlugin.quota!.probeQuota({
          ...options,
          runtimeId: options?.runtimeId ?? 'claude-sdk',
        }),
    },
    aliases: [],
    manifest: {
      ...claudeNativeRuntimePlugin.manifest,
      id: 'claude-sdk',
      name: 'Claude (Agent SDK)',
      description: 'Official Claude Agent SDK transport. Requires an explicit SDK installation.',
      command: 'claude',
      args: [],
    },
    spawn: options?.requireLocalCli
      ? {
          resolveCommand: () => {
            const cmd = resolveExec()?.trim()
            return cmd ? { command: cmd, args: [] } : null
          },
        }
      : undefined,
    transport: createClaudeAgentSdkTransport({
      loadSdk: options?.loadSdk,
      resolveExecutable: resolveExec,
    }),
  }
}

export const claudeSdkRuntimePlugin: AcpRuntimePlugin = createClaudeSdkPlugin()
