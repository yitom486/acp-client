# 完整 API 参考文档 (API Reference)

本文档详细列出 `@yitom/acp-client` 导出的所有核心类、方法与类型定义。

## 0. 三级导出入口（Core / Plugin / Internal）

- `@yitom/acp-client`（Core API）：高稳定性主入口，提供 `AcpClient`、`AcpSessionHandle`、纯域契约/事件/能力/块辅助函数、`McpConnectionHealth`、`AcpMcpSessionRecovery` 以及只读内置运行时查询（`BUILTIN_ACP_RUNTIMES`、`DEFAULT_RUNTIME_REGISTRY`、`listAcpRuntimes`、`getAcpRuntime`）。
- `@yitom/acp-client/plugin`（Extension API）：面向插件作者与自定义 Port 集成方，额外导出 `createRuntimeRegistry`、`createBuiltinRuntimeRegistry`、`getRuntimePlugin`、`AcpClientEngine`、`createDefaultAcpPorts`、Port 接口与资源准备辅助工具。
- `@yitom/acp-client/internal`（Internal API）：底层 Node I/O 适配器、进程管理器、传输实现与各内置运行时插件模块，**不承诺次版本向后兼容**。

---

## 1. `AcpClient` 类

管理单个 Agent 连接及其生命周期的核心门面类。

### 构造函数

```typescript
const client = new AcpClient(options: AcpClientOptions)
```

#### `AcpClientOptions` 参数说明

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `workspaceRoot` | `string` | **是** | Agent 工作区根目录（绝对路径） |
| `runtime` | `string \| AcpRuntimeInfo \| AcpRuntimePlugin` | 否 | 运行时 ID、显式启动模板或完整插件。默认 ID 为 `'codex-acp'` |
| `runtimeRegistry` | `ReadonlyRuntimeRegistryPort` | 否 | 用于查找运行时和别名的注册表，默认使用内置注册表 |
| `clientInfo` | `{ name: string; version?: string }` | 否 | 客户端身份声明，默认 `{ name: 'acp-client', version: ACP_CLIENT_VERSION }` |
| `dataDir` | `string` | 否 | 本地凭据与配置持久化目录，缺省自动使用操作系统标准应用数据目录 |
| `proxy` | `Partial<AcpProxySettings>` | 否 | 代理配置 `{ enabled?: boolean; host?: string; port?: number }`（与持久化配置合并并作用于子进程环境） |
| `env` | `NodeJS.ProcessEnv` | 否 | 注入给子进程的额外环境变量 |
| `requestTimeoutMs` | `number` | 否 | 控制面 RPC（`initialize` / `session/new` / `setConfigOption` 等）超时（毫秒，默认 `120_000`） |
| `promptIdleTimeoutMs` | `number` | 否 | `session/prompt` 原生静默超时（毫秒，收到事件/FS/终端活动自动重置，等待人工审批期间暂停；默认 `300_000`，`0` 禁用） |
| `promptMaxDurationMs` | `number` | 否 | `session/prompt` 硬性最大总时长上限（毫秒，默认 `0` 表示不限制总时长） |
| `quotaCacheTtlMs` | `number` | 否 | 配额缓存有效期（毫秒，默认 `30_000`） |
| `maxReadBytes` | `number` | 否 | `fs/read_text_file` 单次最大读取字节上限（默认 `2MB`；流式定长截断，不预读整文件） |
| `terminalOutputByteLimit` | `number` | 否 | 内置终端输出缓冲区上限（字节，默认 `1MB`） |
| `terminalEnv` | `HostTerminalEnvOptions` | 否 | 内置宿主终端的子进程环境变量策略（`policy?: 'inherit' \| 'minimal'`、`allowedEnvKeys`、`blockedEnvKeys`、`envFilter`）；Sidecar `client/connect` 支持 `policy` / `allowedEnvKeys` / `blockedEnvKeys` |
| `hostCapabilities` | `AcpHostCapabilities` | 否 | 宿主能力开关（`readTextFile`、`writeTextFile`、`terminal`、`elicitation`） |
| `resources` | `{ directory: string; attachSkillsMcp?: boolean; configurationScope?: 'overlay' \| 'session' }` | 否 | 应用资源目录（单目录接口）：含 `AGENTS.md` 与 `skills/<name>/SKILL.md`。提供即走原生资源准备（读取/合并/注入/报告），缺席保持旧行为 |
| `callbacks` | `AcpClientCallbacks` | 否 | 事件与审批回调钩子（详见下文） |

### 实例属性

- `currentStatus`: `AcpConnectionStatus`
  - 当前状态值：`'disconnected' | 'connecting' | 'connected' | 'awaiting_auth' | 'error'`
- `isConnected`: `boolean`
  - 是否已成功建连且持有就绪的 RPC 客户端
- `agent` 的类型为 `unknown`。连接后返回传输适配器提供的原生上下文或 RPC 端点，断开时返回 `null`。
- `runtimePlugin` 返回客户端选用的 `AcpRuntimePlugin`。
- `capabilities: AcpAgentCapabilities`：当前连接解析后的能力矩阵（结合插件静态声明上限与 `initialize` 握手结果，遵循“只窄化、不放宽”原则，含 `steering`、`compaction`、`compactionInstructions`、`fork`、`rewind`、`imagePrompts`、`approvalEnforcement` 及会话生命周期能力）。

### 核心方法

#### `connect(): Promise<Result<{ status: AcpConnectionStatus; init: AgentInitializeResponse }, AppError>>`
启动 Agent 后台进程、初始化 Stdio 通道并完成 Initialize 握手。

#### `createSession(options?): Promise<Result<AcpSessionHandle, AppError>>`
开启一个新会话或恢复已有会话。
- `options.resumeSessionId?: string | null`：尝试恢复的会话 ID
- `options.restorePolicy?: 'restore-or-create' | 'restore-only'`：恢复策略（默认 `'restore-or-create'`）
- `options.mcpServers?: unknown[]`：挂载的 MCP 服务器列表
- `options.mcpHealth?: AcpMcpHealthMonitor`：MCP 工具连接健康监测器
- `options.trustedMcpTools?: AcpTrustedMcpRule[]`：会话级受信任 MCP 工具的客户端侧免确认白名单（仅匹配当前会话 `mcpServers` 中已注册 server 的结构化 `toolCall.name`，且仅自动回复一次性 `allow_once`，不跳过其他工具/命令的权限弹窗）
- `options.codeMode?: 'on' | 'off'`：会话级 Code Mode（PTC），见下
- `options.suppressReplayUpdates?: boolean`：是否在 `session/load` 历史恢复期间丢弃该会话的历史 `session/update` 通知（默认 `false`，此时历史事件会标记 `isReplay: true` 正常发出）

#### 会话级 Code Mode（PTC）

ACP 没有“工具呈现方式”的标准字段。支持的 Agent 在 `initialize` 里声明：

```json
{ "agentCapabilities": { "_meta": { "toolsMode": { "values": ["native", "ptc"] } } } }
```

客户端用 `createSession({ codeMode: 'on' })` 选择 `ptc`，SDK 会在 `session/new`、`session/load`、`session/resume` 的 `_meta` 里带上 `{ "toolsMode": "ptc" }`（与资源 meta 合并，冲突时以 code mode 为准）。Agent 收到后只向模型下发 `run_code`，并把该会话可见的全部工具——包括 `mcpServers` 挂载的 MCP 工具——渲染成 `tools.<name>(...)` 的 SDK 声明。

- **能力优先**：`supportsCodeMode(agentCapabilities)` 只读声明；没有声明就没有 code mode，不按运行时 id 猜测。
- **不支持就忽略**：未声明的运行时不会收到该 `_meta`，也不会看到“勾了却没生效”的开关；想新增支持，按 `docs/adding-an-agent.md` 的“声明 code mode”一节接入。

#### `authenticate(methodId: string): Promise<Result<void, AppError>>`

对当前连接调用 ACP `authenticate`，`methodId` 来自 `connect().value.init.authMethods`。由宿主呈现登录选项并在用户选择后调用。若 `createSession` 或 `promptSession` 返回 `UNAUTHORIZED`，完成认证后重试原请求。Sidecar 对应 `client/authenticate`，参数为 `{ methodId }`。

Antigravity CLI 使用运行时 `antigravity-cli`。终端登录可执行 `agy acp --login`，随后重新连接以使用 CLI 保存的凭据。

#### `logout(): Promise<Result<void, AppError>>`

对当前连接调用 ACP `logout`。Agent 未实现该方法时返回 `ACP_UNSUPPORTED`（`rpcCode: -32601`）。Sidecar 对应 `client/logout`。

#### `disconnect(reason?: string): Promise<void>`
断开当前连接，释放 Stdio 管道并安全杀死后台进程（清理进程树，避免孤儿进程）。

#### `resourceReport: AppResourceReport | null`
当前连接的应用资源加载报告（规则/技能分开记录，无 resources 入口时为 null）。

---

## 2. `AcpSessionHandle` 类

代表一个已建立的对话会话。

### 属性

- `resourceReport?: AppResourceReport | null`
  - 建会话时刻的资源加载报告快照（规则/技能分开记录）。

### 方法

#### `prompt(text: string, options?: AcpPromptOptions): Promise<Result<unknown, AppError>>`
向当前会话发送提示词或用户输入。默认启用基于活动的静默超时（`idleTimeoutMs` 默认 `300_000`，持续收到 `session/update`、FS 读写、终端输出会自动重置，等待用户审批或表单提问期间暂停；仅超静默上限返回 `ACP_TIMEOUT`）。若显式传入旧参数 `timeoutMs`（且未传 `idleTimeoutMs`），仍按硬性总时长上限兼容执行。
- `options.images?: Array<{ mimeType: string; data: string }>`：向后兼容的图片快捷入口。
- 发送音频前可读取 `session.capabilities.audioPromptSupport`，切换模型后重新读取。`supported` 表示已声明支持，`unknown` 表示缺少声明，仍可显式发送音频。旧字段 `audioPrompts` 为 false 时应结合新字段判断。
- `unsupported` 表示模型或配置明确不支持，`transport-unavailable` 表示当前适配器无法转发音频块。这两种情况下，`prompt` 和 `steer` 可用 `options.audioFallbackText` 在首个音频位置插入一次调用方提供的整段转写，省略所有音频块。未提供有效转写则返回 `ACP_UNSUPPORTED`。SDK 不会自动转写或重发请求。MCP 工具返回的音频独立处理。
- `options.blocks?: AcpPromptContentBlock[]`：完整 ACP v1 `ContentBlock` 数组，支持 `text`、`image`、`audio`、`resource_link` 与 `resource`（内嵌文本或 base64 二进制）。当 `text` 为空字符串且提供了 `blocks` 或 `images` 时，不会额外插入空文本块。

#### `setConfigOption(configId: string, value: string | boolean): Promise<Result<unknown, AppError>>`
动态修改会话配置项（如切换底层模型 `model`、模式 `mode` 等）。

#### `setMode(modeId: string): Promise<Result<unknown, AppError>>`
调用 ACP `session/set_mode` 切换会话模式（与 `client.setSessionMode(sessionId, modeId)` 等价）。Sidecar 对应 `session/set_mode`。会话建连时 Agent 上报的 `modes`（`currentModeId`、`availableModes`）可通过 `session.modes` 读取。

#### `setPermissionMode(mode: AcpPermissionMode): Result<void, AppError>`

用 `client.createSession({ permissionMode: 'auto' })` 开启自动审批。会话中可调用 `session.setPermissionMode('manual')` 或 `client.setSessionPermissionMode(sessionId, 'manual')`。Sidecar 对应 `session/open` 的 `permissionMode` 和 `session/set_permission_mode` 的 `{ sessionId, permissionMode }`。

- `manual` 为默认值，普通请求交给宿主。单独配置的 MCP 白名单仍生效，清空请用 `setTrustedMcpTools([])`。
- `session` 将用户批准的结构化工具请求保存在当前会话内存中。除调用 ID 外，工具名、输入、选项等必须完全一致。最多记住 128 条，每条最多 4096 字符。缺少工具名或参数时仍需确认。
- `auto` 会在运行中的会话里自动批准普通工具请求，包括执行命令和修改文件。仅在可信工作区开启。不会替你回答问题、确认安全警告或选择永久授权。没有唯一的 `allow_once` 选项时转交宿主，未设置回调则取消。

重新设置模式会清空记忆。新开、恢复、分叉的会话默认使用 `manual`，模式切换不追溯已发出的请求。该设置不更改 Agent 原生模式、沙箱或系统权限。

#### `setTrustedMcpTools(rules: AcpTrustedMcpRule[]): Result<void, AppError>`
动态更新当前会话的受信任 MCP 工具白名单（与 `client.setSessionTrustedMcpTools(sessionId, rules)` 等价），即时生效，无需重启 Agent 进程。Sidecar 对应 `session/set_trusted_mcp_tools`。

#### `steer(text: string, options?: AcpSteerOptions): Promise<Result<unknown, AppError>>`
在当前轮次运行中注入纠偏/追问指令（需 `client.capabilities.steering === 'inject'`，如 `codex-native` 的 `turn/steer`、`claude-native` 流式 `user` 注入、`pi-native` 的 `steer`；不支持时返回 `ACP_UNSUPPORTED`）。Sidecar 对应 `session/steer`。

#### `fork(options?: AcpForkSessionOptions): Promise<Result<AcpSessionHandle, AppError>>`
基于当前会话分叉出独立的新会话句柄。Codex 可传 `lastTurnId` 保留该轮，或传 `beforeTurnId` 在该轮之前分叉。Claude SDK 支持 `upToMessageId`。Sidecar 对应 `session/fork`。

#### `rewind(options?: AcpRewindSessionOptions): Promise<Result<unknown, AppError>>`
回退历史轮次或文件检查点（需 `client.capabilities.rewind === true`）。Codex 优先使用 `thread/revert`，可传 `beforeTurnId` 或 `numTurns`，旧版本按轮数回退可使用 `thread/rollback`。Claude SDK 使用 `rewindFiles()`，可把 `prompt()` 返回的 `userMessageId` 用作文件检查点。`dryRun` 可预览操作。Sidecar 对应 `session/rewind`。

#### `compact(options?: AcpCompactSessionOptions): Promise<Result<unknown, AppError>>`
触发主动上下文压缩，支持在具备 `compactionInstructions` 能力时传入 `instructions`（如 `codex-native`、`claude-native`、`pi-native`）。Sidecar 对应 `session/compact`。

---

## 3. 回调接口 `AcpClientCallbacks`

用于完全解耦宿主与界面的事件驱动接口：

```typescript
export interface AcpClientCallbacks {
  /** 权限审批回调：当 Agent 尝试调用工具或执行敏感操作时触发 */
  onPermissionRequest?: (payload: {
    sessionId?: string
    toolCall?: { id?: string; title?: string; kind?: string }
    params: Record<string, unknown>
    signal: AbortSignal
    /** 运行时方言归一化后的请求语义（默认 `'permission'`，伪装提问为 `'question'`） */
    kind?: 'permission' | 'question' | 'elicitation'
    /** 为 true 时不可被任何自动审批规则（含 trustedMcpTools）放行，必须弹窗由用户确认 */
    nonAutoApprovable?: boolean
    /** 从厂商私有元数据提取的安全提醒（如 `agy.security.warning`） */
    securityWarning?: { title?: string; message?: string }
  }) => Promise<{ outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }>
  // 展示 params.options，返回用户选择的 optionId。signal 中止时关闭审批界面。
  // Sidecar `permission/request` 请求同步透传 `kind`、`nonAutoApprovable` 与 `securityWarning` 可选字段。

  /** 交互式表单 / URL 提问回调（ACP `elicitation/create`） */
  onElicitationRequest?: (payload: {
    sessionId?: string
    requestId?: string | number
    mode: string
    message: string
    params: Record<string, unknown>
    signal: AbortSignal
  }) => Promise<AcpElicitationResponse>

  /** 异步 URL 提问完成通知（ACP `elicitation/complete`） */
  onElicitationComplete?: (params: { elicitationId: string; _meta?: Record<string, unknown> | null }) => void

  /** 会话状态与内容流式更新 */
  onSessionUpdate?: (params: Record<string, unknown>) => void

  /** 连接状态机变化通知 */
  onStatusChange?: (status: AcpConnectionStatus, detail?: string) => void

  /** Agent 进程 stderr 输出（用于实时调试排错） */
  onStderrLine?: (line: string) => void

  /** 日志打印 */
  onLog?: (level: 'info' | 'warn' | 'error', message: string, meta?: unknown) => void
}
```

---

## 4. 运行时插件与注册表

主入口 `@yitom/acp-client` 导出只读查询门面；插件开发与注册表创建接口位于 `@yitom/acp-client/plugin`：

- `DEFAULT_RUNTIME_REGISTRY`、`BUILTIN_ACP_RUNTIMES`、`listAcpRuntimes(registry?)`、`getAcpRuntime(runtimeId, registry?)`（主入口可用）：只读列出与查询内置运行时启动模板；每个内置 `AcpRuntimeInfo` 均声明 `supportTier`（`'tier1-verified' | 'tier2-contract' | 'experimental'`）与可选 `verifiedVersions`。
- `getRuntimePlugin(runtimeId, registry?)`（`@yitom/acp-client/plugin`）：按 ID 或别名解析插件。未知 ID 会返回通用插件。
- `createRuntimeRegistry(plugins?)` / `createBuiltinRuntimeRegistry(extraPlugins?)`（`@yitom/acp-client/plugin`）：创建独立的可注册实例，也可调用 `DEFAULT_RUNTIME_REGISTRY.clone()` 获取可变副本。

### 内置原生运行时

- `codex-native`（别名 `codex-app-server`）直连本机 `codex app-server`。使用 `requestAgent()` 调用 App Server 原始方法，例如 `thread/goal/get`、`thread/goal/set`、`thread/goal/clear`、`review/start` 和 `mcpServerStatus/list`。需要 OAuth 时，宿主可以用 `account/login/start` 发起流程，并监听 `account/login/completed`。
- `claude-native` 直接使用本机 Claude CLI 的 `stream-json` 协议。原生控制方法通过 `requestAgent('control/<subtype>', params)` 调用。
- `claude-sdk` 使用官方 Claude Agent SDK。只在需要该运行时时执行 `npm install @anthropic-ai/claude-agent-sdk@^0.3.330`，然后设置 `runtime: 'claude-sdk'`。它是可选 peer，核心包的构建产物不包含 SDK。每个会话由独立的 SDK Query 管理。
- `pi-native`（别名 `pi`）直连本机 `pi --mode rpc`，可透传 `pi/*` 命令。
  - Pi 1.8.0 已验证。内置运行时加载临时扩展，握手检测到扩展后支持 `codeMode: "on"`，通过 Pi 原生 codemode 调用会话传入的 stdio MCP 工具。普通模式直接暴露工具。不会改写 Pi 用户配置，用户原有扩展和工具仍按 Pi 设置生效，避免与已有 MCP 服务重名。
  - 同一连接同时只有一个活动会话。再次创建会话将启动 Pi 新会话，旧句柄不再可用。并发任务使用独立客户端。会话授权仅通过私有临时文件传递，应用后删除。模型支持图片不代表可以直接接收视频。

原生运行时可通过 `createSession({ nativeOptions })` 接收厂商的启动选项。Codex 使用 App Server 的线程选项，例如 `dynamicTools`。Claude SDK 使用 `query()` 的选项，例如 `model`、`hooks` 和 `outputFormat`。函数和进程内 MCP 工具使用 JavaScript SDK 入口传入。

`callbacks.onNativeNotification` 接收原生通知，`callbacks.onNativeRequest` 可回答额外的服务端请求，例如 Codex 的 `item/tool/call`。Codex 的常规审批和 MCP 表单仍走现有的审批与 elicitation 回调。Sidecar 的 `client/connect` 可用 `nativeNotifications: true` 和 `nativeRequests: true` 启用这两条通道。收到 `agent/native_request` 后，用 `agent/respond` 提交 `{ requestId, result }`。

Sidecar 的 `agent/request` 默认给未提供参数的请求传空对象。需要省略原生 JSON-RPC 的 `params` 字段时，传 `omitParams: true`。

Claude SDK 的会话级原生命令通过 `requestAgent()` 调用并传入 `sessionId`。命令包括 `claude/mcp/status`、`claude/mcp/reconnect`、`claude/mcp/toggle`、`claude/mcp/set`、`claude/task/stop`、`claude/account/read`、`claude/session/rename` 和 `claude/session/tag`。每个客户端独立指定 `CLAUDE_CONFIG_DIR` 时，SDK 分叉、重命名或打标签需要同时提供 `nativeOptions.sessionStore`。

通过 `createSession({ mcpServers })` 提供给 Claude SDK 的 MCP 配置会在建会话时生效。同一连接恢复已有会话时，SDK 会重新应用这批配置并重连已存在的服务器。这批配置也会带到按消息分叉的新会话。

### 宿主侧 Agent 消息

Node 宿主可以显式导入 `@yitom/acp-client/messaging`，给已打开的会话分配地址。为每个收件会话提供独立的串行队列，适合让一个 Agent 把工作交给另一个 Agent。

```ts
import { AcpAgentMessenger } from '@yitom/acp-client/messaging'

const messenger = new AcpAgentMessenger()
const unregister = messenger.register('claude-reviewer', claudeSession)
const receipt = messenger.send({
  requestId: 'review-42',
  from: 'codex',
  to: 'claude-reviewer',
  text: '审查这次会话恢复改动，返回发现的问题。',
})
const result = await messenger.wait(receipt.requestId, { timeoutMs: 30_000 })
if (result.status === 'completed') console.log(result.text)
unregister()
```

回执表示消息已进入宿主队列。`wait()` 还可能返回确定失败、投递未确认、等待超时或调用方取消等待。停止等待后，可继续用同一 ID 查询。同一实例保留回执期间，相同 ID 和内容重复发送会拿到原回执。进程重启会丢失队列和回执。

宿主负责注册对象的权限及会话生命周期。为了正确关联流式回复，交给消息模块的会话应由该模块独占发送入口。可以在回执结束且无需继续去重时调用 `forget()` 释放它。

### 官方 ACP Registry 动态生态与探活（`@yitom/acp-client/plugin`）

- `HttpAcpRegistryCatalog`：拉取官方 ACP Registry（`registry.json`），带内存 TTL、磁盘缓存与离线降级；
- `NodeManagedRuntimeInstaller`：可选托管安装器（`binary` 下载含 SHA-256 校验与符号链接防逃逸，`npx`/`uvx` 透传），在 `resolveLocalOrManagedCommand` 中始终保持**本机已安装命令优先**；
- `createPluginFromRegistryAgent` / `registerRegistryAgents` 将官方 Registry 条目批量注册到独立 `RuntimeRegistry`，默认保留已注册的插件，并按 ID 挂载 `BUILTIN_REGISTRY_DIALECTS` 中的方言和错误分类器。Kilo 和 MiMo Code 复用 OpenCode 方言，并使用各自的 question-tool 环境开关。
- `resolveRegistryDialectBundle(agentId)`：按官方 Registry ID 或别名查询内置方言包；
- `BinaryCompatibilityProbe`：基于二进制 `size:mtimeMs` 指纹与一次性临时目录执行无副作用 `initialize` 兼容性探活并持久化缓存。

### 从 0.1.x 迁移

通过内置 ID 构造 `AcpClient` 的调用可以直接沿用。原先使用 `getAcpRuntimeAdapter` 的调用改为 `getRuntimePlugin`，并通过插件的能力对象访问对应方法。

| 0.1.x 适配器 | 0.2.x 插件 |
| --- | --- |
| `probeAuth`、`orderAuthMethods` | `auth?.probeAuth`、`auth?.orderAuthMethods` |
| `resolveSpawnCommand`、`resolveSpawnBlocker` | `spawn?.resolveCommand`、`spawn?.resolveBlocker` |
| `prepareAppResources`、`appResourceSessionMeta` | `resources?.prepareOverlay`、`resources?.sessionMeta` |
| `probeQuota` | `quota?.probeQuota` |

单个客户端可以直接把插件传给 `runtime`。多个客户端可以用 `createBuiltinRuntimeRegistry([myPlugin])` 创建注册表并通过 `runtimeRegistry` 注入，再用运行时 ID 或别名选择插件。完整示例见 [新增 Agent 运行时插件](./adding-an-agent.md)。

---

## 5. 应用资源目录（单目录接口）

宿主只传一个目录，SDK 负责读取、合并、注入与报告：

```typescript
const client = new AcpClient({
  runtime: 'codex-acp',
  workspaceRoot: '/path/to/work',
  resources: { directory: '/path/to/agent-config' },
})
```

目录约定：`AGENTS.md`（宿主常驻规则，主动读取）与 `skills/<name>/SKILL.md`
（按需技能，发现与正文分别记录）。工作目录保持不变；用户全局配置、
认证、HOME/CODEX_HOME/用户 cwd 一律不动；安装目录不加入可写根。

- 配置准备（codex）：使用最终 spawn 环境合并 CODEX_CONFIG；尚无有效磁盘配置查询入口，存在 config.toml/项目配置时不覆盖用户规则，返回 effective-config-not-verified。隔离供应商配置仅支持简单 TOML 合并；复杂内容保留原文件。
- 版本：Codex 2.2.2、OpenCode 1.18.35、Claude ACP 0.91.0 使用各自已核对的原生接口。OpenCode 同时探测实际启动命令的 --version，未命中不注入原生配置；Claude 的版本依据官方源码契约和 mock 链路，尚未完成真实桥/模型抽检。未知版本继续兼容。
- 自动兼容引导：无安全原生入口（未支持运行时、合并失败、未知版本、恢复未确认）时，SDK 在必要会话首轮自动前置同源兼容块（稳定 `<acp-compat-context>` 标记，如实记为 compatibility/user-context，不宣称 system/developer 优先级），之后不再重复；取消/失败不重置，已知已送达的同会话恢复不重复，新客户端恢复按新代次有界附带一次。原生已交付的会话不双发。
- 连接隔离：AcpClient 实例拥有独立进程作用域，不跨客户端共享 stdio。已连接时 connect 幂等；活动 prompt 期间拒绝重连，不取消回答。低层进程工具保留显式 scope/context/tag 查询，null 标签也严格匹配。
- 报告：client.resourceReport 表示当前连接的准备/握手事实；rulesPrepared 是环境已准备，连接级 rulesApplied 恒为 false（应用与否按会话判定）。session.resourceReport 只对已准备、版本已核对且成功新建的会话标 rulesApplied；恢复会话暂不确认；新增 skillsExposed（mcp-exposed/none）表示 Agent 是否接受携带技能 MCP 描述符的会话请求；不证明工具进程或模型读取成功，裸调降级后为 none。disconnect 清除客户端报告。这里的 applied 指配置传递，不代表模型遵从。
- 技能：skillsFound 是 SDK 扫描并读到正文的技能名（含 frontmatter 名称/描述解析）；skillsApplied 仍为 false（原生运行时扫描未实现，不冒充）。技能正文经 SDK 通用只读 MCP 服务（`app_list_skills`/`app_read_skill`，随包 `dist/app-skills-mcp-serve.cjs`，无写入无执行，越界拒绝）供给；建会话时自动并入 MCP 列表（调用方同名服务优先保留），`skillsExposed: mcp-exposed` 仅表示会话请求携带该描述符并被接受。实际被模型读取的证据见 Runner stderr 日志与测试断言，报告不混报。
- resources.directory 必须是本机绝对路径；目录是资源输入，不改变 cwd/HOME/CODEX_HOME，不加入可写根。`attachSkillsMcp: false` 可关闭技能 MCP 自动挂载。

示例见 `examples/app-resources-demo.ts`（纯 Node，无 Electron；默认仅扫描，`--mock-agent` 走完整 connect/createSession/prompt 离线验收，`--real` 走真实 Agent 需本机登录）。构建产物验收见 `scripts/smoke-dist-resources.mjs`（dist ESM/CJS/MCP 三入口）。

### 支持矩阵（实测为准）

| 场景 | 状态 | 证据 |
| :--- | :--- | :--- |
| codex 新会话 + 版本 2.2.2 + 无用户磁盘配置 | native（CODEX_CONFIG 注入） | mock peer 见进程 env 含规则；真实桥 initialize 2.2.2 |
| codex 有磁盘用户配置 / 未知版本 / 其他运行时 / 恢复会话 | compatibility 自动引导（首轮一次） | mock peer prompt 标记断言；真实会话报告 reason |
| 技能目录/正文 | SDK 扫描 + MCP 供给（`app-skills`） | 真实 stdio 子进程 list→read；修改跟随版本 |
| 真实模型收到 SDK 下发规则 | 1 次抽检通过（见计划记录） | 真实 codex + 真实模型回复含仅存在于规则块的哨兵词 |
| OpenCode 1.18.35 | native overlay + 原生 skill + MCP 工具通过 | 实际命令 --version 门；真实 ACP + 本地 mock 模型，规则在 system、零兼容块；两轮 MCP list/read，第三轮原生 skill 读取随机正文 |
| OpenCode 2.0.6 | initialize/new 通过；完整工具链未通过验收 | 隔离测试配置的本地模型未进入 ACP 可选列表，发送前停止；不外推 1.x 结果 |
| WSL/SSH、压缩后保留、多窗口隔离 | 未验 | compatibility 兜底 |

OpenCode 可复跑验收：`bun scripts/smoke-opencode-resources.mjs <absolute-opencode-executable>`。先构建 SDK；已验证 1.18.35。脚本创建独立临时配置与 HTTP 模型端点，只有明确选择本地模型后才发送，不使用真实 API Key；模型回放、ACP/SDK/MCP/文件读取真实。2.x 不满足本地模型前置条件时以非零退出，不算通过。

### 原生配置与 ACP 的边界（2026-10-15）

ACP 的 cwd/MCP/能力协商不等于统一 Agent 配置 HOME，也没有通用 systemPrompt 参数。宿主依旧只传 resources.directory；SDK 负责运行时差异。APP_RESOURCE_CAPABILITIES 可查询全部内置运行时的策略及已知配置目录入口；configHome 仅为信息，不表示 SDK 会重定向它，更不保证规则/技能随其自动迁移。

- Codex：保留已有 CODEX_CONFIG 合并与未知有效磁盘配置回退策略。
- OpenCode 1.18.35：OPENCODE_CONFIG_CONTENT 合并 instructions（AGENTS.md 绝对路径）与 skills.paths，保留已有 instructions、skills 字段、模型、MCP 等配置；不改 OPENCODE_CONFIG_DIR 或登录存储。无效配置明确兼容，不覆盖。
- Claude ACP 0.91.0：用官方桥 _meta.systemPrompt 的 claude_code preset + append 传递规则；_meta.claudeCode.options.plugins 引用资源目录的 skills/ 标准插件布局。规则属于原生追加通道，不替换内置提示。new/resume/load 对称携带；拒绝扩展时先去掉扩展重试，保留调用方 MCP；SDK 回到首轮规则兼容。此 _meta 是 Claude 桥扩展，不是 ACP 通用字段。未通过真实 Claude 模型验收，不能把 mock 结果当真实发现。
- Gemini：声明配置 HOME 会迁移状态/认证的风险，未实测安全叠加入口前兼容；不擅自用 GEMINI_SYSTEM_MD 替换整个默认 system prompt。
- Cursor：CURSOR_CONFIG_DIR 能改 CLI 配置位置，但尚不能证明能让独立目录的规则/技能自动发现，兼容原因单独报告。
- Copilot：官方额外规则目录入口 COPILOT_CUSTOM_INSTRUCTIONS_DIRS 已识别，尚未完成适配/真实验证，仍兼容；不改 COPILOT_HOME。
- agy、DeepSeek、OpenCode v2：缺少已验证的安全原生入口，继续兼容 + 技能 MCP；不臆造环境变量。agy 本机 CLI --help 有 --add-dir，但没有配置根或临时插件目录参数。

所有 prepareAppResources 均已接到内置适配器；兼容模式也返回规则字节、技能目录、摘要及具体原因。任何原生模式的 rulesApplied 只证明配置传递事实，不证明模型遵从；skillsApplied 暂保持 false，不充当运行时技能读取计数器。源文件为空/未知版本/扩展拒绝可回到统一规则及 MCP 通道。认证 HOME、用户全局文件和工作目录不变。

官方接口依据：
- https://dev.opencode.ai/docs/config#custom-directory
- https://github.com/agentclientprotocol/claude-agent-acp/blob/main/src/acp-agent.ts
- https://code.claude.com/docs/en/plugins-reference
- https://geminicli.com/docs/reference/configuration/
- https://cursor.com/docs/cli/reference/configuration
- https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-custom-instructions

### 会话专属原生配置根（2026-10-16）

显式启用，旧调用缺省 overlay 保持兼容：

```typescript
const client = new AcpClient({
  runtime: 'claude',
  workspaceRoot,
  resources: { directory: applicationResources, configurationScope: 'session' },
})
```

安装目录或应用资源目录提供 AGENTS.md 与纯文档 skills。SDK 为每个 AcpClient 连接生成随机、独占的临时配置根；不把安装目录变成 cwd，也不更改进程父环境、用户环境变量/注册表/全局配置文件。多个 ACP session 若由同一个 AcpClient 连接承载，会共享这个连接的配置快照；不同客户端/重连使用不同目录。configurationScope 拼错会报错，不静默使用全局配置。

| Runtime | 仅传给子进程的配置根 | 规则文件/边界 |
|---|---|---|
| Codex | CODEX_HOME | AGENTS.md；原生目录契约，隔离模式真实模型未验 |
| Claude | CLAUDE_CONFIG_DIR | CLAUDE.md + skills；隔离模式不再另传 systemPrompt/plugin 扩展；SDK+mock 进程隔离及清理已验，真实 Claude 模型未验 |
| Gemini | GEMINI_CLI_HOME | 在该根内生成 .gemini/GEMINI.md 与 .gemini/skills |
| Copilot | COPILOT_HOME + 专属 instructions/skills 路径 | copilot-instructions.md、AGENTS.md；不使用平台路径分隔符拼其逗号分隔变量 |
| OpenCode 1.x | 专属 XDG_CONFIG/DATA/CACHE/STATE_HOME + OPENCODE_CONFIG_DIR | opencode/AGENTS.md、skills、opencode.json；真实 1.18.35 ACP + mock 模型通过 |
| OpenCode v2 | 专属 XDG_CONFIG/DATA/CACHE/STATE_HOME | v2 格式 opencode.json（skills 数组）；目录布局已验，真实完整模型链仍未验 |
| Cursor | CURSOR_CONFIG_DIR | 只确认 CLI 配置根；规则独立根发现未确认，仍需兼容规则+技能 MCP，不能称完全原生规则 |
| agy / DeepSeek / 未知 | 不臆造变量 | 显式 session 模式拒绝启动；缺省 overlay 原有兼容路径保留 |

配置根中只写 SDK 生成的规则、配置和纯 Markdown 技能副本；拒绝技能符号链接/越界，不复制用户 auth.json、OAuth token、用户全局设置或非 Markdown 文件。配置根替换可能使文件式登录态不可见；已有环境凭据正常透传，其他认证需要运行时在自己的隔离环境中完成。重连生成新根，因此不承诺沿用上次临时根里的历史或认证；用户原有登录环境在原位置保留，不能把原路径的登录探针当作隔离子进程已登录证据。

已按原生规则文件布局配置的隔离模式不再附带用户规则前缀，但 configurationScope/configurationDirectory/configurationRulesFile 只报告文件与绑定，rulesApplied 不因目录存在而置 true；真实运行时读入需独立验收。Cursor 保留明确兼容。管理员策略、项目规则、系统钥匙串依然由各 CLI 自己决定；配置目录重定向不是文件系统安全沙箱。

正常 disconnect、握手失败均停止子进程再有界重试清理。无法删除时报告保留路径，不静默冒称已清理；应用被强杀/断电可能留下临时文件，但未修改父环境或全局注册，外部 CLI 不会自动指向该随机目录。SDK 不替宿主自动调用 disconnect，应用退出需完成现有 disconnect 生命周期。

复跑：`bun scripts/smoke-opencode-resources.mjs <opencode-1.x-path> --session-config`。真实 ACP/本地 mock 模型验证 system 规则、零兼容前缀、MCP 与原生 skill，并检查断开后临时配置根已删除。默认不带参数继续验证原有 overlay 路径。

Antigravity bridge 0.1.24 / 0.1.25 / 0.1.26 supports `resources.directory` through `_meta.appResources.directory` and private temporary additional workspaces. Rules and Skills are session-scoped, without changing cwd or global authentication. Unknown bridge versions retain compatibility delivery. Orderly close/delete/shutdown remove bridge-owned resources; forced termination cannot guarantee cleanup.

## 会话管理与事件

`client.listSessions({ cwd, cursor })` 返回 `{ sessions, nextCursor }`。`cwd` 可选，传入时使用绝对路径。把 `nextCursor` 作为下一次的 `cursor`，直到 `nextCursor === null`。`client.closeSession(sessionId)` 关闭会话，`client.deleteSession(sessionId)` 删除 Agent 端的会话记录。也可以使用 `session.close()` 和 `session.delete()`。这些操作以 `initialize` 中的会话能力为准，缺少对应能力时返回 `ACP_UNSUPPORTED`。关闭或删除成功后，SDK 清理对应的本地会话状态。

从历史记录继续时，可以要求恢复同一个会话：

```ts
const opened = await client.createSession({
  resumeSessionId: savedSessionId,
  restorePolicy: 'restore-only',
})

if (!opened.ok) {
  console.log(opened.error.code, opened.error.nextAction, opened.error.restoreAttempts)
} else {
  const { openReport } = opened.value
  console.log(openReport.sessionId, openReport.restoreMethod, openReport.mcpStatus)
}
```

默认的 `restore-or-create` 保留恢复失败后创建新会话的行为。`openReport` 提供请求和最终会话 ID、恢复方式、原会话是否恢复、已尝试的恢复方式，以及 `mcpStatus`。`accepted` 表示成功的 ACP 请求携带了 MCP 描述符。工具发现和执行状态由 MCP 健康监测提供。`restore-only` 尝试失败时返回 `ACP_SESSION_RESTORE_FAILED`、`requestedSessionId` 和 `restoreAttempts`，由宿主决定是否开启新会话。

在客户端构造时设置 `callbacks.onSessionEvent` 可接收所有会话的事件，包括打开会话期间的更新。已知会话 ID 时，可用 `client.subscribeSession(sessionId, listener)` 或 `session.subscribe(listener)` 订阅。两种订阅都会返回取消函数。关闭、删除或断开时会释放相关订阅。

| 事件 `type` | 可读取的数据 |
| --- | --- |
| `message_delta` | `role`、`content`，文本消息还有 `text` |
| `tool_call` | `toolCallId`、`phase`，Agent 提供时还有 `status` 和 `title` |
| `config_options` | 归一化的 `options` |
| `provider_notice` | 结构化供应商通知（`kind`: `'quota' \| 'retry' \| 'info' \| 'warning' \| 'error'`、`message`） |
| `context_usage` | 上下文窗口用量（`usedTokens`、`maxTokens`、`inputTokens`、`outputTokens`、`cachedReadTokens`、`cachedWriteTokens`、`costUsd`；自动兼容标准 ACP `usage_update`、`PromptResponse.usage` 及原生协议上报） |
| `subagent_update` | 子 Agent 状态与摘要。OpenCode 和 Antigravity 的子会话通知还可携带 `parentAgentId`、`childUpdate`、`started` 或 `tokens`。事件通过根会话的订阅交付，子会话的文本和工具事件保留在 `childUpdate` 中。 |
| `plan_proposed` | Cursor 或 Grok 提议的计划，文本可通过 `text` 读取。 |
| `thread_goal` | Codex 线程目标的 `state` 和可用时的 `goal`。 |
| `update` | `updateType` 和原始更新，适用于其他 ACP 更新与扩展 |
| `prompt_finished` | Agent 返回的 `stopReason` 和响应 |
| `prompt_failed` | SDK 的结构化 `error` |

通知保留 `raw` 原始数据，现有 `onSessionUpdate` 回调也可继续使用。通过 `session/load` 恢复历史会话期间到达的 `session/update` 事件（`message_delta`、`tool_call`、`config_options`、`update`）默认会附带 `isReplay: true`（实时流不包含该字段）；若希望在加载时丢弃历史回放，可在 `createSession({ suppressReplayUpdates: true })`（Sidecar `session/open` 同名参数）开启抑制。断开连接时，在途 prompt 的结果可以返回 `CANCELLED`。错误保留 `code` 和 `message`，支持按 `stage` 和 `nextAction` 决定处理方式，Agent 返回数字错误码时可读取 `rpcCode`。`client.requestAgent(method, params)` 提供原始 RPC 转发。涉及会话状态的操作应使用对应的会话方法，让 SDK 同步维护本地状态。

### 多会话并发与事件一致性契约

- **会话并发**：同一个 `AcpClient` 连接允许同时维护多个会话、并发订阅事件并向不同 `sessionId` 发送 `prompt`，请求追踪（`inflightTrackers`）、命令缓存与配额缓存均按 `sessionId` 独立维护。
- **事件抑制与回放隔离**：`session/load` 的历史回放标记与 `AcpMcpSessionRecovery` 的更新抑制均按 `sessionId` 独立计数；A 会话执行恢复或加载历史时，不会吞掉或误标同一连接下正在运行的 B 会话的实时事件。
- **MCP 恢复并发边界**：同一连接下的 `AcpMcpSessionRecovery` 仍采用连接级串行恢复锁——某会话恢复期间会拒绝其他会话同时发起 MCP 恢复，且若同连接存在其他在途 `prompt` 会拒绝触发恢复（返回错误提示重试），以避免底层单路连接状态竞争。
- **订阅语义**：`subscribeSession` 为**纯实时推送**模型，取消订阅后不会在客户端缓冲区保存离线期间的实时事件；再次接入如需还原上下文，可通过 `createSession({ resumeSessionId, restorePolicy: 'restore-only' })` 触发恢复或 `session/load` 回放。

### 宿主提供的文件、终端与交互提问能力

> **信任边界声明**：`@yitom/acp-client` 是本地可信运行时管理 SDK，而非 OS/进程沙箱。FileSystem 与 Terminal 防护仅作用于 Agent 通过 ACP 协议发起的宿主回调，无法限制已启动 Agent 子进程自身的直接系统调用。

在 `AcpClient` 构造参数中设置 `hostCapabilities` 与 `terminalEnv`，例如对当前工作区只开放文本读取、关闭终端或收敛终端环境变量：

```ts
const client = new AcpClient({
  workspaceRoot,
  hostCapabilities: {
    readTextFile: true,
    writeTextFile: false,
    terminal: false,
    elicitation: { form: true, url: true },
  },
  terminalEnv: {
    policy: 'minimal',
    allowedEnvKeys: ['NODE_ENV'],
    blockedEnvKeys: ['OPENAI_API_KEY'],
  },
})
```

`readTextFile`、`writeTextFile`、`terminal` 省略时默认为 `true`。`elicitation.form` 在注册了 `callbacks.onElicitationRequest` 时默认启用（否则为 `false`）；`elicitation.url` 默认为 `false`，需显式开启。SDK 在 ACP 握手时声明配置，并拒绝 Agent 发来的已禁用宿主回调（返回 JSON-RPC `-32601`）。在启用读写与终端时，FS 读写会执行 `realpath` 解析以阻断工作区外符号链接/junction/悬空软链逃逸，读取按 `maxReadBytes` 分块流式截断；终端 `cwd` 同样做 `realpath` 校验，并按 `terminalEnv` 过滤继承的宿主环境变量。

## MCP 长会话恢复

### 公共客户端接入

`createSession` 新增可选 `mcpHealth: AcpMcpHealthMonitor`。由宿主掌握 MCP 连接的项目可以使用内置监测器：

```ts
import { AcpClient, McpConnectionHealth } from '@yitom/acp-client'

const health = new McpConnectionHealth()
const client = new AcpClient({ workspaceRoot: process.cwd() })
await client.connect()
const opened = await client.createSession({ mcpServers, mcpHealth: health })
// 在宿主 MCP 服务中：成功响应 tools/list 后 health.discovered(connectionKey)
// 同一连接关闭时：health.closed(connectionKey)
if (opened.ok) {
  await opened.value.prompt('继续读取')
  // 同时取消恢复等待及 Agent 的当前回答：
  // await opened.value.cancel()
}
```

`connectionKey` 是宿主的连接对象或稳定的对象标识；discovered 与 closed 必须使用同一对象。无效鉴权连接关闭不应调用 discovered。
也可实现 `AcpMcpHealthMonitor`：只读 discoveries / disconnects 计数、hasDiscoveredClient 与 waitForDiscovery(after, signal, timeoutMs)。
不提供监测器的调用方保持原有 prompt 路径；SDK 无法仅凭 ACP 会话连接状态知道 Agent 内部 MCP 是否仍挂载。

### 通用管理器

自管 ACP 接线的宿主使用 `AcpMcpSessionRecovery`：

- 每个独立连接 owner 创建一个管理器，注入 request、getCapabilities、isConnected；可提供 isBusy、onSuppressUpdates、onEvent 以及 requestTimeoutMs / discoveryTimeoutMs。
- 新建/加载/恢复成功后 register({ sessionId, cwd, mcpServers, sessionMeta, monitor })，保存描述符快照及当前断连序号。
- 每次真正发送 prompt 前 await ensureReady(sessionId)。发现绑定后的连接关闭则仅尝试同一会话 resume→load，不调用 session/new，不重发用户消息。
- 每次恢复 RPC 默认限时 120 秒，工具发现默认限时 10 秒；RPC 的可选第三参 AbortSignal 可透传给底层 ACP cancellationSignal。取消会释放本地等待，即使调用方未实现远端取消。
- 内置监测器要求本次恢复开始后、最近一次断线之后有新的 `tools/list` 成功记录。若刚列出工具的连接随即断开，仍在线的旧连接不能证明恢复成功。新绑定的懒启动会话不受旧连接断开影响。
- 使用 `onMcpColdRestart` 时，宿主应等新进程成功列出工具并更新监测器后再返回。恢复失败会阻止本轮消息发送，下次发送时 SDK 会再次检查。自定义监测器可实现 `needsRecovery(since)`，让 SDK 在恢复完成前复查断线与工具发现的先后顺序。
- 同会话并发恢复合并；其他会话在恢复期间拒绝发送，避免历史回放压制吞掉正常回复。宿主应在恢复期间阻止新建/加载会话，可检查 isRecovering。
- cancel(sessionId) 取消该会话恢复；reset() 用于连接销毁/切换，撤销旧绑定与待决恢复。客户端门面 disconnect() 自动执行 reset。
- 恢复期间 onSuppressUpdates(true/false) 用于隔离历史回放；onEvent 只含类型、会话 ID 与方法名，不含环境、令牌、工具参数或输出。

工具发现是宿主可观测证据，不保证 Agent 的模型侧工具目录正确，更不表示工具已执行。保持同一恢复会话 ID 和 PTC 元数据是强约束；Agent 改变会话 ID 或拒绝原 PTC 模式时立即失败。

### 新建会话重试策略

`restoreOrCreateAcpSession` 默认保留相同 MCP 描述符重试一次；第二次仍失败抛首次错误。禁止默认静默移除工具。
只有明确允许无工具会话的调用方才设置 `preserveMcpOnRetry: false`，此时返回 `mcpServersAccepted: false`。
`requestSessionWithResources` 拒绝原生扩展时只去掉扩展、保留 MCP；`isAuthenticationRequired` 不把 MCP 认证失败误报成 Agent 登录失败。

### Session control discovery

Read `handle.controls` or send `session/capabilities` with an active `sessionId`. Refresh after changing models. `steering: queue` requires host queuing. A tip fork accepts no checkpoint. A turn checkpoint uses Codex turn IDs, a message checkpoint uses Claude message IDs. Only `rewind: conversation` denotes conversation rollback. `files` changes workspace files and requires a separate user decision. For `provider`, consult the provider. `compact: plain` takes no instructions. Forked handles start with fresh approval decisions.
