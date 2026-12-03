import type { AcpRuntimePlugin } from '../../../../ports'
import { createClaudeAgentSdkTransport } from '../../transport/claude-agent-sdk-transport'
import { claudeNativeRuntimePlugin } from './claude-native'

export const claudeSdkRuntimePlugin: AcpRuntimePlugin = {
  ...claudeNativeRuntimePlugin,
  id: 'claude-sdk',
  aliases: [],
  manifest: {
    ...claudeNativeRuntimePlugin.manifest,
    id: 'claude-sdk',
    name: 'Claude (Agent SDK)',
    description: 'Official Claude Agent SDK transport. Requires an explicit SDK installation.',
    command: 'claude',
    args: [],
  },
  spawn: undefined,
  transport: createClaudeAgentSdkTransport(),
}
