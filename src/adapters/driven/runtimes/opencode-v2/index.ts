import { OPENCODE_CLI_NPM_PACKAGE } from '../../../../domain/contracts'
import type { AcpRuntimePlugin } from '../../../../ports'
import { prepareCompatibilityResources } from '../../resources/runtime-bindings'
import { probeOpencodeAuth } from '../_shared/opencode-auth'
import { probeOpencodeQuota } from '../_shared/opencode-quota'
import { classifyOpencodeError, opencodeDialect } from '../_shared/opencode-dialect'

export const opencodeV2RuntimePlugin: AcpRuntimePlugin = {
  id: 'opencode-v2',
  capabilities: {
    steering: 'queue',
    compaction: true,
    compactionInstructions: false,
    fork: 'tip',
    rewind: false,
    imagePrompts: true,
    approvalEnforcement: 'host',
  },
  manifest: {
    id: 'opencode-v2',
    name: 'OpenCode v2',
    description:
      '通过 npx 启动独立产品线 @opencode/cli v2（acp）；与 1.x 共存，复用 v2 SQLite 登录态',
    authHint: 'v2 登录态在 SQLite（auth.json 仅兼容残留）；未登录先用 v2 二进制跑 opencode auth login',
    command: 'npx',
    args: ['-y', OPENCODE_CLI_NPM_PACKAGE, 'acp'],
    requiredEnvKeys: [],
    supportTier: 'experimental',
  },
  auth: {
    probeAuth: () => probeOpencodeAuth(),
    orderAuthMethods: (methods) => methods,
    canSkipInteractiveAuth: () => false,
    tryDirectSessionFirst: true,
  },
  quota: {
    probeQuota: (options) => probeOpencodeQuota({ ...options, runtimeId: options?.runtimeId ?? 'opencode-v2' }),
  },
  spawn: {
    getSpawnEnv: () => ({
      env: {
        OPENCODE_CLIENT: 'acp',
        OPENCODE_ENABLE_QUESTION_TOOL: 'false',
      },
      envRemove: [],
    }),
  },
  resources: {
    capability: { entry: null, strategy: 'compatibility', configHome: null },
    prepareOverlay: async ({ directory }) =>
      prepareCompatibilityResources(directory, 'native-config-entry-not-verified'),
    sessionConfigLayout: {
      kind: 'opencode-xdg',
      includeConfigDirEnv: false,
      skillsShape: 'array',
      nativeRules: true,
    },
  },
  errors: {
    classifyError: classifyOpencodeError,
  },
  dialect: opencodeDialect,
}
