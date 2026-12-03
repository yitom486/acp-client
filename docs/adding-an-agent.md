# 新增 Agent 运行时插件指南 (Adding an Agent)

`@yitom/acp-client` 采用**六边形架构（Hexagonal Architecture / Ports & Adapters）**。每个 ACP 运行时都是一个自包含的 **`AcpRuntimePlugin`**（出站驱动插件），集中声明其启动模板、认证预检、命令行探测、应用资源布局与可选额度探针。

新增一个内置运行时只需要 **新建 1 个插件文件 + 在注册表加 1 行**；或者外部宿主无需修改 SDK 源码，直接把自定义插件传入 `new AcpClient({ runtime: myPlugin })` 或独立的 `createRuntimeRegistry()` 即可使用。

---

## 插件契约：`AcpRuntimePlugin`

所有运行时插件实现 [src/ports/runtime-plugin.ts](../src/ports/runtime-plugin.ts) 中定义的 `AcpRuntimePlugin`：

```typescript
export interface AcpRuntimePlugin {
  /** 唯一运行时标识，如 'ollama-acp' */
  readonly id: string
  /** 静态描述与默认启动命令模板 */
  readonly manifest: AcpRuntimeInfo
  /** 可选别名（例如 cursor -> cursor-cli） */
  readonly aliases?: readonly string[]

  /** [可选] 认证预检与门闩策略（缺省则按标准 ACP 流程处理） */
  readonly auth?: {
    probeAuth?: () => AcpAuthPreflight
    orderAuthMethods?: (methods: AcpAuthMethod[]) => AcpAuthMethod[]
    canSkipInteractiveAuth?: (methodId: string, force?: boolean) => boolean
    tryDirectSessionFirst?: boolean
  }

  /** [可选] 启动前命令解析、缺 Key 判停与环境定制 */
  readonly spawn?: {
    resolveCommand?: () => { command: string; args: string[] } | null
    resolveBlocker?: () => string | null | undefined
    getSpawnEnv?: (proxySettings?: Partial<AcpProxySettings>) => RuntimeEnvOverrides
    beforeSpawn?: () => Promise<void>
    onColdStart?: () => Promise<void>
  }

  /** [可选] 应用资源策略、桥版本白名单与会话级隔离配置布局 */
  readonly resources?: {
    capability: AppResourceCapability
    supportedBridgeVersions?: readonly string[]
    prepareOverlay?: (input: RuntimeResourcePrepInput) => Promise<AppResourcePrep>
    sessionMeta?: (directory: string) => Record<string, unknown> | undefined
    sessionConfigLayout?: SessionConfigLayoutSpec
  }

  /** [可选] 官方额度探针（无官方接口请省略或返回 null） */
  readonly quota?: {
    probeQuota: (options?: { sessionId?: string }) => Promise<AcpAgentQuota | null>
  }

  /** [可选] 厂商特异错误分类钩子（优先于通用 Application 启发式匹配） */
  readonly errors?: {
    classifyError?: (
      error: unknown,
      context: { stage: AcpErrorStage; method?: string },
    ) => {
      kind: 'auth_required' | 'transient' | 'unsupported_meta' | 'rate_limited' | 'protocol'
      code?: AppErrorCode
      retryable?: boolean
      nextAction?: AcpErrorNextAction
    } | undefined
  }

  /** [可选] 插件声明的静态能力上限（握手后只窄化、不放宽） */
  readonly capabilities?: Partial<AcpAgentCapabilities>

  /** [可选] 厂商协议方言层（隔离非标权限、通知、工具载荷与模型家族差异） */
  readonly dialect?: RuntimeDialectCapability

  /** [可选] 自定义原生协议传输适配器（缺省走标准 ACP Transport） */
  readonly transport?: AgentTransportPort
}
```

建议同时在 `manifest` 中诚实声明 `supportTier`（`'tier1-verified' | 'tier2-contract' | 'experimental'`）和可选的 `verifiedVersions`（已验证的版本号列表），避免将厂商特有补丁与未验证版本直接混入通用的 `src/application/` 状态机。

### 扩展能力说明

- **协议方言（`dialect`）**：将单厂商的非标协议怪癖收敛在 `src/adapters/driven/runtimes/<id>/dialect.ts`（跨多个运行时共用逻辑放在 `runtimes/_shared/`）：
  - `clientMetadata` 将厂商扩展能力写入 `initialize.clientCapabilities._meta`。
  - `extensionRequests` 和 `extensionNotifications` 按方法名接收入站扩展。提问通过 `askQuestion` 交给宿主处理，沿用审批取消和超时机制。通知可以映射为会话更新。
  - `encodePermissionReply` 可将标准权限通道中的厂商提问编码成 Agent 所需的回包结构。
  - `transformPermissionRequest`：识别伪装成权限的交互提问（如 `antigravity-cli` 的 `interaction_*`、`cursor` 的 `__ask_question_skip__`），标记 `{ kind: 'question', nonAutoApprovable: true }` 并提取风险提示（`securityWarning`），防止任何自动放行策略误批用户提问；
  - `transformSessionUpdate`：将厂商私有通知或 `_meta` 扩展映射为标准事件（`provider_notice` / `context_usage` / `subagent_update`）；
  - `normalizeToolCallUpdate`：统一非标工具输出字段为标准 `stdout` / `exitCode` / `command`；
  - `normalizeModelCatalog`：将带思考强度后缀的模型列表折叠为标准模型家族（`AcpModelVariantFamilies`）。
- **自定义原生 Transport（`transport`）**：如果目标 Agent 提供比 ACP 桥接更直接的官方 stdio 协议，可实现 `AgentTransportPort` 并直接挂在 `plugin.transport` 上（如内置的 `codex-native`、`claude-native`、`pi-native`），仍完整复用 `AcpClient` 的生命周期、审批协调、活动超时与事件流，且**命令解析必须严格遵循本机 `PATH` 优先**。
- **官方 ACP Registry 零代码接入**：对于尚未手写插件的标准 ACP Agent，可直接通过 `@yitom/acp-client/plugin` 提供的 `HttpAcpRegistryCatalog` + `registerRegistryAgents` 从官方 Registry 动态注册，内置精选插件会自动优先保留不被覆盖。

---

## 方式一：外部宿主零修改直接接入自定义运行时（推荐）

无需 fork 或修改 `@yitom/acp-client`，直接构造一个 `AcpRuntimePlugin`：

```typescript
import { AcpClient } from '@yitom/acp-client'
import {
  createBuiltinRuntimeRegistry,
  emptyAcpAuthPreflight,
  type AcpRuntimePlugin,
} from '@yitom/acp-client/plugin'

const ollamaPlugin: AcpRuntimePlugin = {
  id: 'ollama-acp',
  aliases: ['ollama'],
  manifest: {
    id: 'ollama-acp',
    name: 'Ollama',
    description: '本地 Ollama ACP 服务',
    command: 'ollama-acp',
    args: ['--stdio'],
    requiredEnvKeys: [],
    authHint: '本地模型，无需登录',
  },
  auth: {
    probeAuth: () => ({ ...emptyAcpAuthPreflight(), looksLoggedIn: true }),
  },
}

// 用法 A：直接传入单个客户端
const client = new AcpClient({
  runtime: ollamaPlugin,
  workspaceRoot: process.cwd(),
})

// 用法 B：创建独立注册表实例（不污染全局状态），供多个客户端共享
const registry = createBuiltinRuntimeRegistry([ollamaPlugin])
const client2 = new AcpClient({
  runtime: 'ollama', // 支持别名解析
  runtimeRegistry: registry,
  workspaceRoot: process.cwd(),
})
```

---

## 方式二：向 SDK 内置列表贡献新运行时（仅 2 步）

### 步骤 1：新建插件目录与文件

在 `src/adapters/driven/runtimes/<name>/index.ts` 新建自包含插件（禁止跨运行时互相 import；共用平台工具放 `runtimes/_shared/`）：

```typescript
// src/adapters/driven/runtimes/ollama/index.ts
import { emptyAcpAuthPreflight } from '../../../../domain/contracts'
import type { AcpRuntimePlugin } from '../../../../ports'
import { prepareCompatibilityResources } from '../../resources/runtime-bindings'

export const ollamaRuntimePlugin: AcpRuntimePlugin = {
  id: 'ollama-acp',
  manifest: {
    id: 'ollama-acp',
    name: 'Ollama',
    description: '启动本机 Ollama ACP 服务',
    authHint: '本地开源模型，无需登录',
    command: 'ollama-acp',
    args: ['--stdio'],
    requiredEnvKeys: [],
  },
  auth: {
    probeAuth: () => ({ ...emptyAcpAuthPreflight(), looksLoggedIn: true }),
  },
  resources: {
    capability: { entry: null, strategy: 'compatibility', configHome: null },
    prepareOverlay: async ({ directory }) =>
      prepareCompatibilityResources(directory, 'runtime-not-supported'),
  },
}
```

### 步骤 2：注册到 `BUILTIN_RUNTIME_PLUGINS`

在 [src/adapters/driven/runtimes/registry.ts](../src/adapters/driven/runtimes/registry.ts) 的 `BUILTIN_RUNTIME_PLUGINS` 数组中加入 `ollamaRuntimePlugin`（并在 `runtimes/index.ts` 导出）。

`BUILTIN_ACP_RUNTIMES`、`APP_RESOURCE_CAPABILITIES`、`NATIVE_ELIGIBLE_BRIDGE_VERSIONS` 与会话级隔离配置都会**自动从插件声明派生**，不需要再同步修改其他文件。

### 步骤 3：运行测试与架构边界检查

```bash
bun run test
```

`src/architecture-boundaries.test.ts` 会自动校验六边形层级依赖与插件间零耦合。

---

## 声明 Code Mode（PTC）支持

如果运行时能切换“工具呈现方式”（模型改写成代码、以 `tools.<name>()` 调用工具），在 `initialize` 的 `agentCapabilities._meta` 里声明可用值：

```json
{ "_meta": { "toolsMode": { "values": ["native", "ptc"] } } }
```

并在 `session/new`、`session/resume` 读取 `params._meta.toolsMode`（`"native"` 为默认，`"ptc"` 表示 code mode）。`@yitom/acp-client` 的 `supportsCodeMode` / `mergeSessionMeta` 会按声明协商，不需要硬编码运行时 id。
