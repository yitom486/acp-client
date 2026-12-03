# @yitom/acp-client — Headless ACP (Agent Client Protocol) SDK

通用的 **ACP (Agent Client Protocol)** 纯 TypeScript / Node.js 客户端 SDK。零 UI / 零 Electron 强依赖，可独立打包发布到 NPM，在任何命令行 CLI、Node.js 后端服务、Electron 或 Tauri 桌面端中跨项目直接调用。

---

## 📚 详细文档导航

为了方便在不同场景下深入接入与定制，我们在 [`docs/`](./docs/) 目录下提供了专项详细指南：

| 文档 | 链接 | 内容说明 |
| :--- | :--- | :--- |
| **项目架构** | [Architecture](./docs/architecture.md) | 分层架构图、SDK 与 Sidecar 调用链，以及源码阅读入口 |
| **快速入门** | [Getting Started](./docs/getting-started.md) | 在 CLI 工具、Web/后端服务、Electron 主进程中接入的标准范式 |
| **API 参考** | [API Reference](./docs/api-reference.md) | `AcpClient` 构造参数、方法、事件回调接口与会话控制详述 |
| **新增 Agent 适配** | [Adding an Agent](./docs/adding-an-agent.md) | 插件式适配器开发指南（如何为新 Agent 编写凭证探测与 CLI 接线） |
| **Tauri 集成实战** | [Tauri Integration](./docs/tauri-integration.md) | 通过 Bun 编译独立单文件二进制，作为 Tauri Sidecar 伴生进程运行 |

---

## ⚡ 核心特性

- **多 Agent 统一适配（10 大内置运行时）**：
  开箱即用支持 `codex-acp` (ChatGPT)、`claude`、`cursor-cli`、`deepseek`、`gemini`、`copilot`、`opencode`、`opencode-v2`、`antigravity-cli`、`agy`。新增 Agent 只需在该包实现一个适配器，全局所有项目自动生效。
- **纯 Node.js / 六边形架构（Ports & Adapters）**：
  不依赖任何 Electron API、React 或特定前端框架。核心编排（`src/domain/`、`src/ports/`、`src/application/`）完全零 Node I/O、零协议 SDK 耦合，由 `src/architecture-boundaries.test.ts` 自动化守卫边界；支持通过 `AcpRuntimePlugin` 与独立 `createRuntimeRegistry()` 零侵入接入自定义 Agent。
- **生命周期全托管**：
  负责跨平台后台进程拉起（Windows PID 级联杀进程）、Stdio ndJson 传输桥接、协议初始化（Initialize 握手）、温进程池长驻复用、错误诊断（stderr 尾部日志聚合）。
- **会话状态机与容错**：
  自动处理 `resume` → `load` → `new` 会话恢复流程，处理模型方言（models 数组/对象）、默认保留 MCP 配置重试；提供健康监测后，在下一轮 prompt 前恢复失效的工具挂载。
- **解耦的事件钩子与审批**：
  工具调用审批、权限请求、会话流式更新采用标准的回调与事件驱动，宿主自由决定如何确认（命令行交互 / 桌面弹窗 / Web 消息）。
- **应用资源目录（单目录接口）**：
  宿主只传 `resources: { directory }`（`AGENTS.md` + `skills/<name>/SKILL.md`），SDK 负责读取、摘要、配置合并、资格/版本门、会话级记录与温复用标签；详见 `docs/api-reference.md §5` 与 `examples/app-resources-demo.ts`。
- **会话级 Code Mode（PTC）**：
  Agent 在 `initialize` 声明 `agentCapabilities._meta.toolsMode.values` 后，`createSession({ codeMode: 'on' })` 会通过 `_meta.toolsMode = 'ptc'` 请求该表现层；模型改为写代码、以 `tools.<name>()` 调用全部可见工具（含本次会话挂载的 MCP 工具）。未声明的 Agent 不会被请求，也不会出现“开关无效”的假支持。详见 `docs/api-reference.md §1`。

---

## 🤖 运行时与认证支持矩阵

| 运行时 ID | 显示名称 | 支持等级（Tier） | 本机凭据探测路径 / 环境变量 | 预检 / 启动特性 |
| :--- | :--- | :--- | :--- | :--- |
| `codex-acp` | ChatGPT | `tier1-verified` (`2.2.2`) | `~/.codex/auth.json` / 自定义供应商 API Key | 支持隔离 `CODEX_HOME` 生成 `config.toml` |
| `codex-native` | Codex App Server | `experimental` | 本机 Codex 登录态 | 原生线程、轮次、目标与 MCP 交互 |
| `opencode` | OpenCode | `tier1-verified` (`1.18.35`) | `$XDG_DATA_HOME/opencode/auth.json` | 遵循 XDG / `%LOCALAPPDATA%` 规范；已通过真实 ACP + 本地 mock 模型验收 |
| `agy` | Antigravity (legacy bridge) | `tier1-verified` (`0.1.24–0.1.26`) | `@yitom/agy-acp-map` 桥接器 | `tryDirectSessionFirst` 免鉴权直通，保留旧会话 ID 与扩展 |
| `claude` | Claude | `tier2-contract` (`0.91.0`) | `~/.claude.json` / `ANTHROPIC_API_KEY` | 自动复用本机 Claude Code CLI 登录态；扩展字段已通过契约与 mock 验收 |
| `claude-sdk` | Claude Agent SDK | `experimental` | Claude Code 登录态 / `ANTHROPIC_API_KEY` | 显式安装可选的 `@anthropic-ai/claude-agent-sdk` 后使用 |
| `antigravity-cli` | Antigravity | `tier2-contract` | Antigravity CLI 登录态 (`agy acp`) | 自动探测 `PATH` 与 `~/.local/bin/agy`，支持配额探测与浏览器认证 |
| `cursor-cli` | Cursor | `tier2-contract` | `CURSOR_API_KEY` / 系统 Keychain 登录态 | 自动探测 `%LOCALAPPDATA%\cursor-agent\agent.cmd` |
| `deepseek` | DeepSeek | `tier2-contract` | `DEEPSEEK_API_KEY` / `~/.dsh/.credentials.yaml` | 缺 key 提前拦截判停，避免子进程秒退 |
| `gemini` | Gemini | `experimental` | `~/.gemini/oauth_creds.json` / `GEMINI_API_KEY` | 自动探测 OAuth 凭证与系统 Key；原生规则入口仍待实测 |
| `copilot` | Copilot | `experimental` | `~/.copilot/config.json` / `GH_TOKEN` | 自动提取 `loggedInUsers` 凭证列表 |
| `opencode-v2` | OpenCode v2 | `experimental` | v2 SQLite 登录态 | 通过 `npx @opencode/cli acp` 启动；完整工具链待验收 |

支持等级定义（同步暴露在 `AcpRuntimeInfo.supportTier` 与 Sidecar `runtimes/list` 中）：
- `tier1-verified`：已在指定版本号上完成真实 ACP 桥接链路或本地模型闭环验收。
- `tier2-contract`：完成协议契约、本地 mock / CLI 探测与单测验收，尚未完成全模型实机端到端回归。
- `experimental`：提供基础连接与兼容层适配，尚待真实端到端验证。

---

## 📦 三级公共 API 导出

| 导入入口 | 面向对象 | 稳定性承诺 | 主要导出内容 |
| :--- | :--- | :--- | :--- |
| `@yitom/acp-client` | 普通 SDK 宿主 | **高（Core）** | `AcpClient`、`AcpSessionHandle`、域契约类型、事件/能力/权限/块辅助函数、`McpConnectionHealth`、`AcpMcpSessionRecovery`、只读运行时列表（`BUILTIN_ACP_RUNTIMES`、`DEFAULT_RUNTIME_REGISTRY`） |
| `@yitom/acp-client/plugin` | 插件作者 / 自定义 Port 集成方 | **较高（Extension）** | `AcpRuntimePlugin`、`createRuntimeRegistry`、`createBuiltinRuntimeRegistry`、`getRuntimePlugin`、`AcpClientEngine`、`createDefaultAcpPorts`、认证与资源辅助工具 |
| `@yitom/acp-client/internal` | 仓库内部 / 深度调试 | **不承诺稳定（Internal）** | 底层 Node I/O 适配器（`acpReadTextFile`、`AcpTerminalManager`、`spawnAgentProcess`）、SDK 传输层与各内置运行时插件模块 |

---

## 🔒 安全模型与信任边界

`@yitom/acp-client` 是面向**本地可信 Agent 运行时**的客户端生命周期管理工具，**不是进程或操作系统级隔离沙箱**（Agent CLI 子进程自身的本地访问仍受其自身权限策略与操作系统限制；如需多租户或不可信代码隔离，请在容器或 VM 中运行）。

对 Agent 通过 ACP 协议向宿主发起的回调，SDK 提供以下明确边界：
- **文件系统（`fs/read_text_file` / `fs/write_text_file`）**：读写前均先执行 `realpath` 祖先与目标路径校验，阻止工作区内符号链接、Windows junction 及悬空软链逃逸；文本读取采用受控分块读取（不整文件读入内存再截断）并配合 `StringDecoder` 安全截断，防止大文件内存溢出与 UTF-8 多字节截断乱码；受限扩展名同时对解析后的真实路径复检。
- **无头终端（`terminal/create`）**：`cwd` 必须通过 `realpath` 校验且落于 `workspaceRoot` 内；默认继承宿主环境变量（`policy: 'inherit'`），可通过 `terminalEnv` 配置 `policy: 'minimal'`（仅保留基础系统/Shell 变量）、`allowedEnvKeys`、`blockedEnvKeys` 或 `envFilter` 收口子进程环境变量。
- **宿主能力开关（`hostCapabilities`）**：在 ACP `initialize` 握手声明并由传输层强制拒绝已禁用的文件读写、终端或表单/URL 交互提问回调（JSON-RPC `-32601`）。

---

## 🚀 快速上手 (1 分钟代码)

```typescript
import { AcpClient } from '@yitom/acp-client'

// 1. 初始化客户端
const client = new AcpClient({
  runtime: 'cursor-cli', // 或 'claude' | 'codex-acp' | 'deepseek' 等
  workspaceRoot: process.cwd(),
  clientInfo: {
    name: 'my-custom-cli',
    version: '1.0.0',
  },
  callbacks: {
    onStatusChange: (status, detail) => {
      console.log(`[Status] -> ${status}`, detail ?? '')
    },
    onPermissionRequest: async ({ toolCall, params }) => {
      console.log(`Agent 请求调用工具:`, toolCall)
      console.log('审批选项', params.options)
      // 交互宿主展示选项，并返回用户选择的 optionId。
      return { outcome: 'cancelled' as const }
    },
    onSessionUpdate: (event) => {
      console.log(`[Stream Event]:`, event)
    },
  },
})

// 2. 启动并连接 Agent
const connectResult = await client.connect()
if (!connectResult.ok) {
  console.error('连接失败:', connectResult.error)
  return
}

// 3. 创建/恢复会话
const sessionResult = await client.createSession()
if (sessionResult.ok) {
  const session = sessionResult.value
  // 4. 发送提示词 / 消息交互
  await session.prompt('请帮我分析当前项目目录结构')
}

// 5. 随时安全断开连接（清理孤儿进程）
await client.disconnect()
```

---

## ⌨️ 斜杠命令（available_commands_update）

Agent 推送的 `available_commands_update` 会原样经 `onSessionUpdate` 透传，同时按会话缓存最新列表（含 `name` / `description` / `input.hint`），
即使宿主还没拿到 sessionId 也不会丢：

```ts
const handle = (await client.createSession()).value
const cmds = handle.availableCommands ?? (await client.waitForAvailableCommands(handle.sessionId, 500))
// 调用命令 = 普通文本 prompt（ACP 规范）
await handle.prompt(formatCommandPrompt('review', 'main')) // "/review main"
```

Sidecar：`session/open` 结果带 `availableCommands`（若已收到），并新增 `session/commands` 查询方法。

## 📦 打包构建

在本包根目录一键构建生成 `dist`（ESM / CJS / `.d.ts`）：

```bash
bun run build
```

产物说明：
- `dist/index.js`：ESM 格式，适合现代构建工具（Vite、Webpack）与 ESM Node.js 环境；
- `dist/index.cjs`：CommonJS 格式，适合传统 Node.js 环境（`require`）；
- `dist/index.d.ts`：完整 TypeScript 类型声明，支持 IDE 智能感知。

---

## 🧪 运行独立验证示例

我们在 [`examples/standalone-acp-demo.ts`](./examples/standalone-acp-demo.ts) 提供了可在终端直接运行的验证脚本：

```bash
bun run examples/standalone-acp-demo.ts
```

### 应用资源、版本验收与特定运行时说明

- **应用资源与隔离配置**：宿主传入 `resources: { directory }`（默认 `overlay` 模式，或 `configurationScope: 'session'` 启用每连接独占临时配置根）。OpenCode `1.18.35` 已通过 `scripts/smoke-opencode-resources.mjs` 真实 ACP + 本地 mock 模型验收；Codex `2.2.2`、Claude `0.91.0`、Antigravity 桥接 `0.1.24–0.1.26` 等详细矩阵与限制见 [API 参考：应用资源目录与支持矩阵](./docs/api-reference.md#5-应用资源目录单目录接口)。
- **Agent 启动与分发**：Codex、Claude 与 DeepSeek 解析各自发布包（`@latest`），OpenCode v2 由 npm 启动；Antigravity、Gemini、Copilot、Cursor 与 `opencode` 使用宿主已安装的 CLI，握手采用 ACP v1。可通过 GitHub Actions 手动运行 `CI & Publish` 获取预打包的 `acp-client-npm-package` `.tgz`。
- **Antigravity CLI 与历史桥接**：原生 `antigravity-cli`（`agy acp`）支持缓存凭据直连及 `client.authenticate(methodId)` / `agy acp --login` 登录，HTTP MCP 服务需在运行参数附带 `--process-per-session`；权限审批通过 `permission/request` 与 `permission/respond`（SDK 为 `onPermissionRequest` + `AbortSignal`）流转。旧会话与 `_meta.appResources.directory` 桥接扩展请继续使用 `agy` 运行时 ID，详见 [API 参考](./docs/api-reference.md)。
- **优雅断开清理**：正常 `disconnect()` 会在终止进程前对声明了 `sessionCapabilities.close` 的 Agent 发送限时 2 秒的 `session/close`，以便 Windows 等平台释放会话临时资源。

## MCP 长会话恢复

SDK 导出 `McpConnectionHealth`（传输/发现观测）与 `AcpMcpSessionRecovery`（通用恢复管理器），不依赖 Electron、窗口、管道或应用名称。
宿主把 MCP 工具发现和连接关闭通知给监测器，并通过 `createSession({ mcpServers, mcpHealth })` 绑定；随后 `AcpClient.promptSession()` / 会话 `prompt()` 会在已知断连后先恢复原会话、重新下发相同 MCP 配置并等待新的工具发现，再发送本轮消息。
失败阻止发送；不创建替代会话，不重发 prompt。取消、断连、恢复互斥、RPC 与发现超时统一由 SDK 处理。详见 [API 参考：MCP 恢复](./docs/api-reference.md#mcp-长会话恢复)。
没有监测信号时不凭空推断 MCP 可用性，也不以恢复 RPC 成功冒充工具可用；工具发现仍不等同于模型目录/工具执行验证。
此能力属于客户端兜底，不能修复 Agent 自身工作区服务回收后的内部状态。

## 测试入口

本项目统一使用 Vitest。Bun 用于安装依赖及启动 package.json 脚本；直接执行 bun test 会启动 Bun 内置测试器，不是项目测试入口。

```bash
bun run test       # 全量 Vitest
bun run test:mcp   # 仅 MCP 恢复与客户端接入测试
```
