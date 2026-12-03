# `@yitom/acp-client` 能力扩展与架构演进方案（参照 Orca 连接架构）

> 本文档总结了参照 `orca` 项目的 Agent / 模型连接架构，结合 `@yitom/acp-client`（v0.3.3）现有六边形架构与 `montree` 客户端层实践，制定的渐进式扩展方案与关键设计取舍。

## 1. 背景与现状定位

`@yitom/acp-client` 当前已经具备清晰的分层边界（`domain` / `application` / `ports` / `adapters`，含 `architecture-boundaries.test.ts` 守卫）、温进程复用（`PassThrough` stdio 桥接）、活动感知超时（`idle` / `maxDuration` + 审批暂停）、资源隔离投递（`sessionConfigLayout` + MCP 断连恢复）以及 SDK / Sidecar 双入口。

对照 `orca` 的实践，当前 `acp-client` 的主要扩展空间集中在五个维度：

1. **传输层单一化**：目前所有内置运行时（包括 `claude` / `codex`）都经由 `@agentclientprotocol/sdk` 走 ACP（其中 `claude`、`codex` 依赖 `bunx` 启动第三方/官方 ACP 桥接包），存在冷启动慢、依赖 `bunx`、原生高级能力（如 checkpoint fork / rewind / thread goal / 完整 subagent 流）被桥接层阉割的问题。
2. **缺少协议方言层（Dialect）**：`normalizeSessionUpdate` 与 `AcpRuntimePlugin` 目前只处理标准 ACP 协议字段，各家 ACP Server 的非标扩展（如 `agy` 的 `interaction_*` 提问、`agy.security.warning`、模型家族/思考强度折叠、私有子 Agent / 用量通知）没有统一收口点。
3. **底层流控与容错可进一步加固**：缺少非 JSON stdout 杂音分流、超大单行 JSON 熔断、入站回调并发限流与进程退出尾帧排水（exit drain）。
4. **运行时发现与生态覆盖**：目前内置 10 个运行时，版本兼容依赖静态白名单（`verifiedVersions` / `supportedBridgeVersions`），尚未接入官方 ACP Registry 与基于文件指纹的动态探活缓存。
5. **会话能力模型与 `agy` 多鉴权目录隔离**：能力矩阵缺少 `steering` / `compaction` / `fork` / `rewind` / `approvalEnforcement` 等 UI 强依赖维度；`antigravity-cli` 尚未支持双目录鉴权隔离以彻底替代 legacy `agy-acp-map` 桥接。

---

## 2. 专题对比：`agy` 权限处理的两种架构方案与融合设计

在评估 Antigravity（`agy acp`）权限治理时，存在 **客户端层策略拦截（以 Montree 为代表）** 与 **宿主/CLI 档位托管（以 Orca 为代表）** 两种典型思路。

### 2.1 方案对比

| 维度 | 方案 A：客户端层细粒度策略拦截（Montree + `acp-client` 现状） | 方案 B：CLI 标志 + 协议方言托管（Orca 方案） |
| :--- | :--- | :--- |
| **启动方式** | 默认启动 `agy acp`，**不传** `--dangerously-skip-permissions`，保持 Agent 默认审慎门控 | 按会话权限档位（`ask / accept-edits / auto / full-access`）决定是否附加 `--dangerously-skip-permissions`，并由宿主 `fullAccessAnswersRequests` 兜底回复剩余请求 |
| **放行机制** | 在 `onPermission` 回调中经 `matchTrustedMcpToolPermission` 精确匹配结构化 `toolCall.name` + 当前会话已注册 MCP Server + `tools/list` 校验 + 仅选单次 `allow_once`（如只读默认放行、写入走热开关 `antigravityTrustMontreeWrites`） | 由 CLI 进程级跳过大部分工具检查，剩余请求按模式自动回复或弹给前端 |
| **安全性** | **高（最小权限）**：不看 `title` / `rawInput` 防 Prompt Injection，不选 `allow_always`，只读/写入精准隔离，绝不误放行高危 shell 或文件修改 | **中（粗粒度）**：开启 `full-access` 后放行面较宽，适合通用 Coding IDE 的全自动场景，不适合垂直应用对 MCP 读写的精细管控 |
| **运行期热切换** | **支持**：切换开关即时生效，无需重启 `agy acp` 进程 | **受限**：`--dangerously-skip-permissions` 是进程启动参数，切换档位需重建进程 |
| **协议怪癖处理** | **当前存在盲区**：尚未剥离 `agy` 伪装成权限请求的提问（`toolCallId: interaction_*`），也未提取 `option._meta['agy.security.warning']` 风险提示 | **完备**：在 `antigravity-dialect.ts` 中将 `interaction_*` 归一化为 `question`（**豁免自动放行**），提取 `agy.security.warning` 透传给 UI |
| **复用成本** | 若每个客户端各自写 `if (runtime === 'antigravity')` 权限解析，多个宿主（Montree / Tauri App / CLI）会出现逻辑重复 | 协议语义收口在底座，但若强绑四档 UI 模式会增加上层业务侵入 |

### 2.2 融合结论（推荐落地到 `acp-client` 的边界划分）

**核心原则：协议语义归一化下沉到 `acp-client`（Dialect 层），放行决策策略保留在客户端层（宿主 + 声明式规则引擎）。**

```mermaid
flowchart LR
    Agy["agy acp<br/>session/request_permission"] --> Dialect["acp-client Dialect 层<br/>(语义归一化，不做业务放行)"]
    Dialect -->|"toolCallId: interaction_*"| Q["归一化为 Question / nonAutoApprovable<br/>(禁止被任何自动策略误放行)"]
    Dialect -->|"普通工具权限 + 提取 agy.security.warning"| Policy["策略层<br/>1. AcpTrustedMcpRule (细粒度白名单)<br/>2. 宿主 onPermissionRequest 回调 (如 Montree)"]
    Q --> HostUI["宿主前端 UI 弹窗回答"]
    Policy -->|"命中可信规则"| AllowOnce["返回 allow_once"]
    Policy -->|"未命中 / 携带安全警告"| HostUI
```

具体做法：
1. **保留并延续 Montree 式的客户端层细粒度放行**作为唯一推荐策略：默认且始终不替 CLI 拼 `--dangerously-skip-permissions`，由宿主组合 `trustedMcp`（支持只读/写入热切换）与 `onPermissionRequest` 自行决策。
2. **只做官方协议与安全默认检查，不内置危险全放行模式**：在 `acp-client` 的 `antigravity-cli` 插件方言层只补齐**协议语义识别**：
   - 将 `interaction_*` 标记为 `kind: 'question'` 且 `nonAutoApprovable: true`，确保任何自动审批策略都不会把 Agent 提问误当作工具权限自动放行；
   - 提取 `option._meta['agy.security.warning']` 挂到规范化后的权限载荷上（如 `securityWarning?: { title?: string; message?: string }`），让客户端 UI 直接展示风险警示；
   - 若极少数沙箱/CI 宿主确实需要透传自定义 CLI 参数，应通过自定义插件或显式 `extraArgs` 自行承担风险，SDK 核心不内置 `full-access` / `yolo` 预设模式。

---

## 3. 总体演进架构

在保持 `acp-client` 现有六边形架构不变的前提下，扩展以下四个核心扩展点：

```mermaid
flowchart TD
    SDK["AcpClient / Sidecar"] --> Engine["AcpClientEngine"]
    Engine --> Cap["Capability Matrix<br/>(静态上限 + 握手窄化)"]
    Engine --> Dialect["RuntimeDialect Hook<br/>(通知/请求/模型/工具归一化)"]
    Engine --> Registry["RuntimeRegistry + Optional AcpRegistryCatalog<br/>(官方 Registry 发现 + size:mtime 探活缓存)"]
    Engine --> TransportPort["AgentTransportPort (多协议适配)"]
    TransportPort --> T_ACP["AcpTransport<br/>(默认：含杂音过滤/超长行熔断/背压/退出排水)"]
    TransportPort --> T_Claude["ClaudeSdkTransport<br/>(@anthropic-ai/claude-agent-sdk 直连)"]
    TransportPort --> T_Codex["CodexAppServerTransport<br/>(codex app-server 直连)"]
    TransportPort --> T_Jsonl["JsonlRpcTransport<br/>(Pi 等轻量 JSONL Agent)"]
```

---

## 4. 五大核心扩展模块详细设计

### 模块 1：插件方言层（`RuntimeDialectCapability`）

在 `src/ports/runtime-plugin.ts` 的 `AcpRuntimePlugin` 中新增可选的 `dialect` 能力，收口各家 ACP Server 的非标行为，避免污染 `src/domain/session/`。

建议契约草案：

```ts
export interface RuntimeDialectRequestTransformResult {
  /** 将伪装成权限的交互转成明确语义，例如 agy 的 interaction_* -> 'question' */
  kind?: 'permission' | 'question' | 'elicitation'
  /** 为 true 时，任何自动放行策略（含 full-access / trustedMcp）必须跳过并交由用户处理 */
  nonAutoApprovable?: boolean
  /** 从 provider 私有 _meta 提取的安全提醒（如 agy.security.warning） */
  securityWarning?: { title?: string; message?: string }
  /** 归一化后的结构化请求载荷 */
  normalizedParams?: Record<string, unknown>
}

export interface RuntimeDialectCapability {
  /** 将厂商私有 session/update 通知映射为标准扩展事件（usage / subagent / background_task / quota_notice） */
  transformNotification?: (raw: Record<string, unknown>) => AcpSessionEvent[] | undefined
  /** 拦截并归一化入站请求（permission / elicitation / question） */
  transformRequest?: (
    method: string,
    params: Record<string, unknown>,
  ) => RuntimeDialectRequestTransformResult | undefined
  /** 折叠/拆分模型家族与思考强度（如 Antigravity model family <-> effort） */
  normalizeModels?: (models: readonly AcpModelOption[]) => AcpNormalizedModelCatalog
  /** 统一 tool_call 字段差异（CommandLine / command_line / commandLine 等） */
  normalizeToolCall?: (update: Record<string, unknown>) => Record<string, unknown>
}
```

同步在 `src/domain/session/session-events.ts` 扩展标准事件类型：
- `context_usage`（上下文窗口用量）
- `subagent_update`（子 Agent 状态/产物）
- `background_task`（后台任务生命周期）
- `provider_notice`（配额耗尽、重试退避等结构化提示）

**目录组织与内聚规范（严格契合现有六边形架构）**：
- **标准层按功能分块**（`src/domain/session/`、`src/ports/`、`src/application/`）：只放标准 ACP 协议契约与通用编排，零厂商硬编码；`application/` 只调用 `plugin.dialect?.xxx(...)`。
- **方言实现按厂商目录内聚**（`src/adapters/driven/runtimes/<id>/`）：**不**另建平行的 `dialects/<vendor>/` 目录，直接把厂商方言放进各自 runtime 目录中（简单放 `dialect.ts`，复杂可拆 `dialect/permission.ts`、`dialect/models.ts`、`dialect/updates.ts`），跨厂商复用的标准解析辅助函数统一放 `runtimes/_shared/`。天然满足 `architecture-boundaries.test.ts` 中“兄弟运行时禁止互相 import”的守卫。

### 模块 2：Transport 生产级韧性加固

在不破坏现有 `PassThrough` 温进程复用机制的前提下，在 stdio 进入 JSON-RPC 解析之前增加一层可控的 **NDJSON 防护管道**（或在长期演进中沉淀为轻量自研 `NdjsonRpcPeer` 替代部分 SDK 黑盒行为）：

1. **非协议杂音分流（`onOtherLine`）**：按行切分 stdout，将 CLI 打印的启动 banner、warning、ANSI 文本分流到诊断日志回调，不再直接触发 JSON 解析崩溃。
2. **超大单行保护（Oversized Line Guard）**：设定单行字节上限（例如可配置默认 16MB/32MB），超限时立即丢弃缓冲并对关联 RPC ID 返回明确的结构化错误，避免进程 OOM 或连接卡死。
3. **背压与入站并发限流**：对写入 stdin 的排队字节数设上限（`maxQueuedWriteBytes`），对 Agent 发起的并发入站请求（FS / Terminal / Permission）设上限（`maxIncomingRequests`）。
4. **退出排水（Exit Output Drain）**：子进程退出时给予短窗口（如 1–2s）排空已到达内核缓冲区的最后几条 JSON-RPC 帧，确保最后一条报错或结束事件不会在 `close` 竞态中丢失。
5. **进程树彻底收割（Process Tree Reaper）**：在 Windows / macOS / Linux 上确保销毁 Agent 时同步清理其衍生的子进程（dev server、MCP server、watch 进程），防止孤儿进程残留。

### 模块 3：能力声明矩阵 + 运行时窄化（Capability Narrowing）

扩展 `src/domain/session/session-capabilities.ts`，在插件声明静态能力上限，并在 `initialize` / `session/new` 握手后**只允许窄化（narrow）、绝不放宽**：

- `steering: 'inject' | 'queue'`（运行中追加消息支持实时插话还是仅能排队）
- `compaction: boolean` & `compactionInstructions: boolean`（是否支持上下文压缩及自定义压缩指令）
- `fork: 'checkpoint' | 'tip' | false`（是否支持会话分叉及粒度）
- `rewind: boolean`（是否支持回退到历史轮次）
- `imagePrompts: boolean`（是否支持图片输入）
- `approvalEnforcement: 'provider' | 'host'`（审批由 Agent 强制还是依赖宿主拦截）

### 模块 4：官方 ACP Registry + 动态探活缓存 + `antigravity-cli` 双目录隔离

1. **可选 `AcpRegistryCatalog` 与 `RuntimeInstallerPort`**：
   - 消费官方 ACP Registry（`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`），带本地小时级缓存、`os-arch[-musl]` 平台映射与 SHA256 校验；
   - 严格坚持“**本机已安装 CLI 优先，未安装时按需拉取托管副本**”，逐步减少对 `bunx` 的硬依赖；
   - 批量补充主流原生 ACP 运行时插件：`kimi`、`qwen-code`、`grok`、`cline`、`droid`、`hermes`、`kiro`、`goose`、`devin`、`mimo`、`codebuddy`、`omp`、`auggie`、`kilo`。
2. **基于二进制指纹（`size:mtime`）的动态兼容性探活**：
   - 使用一次性临时目录执行无副作用的 `initialize`（按需加 `listSessions`）探测实际能力，缓存状态 `ready | signedOut | incompatible | unanswered`；
   - 二进制更新导致 `size:mtime` 变化时自动失效重探，替代脆弱的静态 `verifiedVersions` 白名单。
3. **`antigravity-cli` 双目录鉴权隔离**：
   - Google 个人登录态：直连用户 `~/.gemini`，与终端 `agy` 共享登录和历史；
   - Gemini API Key / Agent Platform：通过 `--gemini-dir <isolatedDir> --app-data-dir <appDataDir>` 指向隔离目录（或通过 ACP `authenticate` 在内存中覆盖），不改动用户原配置；同时注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 防止后台更新干扰探测和会话；
   - 完成后可将 `agy`（`@yitom/agy-acp-map`）正式降级为纯历史兼容插件并逐步退役。

### 模块 5：多协议 `AgentTransportPort`（直连原生满血协议）

当阶段 1–2 稳定后，为第一梯队 Agent 引入原生 Transport 适配器（作为可选能力挂载，不影响纯 ACP 运行时）：

1. **`ClaudeSdkTransport`**（`claude-native` 或通过配置切换）：
   - 通过 `@anthropic-ai/claude-agent-sdk`（可作为 optional peerDependency）直连本机 `claude` CLI 的 `stream-json` 双向通道；
   - 解锁原生 checkpoint fork / rewind、完整 `canUseTool` & dialog、MCP 状态查询与 subagent 结构化流；
   - 保留现有 `bunx @agentclientprotocol/claude-agent-acp` 作为 fallback 选项。
2. **`CodexAppServerTransport`**（`codex-native` 或通过配置切换）：
   - 直连本机 `codex app-server` 长连接协议；
   - 解锁原生 thread 持久化、rewind、checkpoint fork、thread goal 与服务端审批策略；
   - 摆脱 `bunx @agentclientprotocol/codex-acp` 的桥接层延迟与能力折损。
3. **`JsonlRpcTransport`**：
   - 接入 Pi 等采用轻量 JSONL RPC 协议的 Agent CLI。

---

## 5. 明确不引入的边界（保持架构克制）

为了不破坏 `@yitom/acp-client` 轻量、无头、适合 SDK & Sidecar 的核心优势，以下特性**刻意不引入**：

- **不内置跨 Agent 的危险全放行模式（`full-access` / `yolo` / `--dangerously-skip-permissions`）**：坚持 Fail-Closed 与官方协议标准检查，不替各家 CLI 封装绕过安全护栏的快捷开关，避免跨 Agent 语义割裂与安全边界破坏。
- **不引入 PTY / 终端 TUI 注入层**：模拟键盘粘贴、等待不同 CLI 的动画/光标就绪信号、兼容 ConPTY 吞回车等问题维护成本极高，且违背 Headless 结构化引擎定位。
- **不将 SQLite Journal / UI 状态树耦合进核心包**：`acp-client` 坚持做无状态/轻状态的事件流引擎，持久化与视图投影交由上层宿主（Montree 等）负责。
- **跨重启保活（Provider Relay）仅作为未来独立外部插件考量**：若有桌面端热更新不断会话的需求，应作为独立的 `ProcessLauncherPort` / `AgentTransportPort` 实现存在，不侵入核心应用层。

---

## 6. 分阶段实施路线图

### Phase 1：协议方言 + 传输层加固 + `antigravity-cli` 完善（优先级最高、风险最低）
- [x] 在 `src/ports/runtime-plugin.ts` 增加 `RuntimeDialectCapability` 接口及默认透传行为
- [x] 在 `src/domain/session/` 补齐 `question`（`nonAutoApprovable`）、`securityWarning` 及扩展事件类型（`context_usage` / `subagent_update` / `provider_notice`）
- [x] 在 `antigravity-cli` 插件落地 `dialect`（`interaction_*` 提问识别、`agy.security.warning` 提取、命令字段归一化、配额与执行器错误识别、`AGY_CLI_DISABLE_AUTO_UPDATE=true`）
- [x] 在 `antigravity-cli` 插件补齐双目录隔离（`--gemini-dir` / `--app-data-dir`）与模型家族/effort 折叠
- [x] 在 `src/adapters/driven/transport/` 增加非 JSON 行分流过滤器、单行大小上限保护、退出尾帧排水、入站并发限流与 POSIX 进程组清理加固
- [x] 补齐 `session-capabilities.ts` 的能力矩阵与“握手只窄化不放宽”约束

### Phase 2：生态扩张与动态探活
- [x] 新增可选的 `AcpRegistryCatalog`（消费官方 ACP Registry + 平台映射 + 缓存与离线降级）与 `RuntimeInstallerPort` / `NodeManagedRuntimeInstaller`（SHA-256 校验 + 防路径穿越 + 本机 PATH 永远优先）
- [x] 新增 `createPluginFromRegistryAgent` / `registerRegistryAgents` 动态插件工厂，可零手写代码接入官方 Registry 全量 Agent，同时保留内置主力插件（并补齐 `opencode` / `opencode-v2` 环境守卫与能力声明）
- [x] 新增基于二进制 `size:mtime` 指纹的隔离目录兼容性探活缓存，逐步替代硬编码 `verifiedVersions`

### Phase 3：多协议原生直连（能力跃迁）
- [x] 细化 `AgentTransportPort` 协议抽象，支持插件声明 `AcpRuntimePlugin.transport` 注入自定义原生 Transport
- [x] 实现 `CodexAppServerTransport`（直连本机 `codex app-server`，零 `bunx` 依赖）与 `codex-native` 插件
- [x] 实现 `ClaudeStreamJsonTransport`（直连本机 `claude` CLI 原生 `stream-json` 双向控制协议，零 `bunx` / 零额外 SDK 依赖）与 `claude-native` 插件
- [x] 实现 `PiJsonlRpcTransport`（直连本机 `pi --mode rpc` 原生 JSONL-RPC，零桥接包）与 `pi-native` 插件
- [x] 补齐主力 ACP 运行时方言（`cursor` / `opencode` / `opencode-v2` / `copilot`）与能力声明矩阵
- [x] 更新 Sidecar 协议与 `docs/api-reference.md` / `docs/adding-an-agent.md`，保持 `src/architecture-boundaries.test.ts` 全绿
