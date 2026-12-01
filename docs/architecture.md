# acp-client 架构

`@yitom/acp-client` 为 Node.js 宿主提供 TypeScript SDK，为 Tauri 等宿主提供使用 JSON-RPC 的 `acp-engine` Sidecar。两种入口共用 `AcpClientEngine`，由它组装连接、会话和资源模块。

```mermaid
flowchart TD
    Node["Node.js / Electron 主进程"] --> SDK["AcpClient / AcpSessionHandle"]
    Tauri["Tauri / Rust 宿主"] -->|"JSON-RPC over stdio"| Sidecar["acp-engine Sidecar"]
    Sidecar --> SDK
    SDK --> Engine["AcpClientEngine"]
    SDK --> Bootstrap["createDefaultAcpPorts"]
    Engine --> Connection["ClientConnection：Agent 进程、握手与连接代次"]
    Engine --> Sessions["ClientSessions：会话状态、请求与 MCP 恢复"]
    Connection --> Resources["ClientResources：资源配置与会话投递"]
    Sessions --> Resources
    Sessions --> Events["ClientSessionEvents：事件订阅与分发"]
    Connection --> Ports["Ports：传输、进程、资源、运行时插件等接口"]
    Resources --> Ports
    Sessions --> Domain["Domain：数据契约、会话能力、事件、权限和额度"]
    Bootstrap --> Adapters["Node 适配器：ACP transport、进程、文件、终端和资源"]
    Bootstrap --> Plugins["运行时注册表与插件"]
    Adapters -.->|"实现端口"| Ports
    Plugins -.->|"实现插件契约"| Ports
    Adapters <-->|"ACP over stdio"| Agent["Agent 子进程"]
```

## 沿着调用链读源码

| 流程 | 源码入口 | 主要职责 |
| --- | --- | --- |
| 对外接口 | [SDK](../src/adapters/driving/sdk/acp-client.ts)、[Sidecar 路由](../src/adapters/driving/sidecar/router.ts) | SDK 提供类型和句柄，Sidecar 负责 stdio、JSON-RPC 路由、会话句柄与[审批等待](../src/adapters/driving/sidecar/permissions.ts)。 |
| 建立连接 | [应用引擎](../src/application/acp-client-engine.ts)、[连接模块](../src/application/client-connection.ts)、[默认端口](../src/bootstrap/default-ports.ts) | 启动进程，通过 ACP `initialize` 交换能力，管理连接代次与断开清理。 |
| 会话恢复 | [会话打开](../src/application/session-open.ts)、[MCP 恢复](../src/application/mcp-session-recovery.ts) | 按能力选择 `resume` 或 `load`，仅在允许回退时创建新会话。检测到 MCP 断连时，先恢复原会话上的 MCP，再发送新 prompt。 |
| 会话管理 | [会话数据契约](../src/domain/contracts/session.ts)、[会话模块](../src/application/client-sessions.ts) | 管理会话操作和运行状态。收到关闭或删除成功响应后，释放对应的本地会话状态。 |
| 资源配置 | [资源模块](../src/application/client-resources.ts) | 准备子进程配置，记录资源报告与会话投递，并清理临时配置。 |
| Agent 回调 | [宿主回调](../src/adapters/driven/transport/client-handlers.ts)、[事件分发](../src/application/client-session-events.ts) | 检查文件与终端权限，转发原始会话更新和类型化事件。 |

应用层依赖 `domain` 与 `ports`。默认装配负责注入 Node.js 实现。新增运行时通常从[插件指南](adding-an-agent.md)开始。分层约束（包括核心入口 `src/index.ts` 不得直接引用 `adapters/driven/**`）由[架构边界测试](../src/architecture-boundaries.test.ts)检查。

## 对外包边界与信任边界

- **三级导出入口**：
  - `@yitom/acp-client`（[src/index.ts](../src/index.ts)）：稳定 Core API，面向业务宿主。
  - `@yitom/acp-client/plugin`（[src/plugin.ts](../src/plugin.ts)）：Extension API，面向运行时插件作者与自定义 Port 集成方。
  - `@yitom/acp-client/internal`（[src/internal.ts](../src/internal.ts)）：内部驱动适配器与内置插件模块，不承诺 SemVer 稳定性。
- **本地可信宿主边界**：SDK 负责子进程、协议握手与宿主回调资源限制（工作区 `realpath` 防符号链接逃逸、分块流式文本读取、终端 `cwd` 与 `terminalEnv` 环境过滤、`hostCapabilities` 能力门控），但不是进程级 OS 隔离沙箱。

接入、事件与错误格式见 [API 参考](api-reference.md#会话管理与事件)和 [Sidecar 集成](tauri-integration.md#会话管理与事件)。
