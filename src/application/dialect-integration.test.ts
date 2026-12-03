import { describe, expect, it, vi } from 'vitest'
import { emptyAcpAuthPreflight, ok } from '../domain/contracts'
import type { AcpSessionEvent } from '../domain/session/session-events'
import type {
  AcpRuntimePlugin,
  AgentRpcEndpoint,
  AgentTransportHandlers,
  ManagedAgentProcess,
  RuntimeRegistryPort,
} from '../ports'
import { AcpClientEngine, type AcpClientEnginePorts } from './acp-client-engine'

function createTestRegistry(plugin: AcpRuntimePlugin): RuntimeRegistryPort {
  const map = new Map<string, AcpRuntimePlugin>([[plugin.id, plugin]])
  return {
    register(p) {
      map.set(p.id, p)
      return this
    },
    get: (id) => map.get(id),
    resolve: (id) => map.get(id) ?? plugin,
    list: () => [...map.values()],
    listManifests: () => [...map.values()].map((p) => p.manifest),
    findManifest: (id) => map.get(id)?.manifest,
    getDefaultManifest: () => plugin.manifest,
    resolveResourceEligibility: () => ({ eligible: false, reason: 'runtime-not-verified' }),
    isSupportedBridgeVersion: () => ({ eligible: false, reason: 'runtime-not-verified' }),
    clone: () => createTestRegistry(plugin),
  }
}

describe('RuntimeDialectCapability integration in AcpClientEngine', () => {
  it('blocks trustedMcpTools auto-approval when dialect marks a permission request nonAutoApprovable', async () => {
    const plugin: AcpRuntimePlugin = {
      id: 'dialect-agent',
      manifest: {
        id: 'dialect-agent',
        name: 'Dialect Agent',
        description: 'Test runtime with dialect',
        command: 'dialect-agent',
        args: ['acp'],
        requiredEnvKeys: [],
      },
      auth: { probeAuth: emptyAcpAuthPreflight, tryDirectSessionFirst: true },
      dialect: {
        transformPermissionRequest: ({ params }) => {
          const toolCall = params.toolCall as { toolCallId?: string } | undefined
          if (toolCall?.toolCallId?.startsWith('interaction_')) {
            return {
              kind: 'question',
              nonAutoApprovable: true,
              securityWarning: { title: 'Interactive prompt', message: 'Requires user choice' },
            }
          }
          return undefined
        },
        normalizeToolCallUpdate: (update) => {
          const rawInput = update.rawInput as Record<string, unknown> | undefined
          if (rawInput && typeof rawInput.CommandLine === 'string' && !rawInput.command) {
            return { ...update, rawInput: { ...rawInput, command: rawInput.CommandLine } }
          }
          return undefined
        },
        transformSessionUpdate: ({ sessionId, raw }) => {
          const update = raw.update as { sessionUpdate?: string; content?: { text?: string } } | undefined
          if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.text === 'WARN_QUOTA') {
            return {
              events: [
                {
                  type: 'provider_notice',
                  kind: 'quota',
                  sessionId,
                  message: 'Quota reached',
                  raw,
                },
              ],
            }
          }
          return undefined
        },
      },
    }

    let capturedHandlers: AgentTransportHandlers | undefined
    const fakeProcess: ManagedAgentProcess = {
      id: 'proc-1',
      runtimeId: plugin.id,
      pid: 1001,
      isAlive: () => true,
      kill: vi.fn(),
    }

    const fakeEndpoint: AgentRpcEndpoint = {
      async request<T = unknown>(method: string): Promise<T> {
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            authMethods: [],
            agentInfo: { name: 'dialect-agent', version: '1.0.0' },
            agentCapabilities: {},
          } as T
        }
        if (method === 'session/new') {
          return { sessionId: 'sess-1', configOptions: [] } as T
        }
        throw new Error(`Unexpected RPC: ${method}`)
      },
      async requestWithActivity<T = unknown>(): Promise<T> {
        return { stopReason: 'end_turn' } as T
      },
      async notify(): Promise<void> {},
      async closeSessions(): Promise<string[]> {
        return []
      },
      createActivityController: () => ({ touch: () => {}, pause: () => () => {} }),
    }

    const ports: AcpClientEnginePorts = {
      runtimeRegistry: createTestRegistry(plugin),
      transport: {
        connect: ({ handlers }) => {
          capturedHandlers = handlers
          return { endpoint: fakeEndpoint, close: vi.fn() }
        },
      },
      processLauncher: {
        launch: () => fakeProcess,
        tryReuse: () => ({ status: 'miss' }),
      },
      proxyStore: {
        read: async () => ({ enabled: false, host: '127.0.0.1', port: 7897 }),
        save: async (s) => ok(s),
        buildSpawnEnv: () => ({ env: {}, envRemove: [] }),
      },
      paths: { getDefaultDataDir: () => '/tmp/acp-dialect-test' },
      resources: {
        isAbsolutePath: (p) => p.startsWith('/'),
        readResourcesDir: () => ({ directoryReadable: false, rules: null, skills: [], warnings: [] }),
        readRulesText: () => null,
        digestResources: () => null,
        createSessionConfigHome: async () => {
          throw new Error('unused')
        },
        buildSkillsMcpServer: () => null,
      },
      defaultClientVersion: '0.0.0-test',
      defaultMaxReadBytes: 1024 * 1024,
      generateScopeKey: () => 'scope-1',
    }

    const onPermissionRequest = vi.fn(async () => ({ outcome: 'selected' as const, optionId: 'user-choice' }))
    const receivedEvents: AcpSessionEvent[] = []
    const rawUpdates: Record<string, unknown>[] = []

    const engine = new AcpClientEngine(
      {
        runtime: plugin,
        workspaceRoot: '/workspace',
        callbacks: {
          onPermissionRequest,
          onSessionEvent: (event) => receivedEvents.push(event),
          onSessionUpdate: (raw) => rawUpdates.push(raw),
        },
      },
      ports,
    )

    const connected = await engine.connect()
    expect(connected.ok).toBe(true)

    const created = await engine.createSession({
      mcpServers: [{ name: 'montree', type: 'http', url: 'http://127.0.0.1:9000/mcp' }],
      trustedMcpTools: [{ serverName: 'montree', tools: '*' }],
    })
    expect(created.ok).toBe(true)
    expect(capturedHandlers).toBeDefined()

    // 1. Even with a wildcard trusted MCP tool match, nonAutoApprovable question requests must prompt the user.
    const questionOutcome = await capturedHandlers!.onPermission({
      sessionId: 'sess-1',
      params: {
        toolCall: { toolCallId: 'interaction_1', name: 'mcp_montree_read_doc', title: 'Confirm?' },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Yes' },
          { optionId: 'user-choice', kind: 'allow_once', name: 'No' },
        ],
      },
      signal: new AbortController().signal,
    })
    expect(questionOutcome).toEqual({ outcome: 'selected', optionId: 'user-choice' })
    expect(onPermissionRequest).toHaveBeenCalledTimes(1)
    expect(onPermissionRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'question',
        nonAutoApprovable: true,
        securityWarning: { title: 'Interactive prompt', message: 'Requires user choice' },
      }),
    )

    // 2. Standard trusted MCP tool permission still auto-approves without prompting the user.
    const autoOutcome = await capturedHandlers!.onPermission({
      sessionId: 'sess-1',
      params: {
        toolCall: { toolCallId: 'tool_1', name: 'mcp_montree_read_doc', title: 'Read document' },
        options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' }],
      },
      signal: new AbortController().signal,
    })
    expect(autoOutcome).toEqual({ outcome: 'selected', optionId: 'allow_once' })
    expect(onPermissionRequest).toHaveBeenCalledTimes(1)

    // 3. Tool call normalization and dialect-derived provider_notice events flow cleanly.
    capturedHandlers!.onSessionUpdate({
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'cmd-1',
        status: 'in_progress',
        rawInput: { CommandLine: 'ls -la' },
      },
    })
    capturedHandlers!.onSessionUpdate({
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'WARN_QUOTA' },
      },
    })

    expect(rawUpdates[0]).toEqual({
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'cmd-1',
        status: 'in_progress',
        rawInput: { CommandLine: 'ls -la', command: 'ls -la' },
      },
    })
    expect(receivedEvents).toContainEqual(
      expect.objectContaining({
        type: 'provider_notice',
        kind: 'quota',
        sessionId: 'sess-1',
        message: 'Quota reached',
      }),
    )

    await engine.disconnect()
    expect(engine.isConnected).toBe(false)
  })
})
