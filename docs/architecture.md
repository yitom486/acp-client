# acp-client 架构

`@yitom/acp-client` 为 Node.js 宿主提供 TypeScript SDK，为 Tauri 等宿主提供使用 JSON-RPC 的 `acp-engine` Sidecar。两种入口共用 `AcpClientEngine`，由它编排与 Agent 的连接、会话、权限审批和 MCP 恢复。

```mermaid
flowchart TD
    Node["Node.js / Electron 主进程"] --> SDK["AcpClient / AcpSessionHandle"]
    Tauri["Tauri / Rust 宿主"] -->|"JSON-RPC over stdio"| Sidecar["acp-engine Sidecar"]
    Sidecar --> SDK
    SDK --> Engine["AcpClientEngine"]
    SDK --> Bootstrap["createDefaultAcpPorts"]
    Engine --> Domain["Domain：数据契约、会话能力、事件、权限和额度"]
    Engine --> Ports["Ports：传输、进程、资源、运行时插件等接口"]
    Bootstrap --> Adapters["Node 适配器：ACP transport、进程、文件、终端和资源"]
    Bootstrap --> Plugins["运行时注册表与插件"]
    Adapters -.->|"实现端口"| Ports
    Plugins -.->|"实现插件契约"| Ports
    Adapters <-->|"ACP over stdio"| Agent["Agent 子进程"]
```

## 沿着调用链读源码

| 流程 | 源码入口 | 主要职责 |
| --- | --- | --- |
| 对外接口 | [SDK](/src/adapters/driving/sdk/acp-client.ts)、[Sidecar](/src/adapters/driving/sidecar/main.ts) | SDK 提供类型和句柄，Sidecar 在同一套接口上处理 JSON-RPC 与审批通知。 |
| 建立连接 | [应用引擎](/src/application/acp-client-engine.ts)、[默认端口](/src/bootstrap/default-ports.ts) | 准备运行时和资源，启动进程，通过 ACP `initialize` 交换能力。 |
| 会话恢复 | [会话打开](/src/application/session-open.ts)、[MCP 恢复](/src/application/mcp-session-recovery.ts) | 按能力选择 `resume` 或 `load`，仅在允许回退时创建新会话。检测到 MCP 断连时，先恢复原会话上的 MCP，再发送新 prompt。 |
| 会话管理 | [会话数据契约](/src/domain/contracts/session.ts)、[应用引擎](/src/application/acp-client-engine.ts) | 从 Agent 读取分页列表。收到关闭或删除成功响应后，释放对应的本地会话状态。 |
| Agent 回调 | [传输适配器](/src/adapters/driven/transport/sdk-client.ts)、[宿主回调](/src/adapters/driven/transport/client-handlers.ts) | 转发流式更新和权限审批，在执行文件与终端回调前检查宿主配置。 |

应用层依赖 `domain` 与 `ports`。默认装配负责注入 Node.js 实现。新增运行时通常从[插件指南](adding-an-agent.md)开始。分层约束由[架构边界测试](/src/architecture-boundaries.test.ts)检查。

接入、事件与错误格式见 [API 参考](api-reference.md#会话管理与事件)和 [Sidecar 集成](tauri-integration.md#会话管理与事件)。
