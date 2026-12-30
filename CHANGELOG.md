# Changelog

All notable changes to `@yitom/acp-client` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.12] - 2026-12-30

### Fixed
- MCP recovery now checks that tools were listed after the latest disconnect. A surviving older connection can no longer mask a failed reconnect or cold restart. A failed recovery keeps the session eligible for retry on the next prompt.

## [0.4.11] - 2026-12-18

- Recognize MCP tools rediscovered by a runtime after a disconnect, including Codex rewinds. Older connections alone do not satisfy recovery.

## [0.4.10] - 2026-12-18

- Add revocable manual, session and automatic approvals to the SDK and sidecar.
- Expose live session controls and distinguish Codex conversation history from Claude workspace files.
- Reject incompatible fork, rewind and compaction parameters before dispatch.

## [0.4.8] - 2026-12-13

### Fixed
- **Codex message boundaries & retry details**: Forwarded `agent_message_item` (`started` / `completed`) and `messageId` on streamed chunks plus structured retry notices (`retryAction`, `attempt`, `maxAttempts`, `code`, `detail`) so downstream hosts isolate multi-segment replies and roll back interrupted fragments cleanly on reconnect.
- **Normalized single-step usage & cache rates**: Emitted `promptTokens` across Codex, Claude, and Pi transports and aligned Claude SDK / stream-json `promptTokens`, `cachedReadTokens`, and `cachedWriteTokens` to the latest top-level assistant step so multi-tool turns do not inflate context or cache metrics.

## [0.4.7] - 2026-12-13

### Added
- **Per-session audio prompt capabilities & transcript fallback**: Exposed `AcpSessionHandle.capabilities` / `AcpClient.capabilitiesFor(sessionId)` with four-state `audioPromptSupport` (`supported` | `unsupported` | `unknown` | `transport-unavailable`), plus `options.audioFallbackText` on `prompt` and `steer` to cleanly substitute caller-provided transcripts when the selected model or transport cannot forward audio blocks.
- **Antigravity CLI compaction support**: Configured `compactCommand: '/compact'` on `antigravityCliDialect`.

### Changed
- Updated `@agentclientprotocol/sdk` to `^2.15.0`, optional peer `@anthropic-ai/claude-agent-sdk` to `^0.3.346`, and verified bridge versions for Codex (`2.14.0`) and Claude (`0.117.1`).
- Adjusted `antigravity-cli` declared steering mode from `'inject'` to `'queue'` to reflect actual runtime behavior.

## [0.4.6] - 2026-12-12

### Added
- The built-in `pi-native` runtime now loads a temporary Pi extension to enable `codeMode: "on"` and register session-scoped stdio MCP servers. Native mode exposes these tools directly. Neither mode changes Pi's saved configuration.

### Fixed
- Opening another session on the same Pi connection starts a fresh conversation and clears prior tool registrations. Stale handles cannot send prompts or cancel the new session. Use separate clients for concurrent Pi sessions.

## [0.4.5] - 2026-12-10

### Fixed
- **OpenCode quota credential resolution & 401 fallback**: Updated `resolveOpencodeGoCredentials` / `probeOpencodeQuota` to respect `credential.active`, prioritize active OpenCode Console OAuth sessions over stored Go API keys, iterate across remaining candidate credentials on HTTP 401/403 instead of failing on the first stored key, and support OpenCode v2.4.5 `stats --json` (`tokens` / `cost`) fields in CLI fallback.

## [0.4.4] - 2026-12-04

### Added
- **Unified quota probe interface**: Exported `probeRuntimeQuota` (from both `@yitom/acp-client` and `@yitom/acp-client/plugin`), extended `RuntimeQuotaProbeOptions` and `client.getQuota()` with `runtimeId`, `force`, `env`, `home`, `platform`, `proxySettings`, and `signal`, and added `'unavailable'` to `AcpQuotaStatus` so unauthenticated or non-subscription runtimes degrade quietly instead of raising false error badges.
- **OpenCode 2.x & OpenCode Go quota**: Updated `probeOpencodeAuth` / `probeOpencodeQuota` to read OpenCode 2.x `opencode.db` (`credential` SQLite table via `node:sqlite`) alongside 1.x `auth.json`, query `https://opencode.ai/zen/go/v1/usage` for 5-hour/weekly/monthly Go windows, wire `opencode-v2`, and augment `PATH` for GUI processes.
- **Antigravity CLI (`/usage`) quota**: Implemented `probeAntigravityCliQuota` via `agy -p /usage --output-format json --print-timeout 20s` with `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `>= 1.1.11` version gate, permanent turn-execution safety latch, epoch-0 timestamp filtering, and multi-pool (`Gemini Models`, `Claude and GPT models`) normalization.
- **Claude OAuth & unified proxy forwarding**: Added `https://api.anthropic.com/api/oauth/usage` window parsing in `probeClaudeQuota`, third-party `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` proxy guards, and shared HTTP/CONNECT proxy forwarding (`quotaFetch`) across OpenCode, Claude, Codex, and DeepSeek quota probes.

## [0.4.3] - 2026-12-04

### Added
- **Lightweight `claude-sdk` local CLI forwarding**: Exported pure `resolveClaudeCliExecutablePath`, `createClaudeSdkPlugin`, and `ClaudeAgentSdkTransportOptions` (`resolveExecutable`), allowing hosts to bundle only the lightweight `@anthropic-ai/claude-agent-sdk` JS package (~5 MB) and forward a trusted host-resolved `claude` CLI path to `pathToClaudeCodeExecutable` while still stripping untrusted `nativeOptions.pathToClaudeCodeExecutable`.
- **Zero-spawn local runtime discovery**: Added `discoverLocalRuntimes`, `discoverLocalRuntime`, `selectPreferredRuntime`, and `partitionDiscoveredRuntimes` to probe installed CLIs, optional SDK packages, and auth readiness without spawning child processes.

## [0.4.2] - 2026-12-03

### Added
- **Codex native session controls**: Exposed `modes` (`read-only`, `auto`, `full-access`) and `session/set_mode` (mapping to `approvalPolicy` + `sandboxPolicy` on `turn/start` with `current_mode_update`), Fast / Service Tier parsing (`serviceTiers` and `additionalSpeedTiers`, exposing `fast` boolean toggle or `service_tier` selector), `collaboration_mode` (`default` / `plan` passed via `collaborationMode`), and automatic `effort`/`serviceTier` reconciliation on model switches in `CodexAppServerTransport`.
- **Claude native & SDK session controls**: Exposed `modes` (`default`, `acceptEdits`, `plan`, `bypassPermissions`) on `session/new`, `session/resume`, `session/load`, and `session/fork`, implemented `session/set_mode` (`set_permission_mode` + `current_mode_update`) and early `available_commands_update` emission in `ClaudeStreamJsonTransport`, and normalized `rate_limit_event` frames into `provider_notice` (`kind: 'quota'`) across both `ClaudeStreamJsonTransport` and `ClaudeAgentSdkTransport`.

### Fixed
- **Codex quota reset timestamps**: Preserved full ISO-8601 `resetsAt` timestamps in `probeCodexQuota` instead of truncating dates to `HH:mm`, enabling accurate multi-day countdowns for weekly windows.

## [0.4.1] - 2026-12-03

### Fixed
- Use platform-specific fixtures for Kiro file URI normalization and Claude CLI flag discovery so both checks run on Windows. This npm release includes the changes listed under `0.4.0`, whose Windows CI failure prevented publication.

## [0.4.0] - 2026-12-03

### Added
- **Native runtimes.** Connect to Codex App Server, Claude Code stream JSON, and Pi JSONL RPC without an ACP bridge. The optional `claude-sdk` runtime loads the official Claude Agent SDK when selected.
- **Native session controls.** Added steering, forking, rewind, and compaction to the SDK and Sidecar. Codex supports paginated history and turn boundaries. Claude SDK supports message-based forks and file checkpoints.
- **ACP Registry and dialects.** Added runtime discovery, managed installation, and compatibility probes. Provider-specific request and notification handling covers interactive questions, MCP forms, and child session updates.
- **Agent messaging.** The optional `@yitom/acp-client/messaging` entry point adds per-session queues, request receipts, and wait results for a single Node process.

### Changed
- Exposed native notifications and server requests to SDK and Sidecar hosts. Added normalized usage and cached-token fields across ACP and native transports.
- Hardened stdio handling against non-protocol output and oversized frames.

### Fixed
- Reapply Claude SDK MCP configuration when restoring a session and pass it to forks.
- Validate Codex rewind boundaries and keep omitted Sidecar parameters compatible with existing ACP callers.

## [0.3.3] - 2026-12-02

### Changed
- **CI publish reliability**: Split the `macos-latest` test check into an independent non-blocking job so GitHub hosted macOS runner capacity shortages do not stall npm releases (Ubuntu 24/26 and Windows 24 remain required publish gates). Includes all `0.3.2` additions (`trustedMcpTools`, `setTrustedMcpTools`, and session `modes` exposure), as `0.3.2` was skipped on npm due to macOS runner queue exhaustion.

## [0.3.2] - 2026-12-02

### Added
- **Session-scoped trusted MCP tool allowlist**: Added optional `trustedMcpTools?: AcpTrustedMcpRule[]` on `createSession` and Sidecar `session/open`, plus runtime hot-update methods `AcpSessionHandle.setTrustedMcpTools()`, `AcpClient.setSessionTrustedMcpTools()`, and Sidecar RPC `session/set_trusted_mcp_tools`. Only matches structured `toolCall.name` (`mcp_<server>_<tool>` / `mcp__<server>__<tool>`) for servers registered on the session's accepted `mcpServers` (fail-closed against `mcpHealth.hasDiscoveredClient` when supplied) and exclusively selects single-use `allow_once`.
- **Permission domain helpers**: Exported `AcpTrustedMcpRule`, `AcpTrustedMcpMatch`, `extractMcpServerNames`, and `matchTrustedMcpToolPermission` from the Core API (`@yitom/acp-client`).
- **Session modes exposure**: Exported `AcpSessionMode` and `AcpSessionModes`, and surfaced `modes` from `session/new`, `session/load`, and `session/resume` on `RestoreOrCreateSessionResult`, `AcpSessionOpened`, `AcpSessionHandle`, and Sidecar `session/open`.

## [0.3.1] - 2026-12-01

### Added
- **Terminal pre-create approval & custom FS wrapping**: Added optional `onBeforeTerminalCreate` callback (`TerminalCreateApprovalRequest` / `TerminalCreateApprovalDecision`) on `AgentTransportHandlers` & `AcpClientCallbacks`, widened `HostTerminalPort.create` to allow async results, and exposed `hostFs` / `wrapFs` options on `AcpClient` & `createDefaultAcpPorts` (along with Core type exports `HostFsPort`, `HostTerminalPort`, `AcpMcpProcessRestartInput`, and `AcpDisconnectOptions`).
- **Warm process lifecycle controls**: Added `processScopeKey`, `executionContext`, `reuseWarmProcess`, `disconnect(..., { keepProcessWarm })`, and automatic single cold-start fallback when a reused warm process fails transport connect or `initialize`.
- **MCP health & recovery observability**: Exposed `activeClients`, `lastDiscoveredAt`, and typed `McpDiscoveryTimeoutError` on `McpConnectionHealth` / `AcpMcpHealthMonitor`, and wired `classifyError` + optional `onRestartProcess` (`onMcpColdRestart` callback) into `AcpMcpSessionRecovery`.

## [0.3.0] - 2026-12-01

### Added
- **ACP v1 protocol parity**: Added `elicitation/create` (form & URL), `elicitation/complete`, `logout`, `session/set_mode`, and extended `ContentBlock` prompt inputs (`text`, `image`, `audio`, `resource_link`, `resource`) across SDK and `acp-engine` Sidecar.
- **Three-tier package exports**: Split package exports into `@yitom/acp-client` (Core API), `@yitom/acp-client/plugin` (Extension API for runtime plugins & custom ports), and `@yitom/acp-client/internal` (unstable low-level Node adapters).
- **Host security hardening**:
  - Added canonical `realpath` boundary validation (`assertRealPathInsideWorkspace` / `assertRealPathInsideWorkspaceSync`) to prevent symlink, Windows junction, and dangling-symlink workspace escapes on file read/write and terminal `cwd`.
  - Replaced whole-file reads in `acpReadTextFile` with bounded chunked streaming reads and UTF-8 boundary-safe truncation via `StringDecoder`.
  - Added optional `terminalEnv` (`policy: 'inherit' | 'minimal'`, `allowedEnvKeys`, `blockedEnvKeys`, `envFilter`) for host terminal environment isolation.
- **Plugin error classification hook**: Added optional `errors?: { classifyError }` capability to `AcpRuntimePlugin` so vendor-specific error classification stays inside runtime plugins rather than `src/application/`.
- **Multi-session replay & suppression isolation**: Scoped MCP recovery and `session/load` update suppression per `sessionId`, tagged replayed `session/load` events with `isReplay: true`, and added `suppressReplayUpdates` option on `createSession` / Sidecar `session/open`.
- **Runtime support tiers**: Added `supportTier` (`'tier1-verified' | 'tier2-contract' | 'experimental'`) and `verifiedVersions` to `AcpRuntimeInfo` across all 10 built-in runtimes and Sidecar `runtimes/list`.
- **Engineering & CI**: Added root MIT `LICENSE`, macOS (`macos-latest`) CI matrix job, comment-aware import extraction in `architecture-boundaries.test.ts`, and dedicated unit test suites for `claude`, `copilot`, and `gemini` plugins.

### Changed
- Tightened `src/index.ts` (Core API) so it no longer exports raw driven adapters directly; enforced by `architecture-boundaries.test.ts` and `scripts/smoke-dist-resources.mjs`.
- Standardized runtime resolution in `resolveClientConfiguration`: validates custom `AcpRuntimeInfo` / `AcpRuntimePlugin` shapes, keeps bare `AcpRuntimeInfo` manifests self-consistent, and avoids overwriting explicit command/args overrides when cloning a registered plugin.
- Unified application-layer error and log messages in `src/application/` to English and changed overlapping `connect()` errors from `ACP_PROTOCOL_ERROR` to `INVALID_STATE` (`nextAction: 'wait'`).
- Removed remaining downstream app identifiers (`inkdown-custom`, `INKDOWN_PROVIDER_API_KEY`, `ACP_STUDIO_HOME`, and test fixture references) in favor of neutral `ACP_*` naming (`ACP_CUSTOM_PROVIDER_ID`, `ACP_CUSTOM_PROVIDER_API_KEY`, `ACP_DATA_DIR`).

### Fixed
- **Windows Antigravity CLI detection**: Detect official Windows install path `%LOCALAPPDATA%\agy\bin\agy.exe` ahead of legacy `%LOCALAPPDATA%\antigravity\agy.exe` in `resolveAntigravityCliCommand`.

## [0.2.2] - 2026-11-30

### Added
- Unified ACP session management (`listSessions`, `closeSession`, `deleteSession`, `restorePolicy: 'restore-only'`, `openReport`) and typed session event subscriptions (`onSessionEvent`, `subscribeSession`).
- Added `hostCapabilities` handshake negotiation and enforcement (`readTextFile`, `writeTextFile`, `terminal`).
- Added black-box SDK lifecycle integration tests over real stdio.

### Changed
- Split `AcpClientEngine` and `sidecar/main.ts` into focused modules (`client-configuration`, `client-connection`, `client-sessions`, `client-resources`, `client-session-events`, and sidecar `router` / `connection` / `sessions` / `permissions`).

## [0.2.1] - 2026-11-27

### Changed
- Refined `RuntimeRegistryPort` read-only vs mutable contracts, tightened `architecture-boundaries.test.ts`, and updated API reference docs.

## [0.2.0] - 2026-11-27

### Changed (Breaking)
- Adopted Hexagonal Architecture (`domain`, `ports`, `application`, `adapters/driving`, `adapters/driven`, `bootstrap`) guarded by automated boundary tests.
- Replaced per-runtime adapter hooks with unified, self-contained `AcpRuntimePlugin` and isolated `createRuntimeRegistry()` / `createBuiltinRuntimeRegistry()`.
- Migrated OpenCode quota probing to the official CLI path and removed legacy Inkdown-specific MCP/contract leftovers.

## [0.1.16] - 2026-11-24

### Added
- Native activity-based prompt timeout (`idleTimeoutMs` / `maxDurationMs`) with automatic pause during user permission prompts.
- Removed hardcoded client identity defaults.

## [0.1.15] - 2026-11-22

### Added
- Native `antigravity-cli` (`agy acp`) runtime integration, CLI path discovery, and quota probe interface.
- Generic MCP long-session recovery (`McpConnectionHealth` / `AcpMcpSessionRecovery`), session-level Code Mode (PTC) negotiation, and DeepSeek DSH platform quota probing.
