import { afterEach, describe, expect, it } from 'vitest'
import { agent, client, methods } from '@agentclientprotocol/sdk'
import { McpConnectionHealth } from '../../../domain/transport/connection-health'
import {
  createSdkRequestActivityController,
  sdkRequest,
  sdkRequestWithActivity,
} from '../../driven/transport/sdk-client'
import { AcpClient } from './acp-client'

const live: AcpClient[] = []
afterEach(async () => {
  await Promise.all(live.splice(0).map((owner) => owner.disconnect()))
})

/** Real ACP in-memory peer wired cleanly through Hexagonal ports; no OS process startup. */
async function setup() {
  const calls: string[] = []
  const peer = agent({ name: 'mcp-recovery-peer' })
  const app = client({ name: 'sdk-mcp-test' })
  const health = new McpConnectionHealth()
  const transport = {}
  peer.onRequest(methods.agent.initialize, async () => ({
    protocolVersion: 1,
    agentCapabilities: { sessionCapabilities: { resume: {} } },
  }))
  peer.onRequest(methods.agent.session.new, async () => {
    calls.push('new')
    return { sessionId: 'kept-session' }
  })
  let resume: () => Promise<object> = async () => {
    calls.push('resume')
    health.discovered({})
    return {}
  }
  peer.onRequest(methods.agent.session.resume, () => resume())
  peer.onRequest(methods.agent.session.prompt, async (ctx) => {
    calls.push('prompt')
    expect(ctx.params.sessionId).toBe('kept-session')
    expect(ctx.params.prompt).toEqual([{ type: 'text', text: 'one user message' }])
    return { stopReason: 'end_turn' as const }
  })

  const owner = new AcpClient({
    workspaceRoot: process.cwd(),
    ports: {
      processLauncher: {
        launch: () => ({
          id: 'in-memory-peer',
          runtimeId: 'codex-acp',
          isAlive: () => true,
          kill: () => undefined,
        }),
        tryReuse: () => ({ status: 'miss' }),
      },
      transport: {
        connect: () => {
          const connection = app.connect(peer)
          return {
            endpoint: {
              request: <T = unknown>(
                method: string,
                params?: unknown,
                options?: { timeoutMs?: number; cancellationSignal?: AbortSignal },
              ) =>
                options?.cancellationSignal
                  ? connection.agent.request<T, unknown>(method, params, {
                      cancellationSignal: options.cancellationSignal,
                    })
                  : sdkRequest<T, unknown>(connection.agent, method, params, options?.timeoutMs),
              requestWithActivity: <T = unknown>(method: string, params: unknown, options?: any) =>
                sdkRequestWithActivity<T, unknown>(connection.agent, method, params, options),
              notify: (method: string, params?: unknown) => connection.agent.notify(method, params),
              closeSessions: async () => [],
              createActivityController: createSdkRequestActivityController,
            },
            rawAgent: connection.agent,
            close: () => connection.close(),
          }
        },
      },
    },
  })

  const connected = await owner.connect()
  if (!connected.ok) throw new Error(connected.error.message)
  live.push(owner)
  return {
    owner,
    health,
    transport,
    calls,
    setResume: (callback: typeof resume) => {
      resume = callback
    },
  }
}

describe('AcpClient automatic MCP recovery', () => {
  it('recovers before prompt through the public session handle', async () => {
    const { owner, health, transport, calls } = await setup()
    const opened = await owner.createSession({
      mcpServers: [{ name: 'host', command: 'server', args: [], env: [] }],
      mcpHealth: health,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) throw new Error(opened.error.message)
    health.discovered(transport)
    health.closed(transport)
    const response = await opened.value.prompt('one user message')
    expect(response.ok).toBe(true)
    expect(calls).toEqual(['new', 'resume', 'prompt'])
    await opened.value.prompt('one user message')
    expect(calls).toEqual(['new', 'resume', 'prompt', 'prompt'])
  })

  it('blocks user input if restore fails and never creates another session', async () => {
    const { owner, setResume, health, transport, calls } = await setup()
    setResume(async () => {
      calls.push('resume')
      throw new Error('restore unavailable')
    })
    const opened = await owner.createSession({
      mcpServers: [{ name: 'host', command: 'server', args: [], env: [] }],
      mcpHealth: health,
    })
    if (!opened.ok) throw new Error(opened.error.message)
    health.discovered(transport)
    health.closed(transport)
    const result = await opened.value.prompt('one user message')
    expect(!result.ok && result.error.message).toContain('reconnect')
    expect(calls).toEqual(['new', 'resume'])
  })

  it('cancels a pending recovery through the public session handle', async () => {
    const { owner, setResume, health, transport, calls } = await setup()
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    setResume(async () => {
      calls.push('resume')
      entered()
      return {}
    })
    const opened = await owner.createSession({
      mcpServers: [{ name: 'host', command: 'server', args: [], env: [] }],
      mcpHealth: health,
    })
    if (!opened.ok) throw new Error(opened.error.message)
    health.discovered(transport)
    health.closed(transport)
    const pending = opened.value.prompt('one user message')
    await started
    await opened.value.cancel()
    const result = await pending
    expect(!result.ok && result.error.code).toBe('CANCELLED')
    expect(calls).toEqual(['new', 'resume'])
  })
})

describe('AcpClient session-scoped trustedMcpTools & modes', () => {
  it('auto-approves only allowlisted session MCP tools without suppressing other permission prompts', async () => {
    const peer = agent({ name: 'agy-like-peer' })
    const app = client({ name: 'sdk-trusted-mcp-test' })
    const health = new McpConnectionHealth()
    const promptedTools: string[] = []
    let registeredPermissionHandler: ((params: Record<string, unknown>) => Promise<unknown>) | undefined

    peer.onRequest(methods.agent.initialize, async () => ({
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {} } },
    }))
    peer.onRequest(methods.agent.session.new, async () => ({
      sessionId: 'agy-session-1',
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'accept-edits', name: 'Accept edits' },
        ],
      },
    }))
    peer.onRequest(methods.agent.session.prompt, async (ctx) => {
      const targetTool = (ctx.params.prompt[0] as { text?: string })?.text ?? ''
      const res = await registeredPermissionHandler?.({
        sessionId: ctx.params.sessionId,
        toolCall: { toolCallId: 'tc-1', name: targetTool, rawInput: { path: targetTool }, title: `Run ${targetTool}`, kind: 'other' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      })
      return { stopReason: 'end_turn' as const, _meta: { permissionResult: res } }
    })

    const owner = new AcpClient({
      workspaceRoot: process.cwd(),
      callbacks: {
        onPermissionRequest: async ({ params }) => {
          const name = (params.toolCall as { name?: string } | undefined)?.name ?? 'unknown'
          promptedTools.push(name)
          return { outcome: 'selected', optionId: 'deny' }
        },
      },
      ports: {
        processLauncher: {
          launch: () => ({ id: 'in-mem', runtimeId: 'antigravity-cli', isAlive: () => true, kill: () => undefined }),
          tryReuse: () => ({ status: 'miss' }),
        },
        transport: {
          connect: ({ handlers }) => {
            const connection = app.connect(peer)
            registeredPermissionHandler = (params) =>
              handlers.onPermission({
                sessionId: typeof params.sessionId === 'string' ? params.sessionId : undefined,
                params,
                signal: new AbortController().signal,
              })
            return {
              endpoint: {
                request: <T = unknown>(method: string, params?: unknown) =>
                  sdkRequest<T, unknown>(connection.agent, method, params),
                requestWithActivity: <T = unknown>(method: string, params: unknown, options?: any) =>
                  sdkRequestWithActivity<T, unknown>(connection.agent, method, params, options),
                notify: (method: string, params?: unknown) => connection.agent.notify(method, params),
                closeSessions: async () => [],
                createActivityController: createSdkRequestActivityController,
              },
              rawAgent: connection.agent,
              close: () => connection.close(),
            }
          },
        },
      },
    })

    const connected = await owner.connect()
    expect(connected.ok).toBe(true)
    live.push(owner)

    const opened = await owner.createSession({
      mcpServers: [{ name: 'montree', command: 'node', args: ['mcp.js'], env: [] }],
      mcpHealth: health,
      trustedMcpTools: [{ serverName: 'montree', tools: ['montree_ping'] }],
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) throw new Error(opened.error.message)

    // Exposes session modes reported by the agent
    expect(opened.value.modes).toEqual({
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'accept-edits', name: 'Accept edits' },
      ],
    })

    // Before mcpHealth observes client discovery, fail closed and prompt user
    const beforeDiscovery = await opened.value.prompt('mcp_montree_montree_ping')
    expect(beforeDiscovery.ok).toBe(true)
    expect((beforeDiscovery.ok && (beforeDiscovery.value as any)._meta.permissionResult)).toEqual({
      outcome: 'selected',
      optionId: 'deny',
    })
    expect(promptedTools).toEqual(['mcp_montree_montree_ping'])

    // After MCP client is discovered, allowlisted tool is auto-approved without invoking UI callback
    health.discovered({})
    const allowed = await opened.value.prompt('mcp_montree_montree_ping')
    expect(allowed.ok).toBe(true)
    expect(allowed.ok && (allowed.value as any)._meta.permissionResult).toEqual({
      outcome: 'selected',
      optionId: 'allow',
    })
    expect(promptedTools).toEqual(['mcp_montree_montree_ping'])

    // Unlisted tool or shell command still prompts the user
    const otherTool = await opened.value.prompt('run_command')
    expect(otherTool.ok).toBe(true)
    expect(otherTool.ok && (otherTool.value as any)._meta.permissionResult).toEqual({
      outcome: 'selected',
      optionId: 'deny',
    })
    expect(promptedTools).toEqual(['mcp_montree_montree_ping', 'run_command'])

    // Dynamically disabling trustedMcpTools takes effect immediately without restarting the agent
    expect(opened.value.setTrustedMcpTools([]).ok).toBe(true)
    const afterDisable = await opened.value.prompt('mcp_montree_montree_ping')
    expect(afterDisable.ok).toBe(true)
    expect(afterDisable.ok && (afterDisable.value as any)._meta.permissionResult).toEqual({
      outcome: 'selected',
      optionId: 'deny',
    })
    expect(promptedTools).toEqual(['mcp_montree_montree_ping', 'run_command', 'mcp_montree_montree_ping'])

    const run = async (tool: string) => {
      const result = await opened.value.prompt(tool)
      if (!result.ok) throw new Error(result.error.message)
      return (result.value as any)._meta.permissionResult.optionId
    }
    expect(opened.value.setPermissionMode('auto').ok).toBe(true)
    expect(await run('run_command')).toBe('allow')
    expect(await run('read_file')).toBe('allow')
    expect(promptedTools).toHaveLength(3)
    expect(opened.value.setPermissionMode('unknown' as never).ok).toBe(false)
    expect(opened.value.setPermissionMode('manual').ok).toBe(true)
    expect(await run('run_command')).toBe('deny')
    expect(promptedTools).toHaveLength(4)
  })
})
