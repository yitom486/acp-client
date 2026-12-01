import { describe, expect, it, vi } from 'vitest'
import { emptyAcpAuthPreflight, ok } from '../domain/contracts'
import type {
  AcpRuntimePlugin,
  AgentRpcEndpoint,
  AgentTransportHandlers,
  ManagedAgentProcess,
  RuntimeRegistryPort,
} from '../ports'
import { AcpClientEngine, type AcpClientEnginePorts } from './acp-client-engine'

function createFakeRegistry(plugin: AcpRuntimePlugin): RuntimeRegistryPort {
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
    clone: () => createFakeRegistry(plugin),
  }
}

describe('AcpClientEngine (pure in-memory hexagonal core test — zero OS processes, zero disk IO)', () => {
  it('runs connect -> authenticate -> createSession -> prompt -> cancel -> disconnect purely through fake ports', async () => {
    const customPlugin: AcpRuntimePlugin = {
      id: 'fake-agent',
      manifest: {
        id: 'fake-agent',
        name: 'Fake Agent',
        description: 'Pure in-memory test runtime',
        command: 'fake-agent',
        args: ['acp'],
        requiredEnvKeys: [],
      },
      auth: { probeAuth: emptyAcpAuthPreflight },
      quota: {
        probeQuota: async () => ({
          runtimeId: 'fake-agent',
          provider: 'Fake',
          status: 'ok',
          updatedAt: Date.now(),
        }),
      },
    }

    let capturedHandlers: AgentTransportHandlers | undefined
    let authenticated = false
    const rpcCalls: Array<{ method: string; params: unknown }> = []
    const killed = vi.fn()
    const closed = vi.fn()
    const closingSession = Promise.withResolvers<void>()
    const allowSessionClose = Promise.withResolvers<void>()

    const fakeProcess: ManagedAgentProcess = {
      id: 'fake-proc-1',
      runtimeId: 'fake-agent',
      pid: 4242,
      isAlive: () => true,
      kill: killed,
    }

    const fakeEndpoint: AgentRpcEndpoint = {
      async request<T = unknown>(method: string, params?: unknown): Promise<T> {
        rpcCalls.push({ method, params })
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            authMethods: [{ id: 'oauth-personal', name: 'OAuth' }],
            agentInfo: { name: 'fake', version: '1.0.0' },
            agentCapabilities: { sessionCapabilities: { close: {} } },
          } as T
        }
        if (method === 'authenticate') {
          authenticated = true
          return {} as T
        }
        if (method === 'session/new') {
          if (!authenticated) throw new Error('Authentication required')
          return { sessionId: 'sess-1', configOptions: [] } as T
        }
        if (method === 'session/set_config_option') {
          return { configOptions: [] } as T
        }
        throw new Error(`Unexpected RPC: ${method}`)
      },
      async requestWithActivity<T = unknown>(method: string, params: unknown): Promise<T> {
        rpcCalls.push({ method, params })
        capturedHandlers?.onSessionUpdate({
          sessionId: 'sess-1',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'review', description: 'Code review' }],
          },
        })
        capturedHandlers?.onSessionUpdate({
          sessionId: 'sess-1',
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' },
        })
        capturedHandlers?.onSessionUpdate({
          sessionId: 'sess-1',
          update: { sessionUpdate: 'config_option_update', configOptions: [{ configId: 'model', currentValue: 'a' }] },
        })
        return { stopReason: 'end_turn' } as T
      },
      async notify(method: string, params?: unknown): Promise<void> {
        rpcCalls.push({ method, params })
      },
      async closeSessions(sessionIds: Iterable<string>): Promise<string[]> {
        rpcCalls.push({ method: 'session/close', params: [...sessionIds] })
        closingSession.resolve()
        await allowSessionClose.promise
        return []
      },
      createActivityController() {
        return { touch: () => undefined, pause: () => () => undefined }
      },
    }

    const fakePorts: AcpClientEnginePorts = {
      runtimeRegistry: createFakeRegistry(customPlugin),
      processLauncher: {
        launch: () => fakeProcess,
        tryReuse: () => ({ status: 'miss' }),
      },
      transport: {
        connect({ handlers }) {
          capturedHandlers = handlers
          return { endpoint: fakeEndpoint, close: closed }
        },
      },
      proxyStore: {
        read: async () => ({ enabled: false, host: '127.0.0.1', port: 7897 }),
        save: async (s) => ok(s),
        buildSpawnEnv: () => ({ env: {}, envRemove: [] }),
      },
      paths: { getDefaultDataDir: () => '/memory/acp-client' },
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
      defaultClientVersion: '0.2.0-test',
      defaultMaxReadBytes: 1024 * 1024,
      generateScopeKey: () => 'fake-scope',
    }

    const engine = new AcpClientEngine(
      { runtime: customPlugin, workspaceRoot: '/memory/workspace' },
      fakePorts,
    )

    expect((await engine.connect()).ok).toBe(true)
    expect(engine.isConnected).toBe(true)

    // Unauthenticated session/new returns UNAUTHORIZED
    const unauth = await engine.createSession()
    expect(unauth).toMatchObject({ ok: false, error: { code: 'UNAUTHORIZED' } })

    // Authenticate and open session
    expect(await engine.authenticate('oauth-personal')).toEqual({ ok: true, value: undefined })
    const opened = await engine.createSession()
    expect(opened).toMatchObject({ ok: true, value: { sessionId: 'sess-1', restoreMethod: 'new' } })

    // Prompt + passive available_commands observation
    const listener = vi.fn()
    const irrelevantListener = vi.fn()
    const unsubscribe = engine.subscribeSession('sess-1', listener)
    engine.subscribeSession('other-session', irrelevantListener)
    const prompted = await engine.promptSession('sess-1', 'hello')
    expect(prompted).toEqual({ ok: true, value: { stopReason: 'end_turn' } })
    expect(engine.getAvailableCommands('sess-1')).toEqual([
      { name: 'review', description: 'Code review' },
    ])
    expect(listener.mock.calls.map(([event]) => event)).toMatchObject([
      { type: 'update', updateType: 'available_commands_update', sessionId: 'sess-1' },
      { type: 'tool_call', phase: 'updated', toolCallId: 'tool-1', status: 'completed', sessionId: 'sess-1' },
      { type: 'config_options', options: [{ configId: 'model', currentValue: 'a' }], sessionId: 'sess-1' },
      { type: 'prompt_finished', stopReason: 'end_turn', sessionId: 'sess-1' },
    ])
    expect(irrelevantListener).not.toHaveBeenCalled()
    unsubscribe()
    await engine.promptSession('sess-1', 'another prompt')
    expect(listener).toHaveBeenCalledTimes(4)

    // Quota probe through plugin port
    const quota = await engine.getQuota('sess-1')
    expect(quota?.runtimeId).toBe('fake-agent')

    // Cancel + graceful disconnect closes owned sessions & kills process
    expect(await engine.cancelSession('sess-1')).toEqual({ ok: true, value: undefined })
    const previousHandlers = capturedHandlers
    const disconnecting = engine.disconnect()
    await closingSession.promise
    const reconnecting = engine.connect()
    try {
      expect(engine.disconnect()).toBe(disconnecting)
      expect(rpcCalls.filter(call => call.method === 'initialize')).toHaveLength(1)
      expect(closed).not.toHaveBeenCalled()
    } finally {
      allowSessionClose.resolve()
    }
    await disconnecting
    expect(await reconnecting).toMatchObject({ ok: true })
    expect(engine.isConnected).toBe(true)
    expect(rpcCalls.filter(call => call.method === 'initialize')).toHaveLength(2)
    previousHandlers?.onSessionUpdate({
      sessionId: 'sess-1',
      update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'stale' }] },
    })
    expect(engine.getAvailableCommands('sess-1')).toBeUndefined()
    await engine.disconnect()
    expect(engine.isConnected).toBe(false)
    expect(closed).toHaveBeenCalledTimes(2)
    expect(killed).toHaveBeenCalledTimes(2)
    expect(rpcCalls).toContainEqual({ method: 'session/close', params: ['sess-1'] })
  })

  it('skips closeSessions RPC and clears handle when child process exits unexpectedly', async () => {
    const customPlugin: AcpRuntimePlugin = {
      id: 'crash-agent',
      manifest: {
        id: 'crash-agent',
        name: 'Crash Agent',
        description: 'Unexpected exit test',
        command: 'crash-agent',
        args: [],
        requiredEnvKeys: [],
      },
      auth: { probeAuth: emptyAcpAuthPreflight },
    }

    let alive = true
    let triggerExit: ((code: number | null, signal: string | null) => void) | undefined
    const closeSessions = vi.fn(async () => [])
    const kill = vi.fn()
    const logs: Array<{ level: string; message: string }> = []

    const fakePorts: AcpClientEnginePorts = {
      runtimeRegistry: createFakeRegistry(customPlugin),
      processLauncher: {
        launch: ({ onExit }) => {
          triggerExit = onExit
          return {
            id: 'proc-crash',
            runtimeId: 'crash-agent',
            pid: 9999,
            isAlive: () => alive,
            kill,
          }
        },
        tryReuse: () => ({ status: 'miss' }),
      },
      transport: {
        connect: () => ({
          endpoint: {
            async request<T = unknown>(method: string): Promise<T> {
              if (method === 'initialize') {
                return {
                  protocolVersion: 1,
                  authMethods: [],
                  agentInfo: { name: 'crash', version: '1.0.0' },
                  agentCapabilities: { sessionCapabilities: { close: {} } },
                } as T
              }
              if (method === 'session/new') return { sessionId: 's-crash', configOptions: [] } as T
              throw new Error(`Unexpected RPC: ${method}`)
            },
            requestWithActivity: async <T = unknown>() => ({} as T),
            notify: async () => undefined,
            closeSessions,
            createActivityController: () => ({ touch: () => undefined, pause: () => () => undefined }),
          },
          close: () => undefined,
        }),
      },
      proxyStore: {
        read: async () => ({ enabled: false, host: '127.0.0.1', port: 7897 }),
        save: async (s) => ok(s),
        buildSpawnEnv: () => ({ env: {}, envRemove: [] }),
      },
      paths: { getDefaultDataDir: () => '/memory/acp-client' },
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
      defaultClientVersion: '0.2.2-test',
      defaultMaxReadBytes: 1024,
      generateScopeKey: () => 'crash-scope',
    }

    const engine = new AcpClientEngine(
      {
        runtime: customPlugin,
        workspaceRoot: '/memory/workspace',
        callbacks: {
          onLog: (level, message) => logs.push({ level, message }),
        },
      },
      fakePorts,
    )

    expect((await engine.connect()).ok).toBe(true)
    expect((await engine.createSession()).ok).toBe(true)

    alive = false
    triggerExit?.(1, null)
    await engine.disconnect()

    expect(closeSessions).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
    expect(logs.some((entry) => entry.message.includes('Session close failed'))).toBe(false)
  })

  it('honors plugin resources.allowSessionMetaWithIsolatedConfig without hardcoding runtime ids', async () => {
    const createPlugin = (id: string, allowSessionMetaWithIsolatedConfig: boolean): AcpRuntimePlugin => ({
      id,
      manifest: {
        id,
        name: id,
        description: 'Isolated config test',
        command: id,
        args: [],
        requiredEnvKeys: [],
      },
      auth: { probeAuth: emptyAcpAuthPreflight },
      resources: {
        capability: { entry: '_meta.customResources', strategy: 'native-session', configHome: null },
        supportedBridgeVersions: ['1.0.0'],
        sessionMeta: (dir) => ({ customResources: { dir } }),
        allowSessionMetaWithIsolatedConfig,
        sessionConfigLayout: {
          kind: 'simple-config',
          rulesFileName: 'AGENTS.md',
          nativeRules: false,
          buildEnv: ({ configDir }) => ({ CUSTOM_DIR: configDir }),
        },
      },
    })

    const run = async (allow: boolean) => {
      const plugin = createPlugin(allow ? 'custom-allow' : 'custom-deny', allow)
      let capturedSessionParams: Record<string, unknown> | undefined
      const engine = new AcpClientEngine(
        {
          runtime: plugin,
          workspaceRoot: '/memory/workspace',
          resources: { directory: '/memory/resources', configurationScope: 'session' },
        },
        {
          runtimeRegistry: createFakeRegistry(plugin),
          processLauncher: {
            launch: () => ({ id: 'p', runtimeId: plugin.id, pid: 1, isAlive: () => true, kill: () => undefined }),
            tryReuse: () => ({ status: 'miss' }),
          },
          transport: {
            connect: () => ({
              endpoint: {
                async request<T = unknown>(method: string, params?: unknown): Promise<T> {
                  if (method === 'initialize') {
                    return { protocolVersion: 1, authMethods: [], agentInfo: { name: plugin.id, version: '1.0.0' } } as T
                  }
                  if (method === 'session/new') {
                    capturedSessionParams = params as Record<string, unknown>
                    return { sessionId: 's-1' } as T
                  }
                  throw new Error(`Unexpected RPC: ${method}`)
                },
                requestWithActivity: async <T = unknown>() => ({} as T),
                notify: async () => undefined,
                closeSessions: async () => [],
                createActivityController: () => ({ touch: () => undefined, pause: () => () => undefined }),
              },
              close: () => undefined,
            }),
          },
          proxyStore: {
            read: async () => ({ enabled: false, host: '127.0.0.1', port: 7897 }),
            save: async (s) => ok(s),
            buildSpawnEnv: () => ({ env: {}, envRemove: [] }),
          },
          paths: { getDefaultDataDir: () => '/memory/acp-client' },
          resources: {
            isAbsolutePath: (p) => p.startsWith('/'),
            readResourcesDir: () => ({ directoryReadable: true, rules: null, skills: [], warnings: [] }),
            readRulesText: () => null,
            digestResources: () => 'digest-1',
            createSessionConfigHome: async () => ({
              directory: '/memory/tmp-config',
              rulesFile: '/memory/tmp-config/AGENTS.md',
              nativeRules: false,
              env: { CUSTOM_DIR: '/memory/tmp-config' },
              dispose: async () => undefined,
            }),
            buildSkillsMcpServer: () => null,
          },
          defaultClientVersion: '0.2.2-test',
          defaultMaxReadBytes: 1024,
          generateScopeKey: () => 'iso-scope',
        },
      )
      expect((await engine.connect()).ok).toBe(true)
      expect((await engine.createSession()).ok).toBe(true)
      await engine.disconnect()
      return capturedSessionParams
    }

    expect((await run(true))?._meta).toEqual({ customResources: { dir: '/memory/resources' } })
    expect((await run(false))?._meta).toBeUndefined()
  })

  it('delegates error classification to plugin.errors.classifyError and returns INVALID_STATE when connect overlaps', async () => {
    const plugin: AcpRuntimePlugin = {
      id: 'vendor-err-agent',
      manifest: {
        id: 'vendor-err-agent',
        name: 'Vendor Err Agent',
        description: 'Error classification test',
        command: 'vendor-err',
        args: [],
        requiredEnvKeys: [],
      },
      auth: { probeAuth: emptyAcpAuthPreflight },
      errors: {
        classifyError: (error, ctx) => {
          const msg = error instanceof Error ? error.message : String(error)
          if (msg.includes('vault sealed')) {
            return { kind: 'auth_required', code: 'UNAUTHORIZED', nextAction: 'authenticate' }
          }
          if (ctx.stage === 'prompt' && msg.includes('quota exhausted')) {
            return { kind: 'rate_limited', code: 'FORBIDDEN', nextAction: 'check_runtime' }
          }
          return undefined
        },
      },
    }

    let resolvePrompt!: (value: unknown) => void
    const engine = new AcpClientEngine(
      { runtime: plugin, workspaceRoot: '/memory/workspace' },
      {
        runtimeRegistry: createFakeRegistry(plugin),
        processLauncher: {
          launch: () => ({ id: 'p', runtimeId: plugin.id, pid: 1, isAlive: () => true, kill: () => undefined }),
          tryReuse: () => ({ status: 'miss' }),
        },
        transport: {
          connect: () => ({
            endpoint: {
              async request<T = unknown>(method: string): Promise<T> {
                if (method === 'initialize') {
                  return { protocolVersion: 1, authMethods: [], agentInfo: { name: plugin.id, version: '1.0.0' } } as T
                }
                if (method === 'session/new') throw new Error('vault sealed by vendor')
                throw new Error(`Unexpected RPC: ${method}`)
              },
              requestWithActivity: <T = unknown>() =>
                new Promise<T>((resolve) => {
                  resolvePrompt = (v) => resolve(v as T)
                }),
              notify: async () => undefined,
              closeSessions: async () => [],
              createActivityController: () => ({ touch: () => undefined, pause: () => () => undefined }),
            },
            close: () => undefined,
          }),
        },
        proxyStore: {
          read: async () => ({ enabled: false, host: '127.0.0.1', port: 7897 }),
          save: async (s) => ok(s),
          buildSpawnEnv: () => ({ env: {}, envRemove: [] }),
        },
        paths: { getDefaultDataDir: () => '/memory/acp-client' },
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
        defaultClientVersion: '0.2.2-test',
        defaultMaxReadBytes: 1024,
        generateScopeKey: () => 'err-scope',
      },
    )

    // Overlapping connect while connecting returns INVALID_STATE
    const connecting = engine.connect()
    const overlapping = await engine.connect()
    expect(overlapping).toMatchObject({ ok: false, error: { code: 'INVALID_STATE', nextAction: 'wait' } })
    expect((await connecting).ok).toBe(true)

    // Plugin classifyError maps vendor auth message on createSession
    expect(await engine.createSession()).toMatchObject({
      ok: false,
      error: { code: 'UNAUTHORIZED', stage: 'open_session', nextAction: 'authenticate' },
    })

    // Plugin classifyError maps vendor prompt failure
    const failingPromptEngine = new AcpClientEngine(
      { runtime: plugin, workspaceRoot: '/memory/workspace' },
      {
        runtimeRegistry: createFakeRegistry(plugin),
        processLauncher: {
          launch: () => ({ id: 'p2', runtimeId: plugin.id, pid: 2, isAlive: () => true, kill: () => undefined }),
          tryReuse: () => ({ status: 'miss' }),
        },
        transport: {
          connect: () => ({
            endpoint: {
              async request<T = unknown>(method: string): Promise<T> {
                if (method === 'initialize') {
                  return { protocolVersion: 1, authMethods: [], agentInfo: { name: plugin.id, version: '1.0.0' } } as T
                }
                if (method === 'session/new') return { sessionId: 's-ok' } as T
                throw new Error(`Unexpected RPC: ${method}`)
              },
              requestWithActivity: async () => {
                throw new Error('quota exhausted for model')
              },
              notify: async () => undefined,
              closeSessions: async () => [],
              createActivityController: () => ({ touch: () => undefined, pause: () => () => undefined }),
            },
            close: () => undefined,
          }),
        },
        proxyStore: {
          read: async () => ({ enabled: false, host: '127.0.0.1', port: 7897 }),
          save: async (s) => ok(s),
          buildSpawnEnv: () => ({ env: {}, envRemove: [] }),
        },
        paths: { getDefaultDataDir: () => '/memory/acp-client' },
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
        defaultClientVersion: '0.2.2-test',
        defaultMaxReadBytes: 1024,
        generateScopeKey: () => 'err-scope-2',
      },
    )
    expect((await failingPromptEngine.connect()).ok).toBe(true)
    expect((await failingPromptEngine.createSession()).ok).toBe(true)
    expect(await failingPromptEngine.promptSession('s-ok', 'hi')).toMatchObject({
      ok: false,
      error: { code: 'FORBIDDEN', stage: 'prompt', nextAction: 'check_runtime' },
    })

    // In-flight prompt blocks reconnect with INVALID_STATE
    const activeEngine = new AcpClientEngine(
      { runtime: plugin, workspaceRoot: '/memory/workspace' },
      {
        runtimeRegistry: createFakeRegistry(plugin),
        processLauncher: {
          launch: () => ({ id: 'p3', runtimeId: plugin.id, pid: 3, isAlive: () => true, kill: () => undefined }),
          tryReuse: () => ({ status: 'miss' }),
        },
        transport: {
          connect: () => ({
            endpoint: {
              async request<T = unknown>(method: string): Promise<T> {
                if (method === 'initialize') {
                  return { protocolVersion: 1, authMethods: [], agentInfo: { name: plugin.id, version: '1.0.0' } } as T
                }
                if (method === 'session/new') return { sessionId: 's-busy' } as T
                throw new Error(`Unexpected RPC: ${method}`)
              },
              requestWithActivity: <T = unknown>() =>
                new Promise<T>((resolve) => {
                  resolvePrompt = (v) => resolve(v as T)
                }),
              notify: async () => undefined,
              closeSessions: async () => [],
              createActivityController: () => ({ touch: () => undefined, pause: () => () => undefined }),
            },
            close: () => undefined,
          }),
        },
        proxyStore: {
          read: async () => ({ enabled: false, host: '127.0.0.1', port: 7897 }),
          save: async (s) => ok(s),
          buildSpawnEnv: () => ({ env: {}, envRemove: [] }),
        },
        paths: { getDefaultDataDir: () => '/memory/acp-client' },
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
        defaultClientVersion: '0.2.2-test',
        defaultMaxReadBytes: 1024,
        generateScopeKey: () => 'err-scope-3',
      },
    )
    expect((await activeEngine.connect()).ok).toBe(true)
    expect((await activeEngine.createSession()).ok).toBe(true)
    const inflight = activeEngine.promptSession('s-busy', 'working')
    await new Promise((r) => setTimeout(r, 0))
    expect(await activeEngine.connect()).toMatchObject({ ok: false, error: { code: 'INVALID_STATE', nextAction: 'wait' } })
    resolvePrompt({ stopReason: 'end_turn' })
    expect((await inflight).ok).toBe(true)

    await engine.disconnect()
    await failingPromptEngine.disconnect()
    await activeEngine.disconnect()
  })

  it('isolates per-session replay tagging, replay suppression, and MCP recovery suppression across concurrent sessions', async () => {
    const { McpConnectionHealth } = await import('../domain/transport/connection-health')
    const plugin: AcpRuntimePlugin = {
      id: 'multi-sess-agent',
      manifest: {
        id: 'multi-sess-agent',
        name: 'Multi Session Agent',
        description: 'Concurrent session event isolation test',
        command: 'multi-sess',
        args: [],
        requiredEnvKeys: [],
      },
      auth: { probeAuth: emptyAcpAuthPreflight },
    }

    let handlers: AgentTransportHandlers | undefined
    const health = new McpConnectionHealth()
    const mcpConn = {}
    let newSeq = 0
    let resumeGate: PromiseWithResolvers<void> | undefined

    const engine = new AcpClientEngine(
      { runtime: plugin, workspaceRoot: '/memory/workspace' },
      {
        runtimeRegistry: createFakeRegistry(plugin),
        processLauncher: {
          launch: () => ({ id: 'p-multi', runtimeId: plugin.id, pid: 55, isAlive: () => true, kill: () => undefined }),
          tryReuse: () => ({ status: 'miss' }),
        },
        transport: {
          connect: ({ handlers: h }) => {
            handlers = h
            return {
              endpoint: {
                async request<T = unknown>(method: string, params?: unknown): Promise<T> {
                  const p = (params ?? {}) as Record<string, unknown>
                  if (method === 'initialize') {
                    return {
                      protocolVersion: 1,
                      authMethods: [],
                      agentCapabilities: {
                        loadSession: true,
                        sessionCapabilities: { resume: {} },
                      },
                    } as T
                  }
                  if (method === 'session/new') {
                    newSeq += 1
                    return { sessionId: `sess-${newSeq}` } as T
                  }
                  if (method === 'session/resume') {
                    if (p.sessionId === 'sess-A') {
                      if (resumeGate) {
                        handlers?.onSessionUpdate({
                          sessionId: 'sess-A',
                          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'suppressed-A-recovery' } },
                        })
                        handlers?.onSessionUpdate({
                          sessionId: 'sess-B',
                          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'live-B-during-A-recovery' } },
                        })
                        await resumeGate.promise
                        health.discovered({})
                        return { sessionId: 'sess-A' } as T
                      }
                    }
                    throw new Error('resume not cached')
                  }
                  if (method === 'session/load') {
                    const sid = String(p.sessionId)
                    // Historical replay for restoring session + concurrent live update for sess-A
                    handlers?.onSessionUpdate({
                      sessionId: sid,
                      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `history-${sid}` } },
                    })
                    handlers?.onSessionUpdate({
                      sessionId: 'sess-A',
                      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `live-A-during-${sid}` } },
                    })
                    return { sessionId: sid } as T
                  }
                  throw new Error(`Unexpected RPC: ${method}`)
                },
                async requestWithActivity<T = unknown>(): Promise<T> {
                  return { stopReason: 'end_turn' } as T
                },
                notify: async () => undefined,
                closeSessions: async () => [],
                createActivityController: () => ({ touch: () => undefined, pause: () => () => undefined }),
              },
              close: () => undefined,
            }
          },
        },
        proxyStore: {
          read: async () => ({ enabled: false, host: '127.0.0.1', port: 7897 }),
          save: async (s) => ok(s),
          buildSpawnEnv: () => ({ env: {}, envRemove: [] }),
        },
        paths: { getDefaultDataDir: () => '/memory/acp-client' },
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
        defaultClientVersion: '0.2.2-test',
        defaultMaxReadBytes: 1024,
        generateScopeKey: () => 'multi-scope',
      },
    )

    expect((await engine.connect()).ok).toBe(true)

    const eventsA: Array<{ text?: string; isReplay?: boolean; hasReplayKey: boolean }> = []
    const eventsB: Array<{ text?: string; isReplay?: boolean }> = []
    const eventsC: Array<{ text?: string; isReplay?: boolean }> = []
    engine.subscribeSession('sess-A', (e) => {
      if (e.type === 'message_delta') {
        eventsA.push({ text: e.text, isReplay: e.isReplay, hasReplayKey: 'isReplay' in e })
      }
    })
    engine.subscribeSession('sess-B', (e) => {
      if (e.type === 'message_delta') eventsB.push({ text: e.text, isReplay: e.isReplay })
    })
    engine.subscribeSession('sess-C', (e) => {
      if (e.type === 'message_delta') eventsC.push({ text: e.text, isReplay: e.isReplay })
    })

    // Open sess-A via load and register MCP health on it
    expect((await engine.createSession({
      resumeSessionId: 'sess-A',
      mcpServers: [{ name: 'host-mcp', command: 'srv', args: [], env: [] }],
      mcpHealth: health,
    })).ok).toBe(true)
    health.discovered(mcpConn)
    eventsA.length = 0

    // 1. sess-B loads with default suppressReplayUpdates=false -> sess-B gets isReplay: true; live sess-A has no isReplay
    expect((await engine.createSession({ resumeSessionId: 'sess-B' })).ok).toBe(true)
    expect(eventsB).toEqual([{ text: 'history-sess-B', isReplay: true }])
    expect(eventsA).toEqual([{ text: 'live-A-during-sess-B', isReplay: undefined, hasReplayKey: false }])

    // 2. sess-C loads with suppressReplayUpdates=true -> sess-C drops replay; live sess-A continues undisturbed
    eventsA.length = 0
    expect((await engine.createSession({ resumeSessionId: 'sess-C', suppressReplayUpdates: true })).ok).toBe(true)
    expect(eventsC).toEqual([])
    expect(eventsA).toEqual([{ text: 'live-A-during-sess-C', isReplay: undefined, hasReplayKey: false }])

    // 3. During MCP recovery of sess-A, sess-A updates are suppressed while sess-B updates still pass through
    eventsA.length = 0
    eventsB.length = 0
    resumeGate = Promise.withResolvers<void>()
    health.closed(mcpConn)
    const promptPromise = engine.promptSession('sess-A', 'hello')
    await new Promise((r) => setTimeout(r, 10))
    resumeGate.resolve()
    expect((await promptPromise).ok).toBe(true)
    expect(eventsA).toEqual([])
    expect(eventsB).toEqual([{ text: 'live-B-during-A-recovery', isReplay: undefined }])

    await engine.disconnect()
  })

  it('preserves overridden manifest command/args when a caller clones a registered plugin', async () => {
    const resolveCommand = vi.fn(() => ({ command: '/default/cli', args: ['acp'] }))
    const registeredPlugin: AcpRuntimePlugin = {
      id: 'registered-agent',
      manifest: {
        id: 'registered-agent',
        name: 'Registered Agent',
        description: 'Registered plugin with dynamic resolver',
        command: 'registered-agent',
        args: ['acp'],
        requiredEnvKeys: [],
      },
      auth: { probeAuth: emptyAcpAuthPreflight },
      spawn: { resolveCommand },
    }
    const overriddenPlugin: AcpRuntimePlugin = {
      ...registeredPlugin,
      manifest: {
        ...registeredPlugin.manifest,
        command: '/custom/bin/agent',
        args: ['acp', '--process-per-session'],
      },
    }

    let launchedCommand = ''
    let launchedArgs: string[] = []
    const engine = new AcpClientEngine(
      { runtime: overriddenPlugin, workspaceRoot: '/memory/workspace' },
      {
        runtimeRegistry: createFakeRegistry(registeredPlugin),
        processLauncher: {
          launch: ({ runtime }) => {
            launchedCommand = runtime.command
            launchedArgs = runtime.args
            return { id: 'p-ov', runtimeId: runtime.id, pid: 77, isAlive: () => true, kill: () => undefined }
          },
          tryReuse: () => ({ status: 'miss' }),
        },
        transport: {
          connect: () => ({
            endpoint: {
              async request<T = unknown>(method: string): Promise<T> {
                if (method === 'initialize') return { protocolVersion: 1, authMethods: [] } as T
                throw new Error(`Unexpected RPC: ${method}`)
              },
              requestWithActivity: async <T = unknown>() => ({} as T),
              notify: async () => undefined,
              closeSessions: async () => [],
              createActivityController: () => ({ touch: () => undefined, pause: () => () => undefined }),
            },
            close: () => undefined,
          }),
        },
        proxyStore: {
          read: async () => ({ enabled: false, host: '127.0.0.1', port: 7897 }),
          save: async (s) => ok(s),
          buildSpawnEnv: () => ({ env: {}, envRemove: [] }),
        },
        paths: { getDefaultDataDir: () => '/memory/acp-client' },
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
        defaultClientVersion: '0.2.2-test',
        defaultMaxReadBytes: 1024,
        generateScopeKey: () => 'override-scope',
      },
    )

    expect((await engine.connect()).ok).toBe(true)
    expect(resolveCommand).not.toHaveBeenCalled()
    expect(launchedCommand).toBe('/custom/bin/agent')
    expect(launchedArgs).toEqual(['acp', '--process-per-session'])
    await engine.disconnect()
  })

  it('supports keepProcessWarm, executionContext matching, and single cold-start fallback on failed warm handshake', async () => {
    let seq = 0
    let failFirstWarmHandshake = true
    const onColdStart = vi.fn(async () => undefined)
    const killFns: Array<ReturnType<typeof vi.fn>> = []
    let liveHandle: ManagedAgentProcess | null = null
    const launchedContexts: Array<string | undefined> = []
    const reuseContexts: Array<string | undefined> = []

    const fakePlugin: AcpRuntimePlugin = {
      id: 'warm-agent',
      manifest: {
        id: 'warm-agent',
        name: 'Warm Agent',
        description: 'Warm reuse test runtime',
        command: 'warm-agent',
        args: ['acp'],
        requiredEnvKeys: [],
      },
      auth: { probeAuth: emptyAcpAuthPreflight },
      spawn: { onColdStart },
    }

    const ports: AcpClientEnginePorts = {
      runtimeRegistry: createFakeRegistry(fakePlugin),
      processLauncher: {
        launch({ runtime, scopeKey, executionContext }) {
          launchedContexts.push(`${scopeKey}:${executionContext}`)
          const kill = vi.fn(() => {
            alive = false
            if (liveHandle === proc) liveHandle = null
          })
          let alive = true
          killFns.push(kill)
          const proc: ManagedAgentProcess = {
            id: `warm-${++seq}`,
            runtimeId: runtime.id,
            pid: 1000 + seq,
            executionContext,
            isAlive: () => alive,
            kill,
          }
          liveHandle = proc
          return proc
        },
        tryReuse({ executionContext }) {
          reuseContexts.push(executionContext)
          if (liveHandle && liveHandle.isAlive() && liveHandle.executionContext === executionContext) {
            return { status: 'hit', process: liveHandle }
          }
          return { status: 'miss' }
        },
      },
      transport: {
        connect({ process }) {
          let closedTransport = false
          return {
            endpoint: {
              async request<T = unknown>(method: string): Promise<T> {
                if (method === 'initialize') {
                  if (process.id === 'warm-1' && failFirstWarmHandshake) {
                    failFirstWarmHandshake = false
                    throw new Error('stale warm socket')
                  }
                  return { protocolVersion: 1, authMethods: [] } as T
                }
                throw new Error(`Unexpected RPC: ${method}`)
              },
              requestWithActivity: async <T = unknown>() => ({} as T),
              notify: async () => undefined,
              closeSessions: async () => [],
              createActivityController: () => ({ touch: () => undefined, pause: () => () => undefined }),
            },
            close() {
              closedTransport = true
            },
            get closed() {
              return closedTransport
            },
          } as ReturnType<AcpClientEnginePorts['transport']['connect']>
        },
      },
      proxyStore: {
        read: async () => ({ enabled: false, host: '127.0.0.1', port: 7897 }),
        save: async (s) => ok(s),
        buildSpawnEnv: () => ({ env: {}, envRemove: [] }),
      },
      paths: { getDefaultDataDir: () => '/memory/acp-client' },
      resources: {
        isAbsolutePath: (p) => p.startsWith('/'),
        readResourcesDir: () => ({ directoryReadable: false, rules: null, skills: [], warnings: [] }),
        readRulesText: () => null,
        digestResources: () => null,
        createSessionConfigHome: async () => { throw new Error('unused') },
        buildSkillsMcpServer: () => null,
      },
      defaultClientVersion: '0.3.1-test',
      defaultMaxReadBytes: 1024,
      generateScopeKey: () => 'fallback-scope',
    }

    // 1. Cold start and keepProcessWarm across disconnect
    const engine1 = new AcpClientEngine(
      { workspaceRoot: '/ws', runtime: 'warm-agent', processScopeKey: 'win-1', executionContext: 'wsl:Ubuntu', reuseWarmProcess: true },
      ports,
    )
    // Bypass failFirstWarmHandshake for the very first cold start:
    failFirstWarmHandshake = false
    expect((await engine1.connect()).ok).toBe(true)
    await engine1.disconnect('switch', { keepProcessWarm: true })
    expect(killFns[0]).not.toHaveBeenCalled()
    expect(liveHandle?.id).toBe('warm-1')

    // 2. Second connect reuses warm-1, fails initialize, kills warm-1, runs onColdStart, and recovers on warm-2
    failFirstWarmHandshake = true
    const engine2 = new AcpClientEngine(
      { workspaceRoot: '/ws', runtime: 'warm-agent', processScopeKey: 'win-1', executionContext: 'wsl:Ubuntu', reuseWarmProcess: true },
      ports,
    )
    expect((await engine2.connect()).ok).toBe(true)
    expect(reuseContexts).toEqual(['wsl:Ubuntu', 'wsl:Ubuntu'])
    expect(killFns[0]).toHaveBeenCalledOnce()
    expect(onColdStart).toHaveBeenCalledOnce()
    expect(launchedContexts).toEqual(['win-1:wsl:Ubuntu', 'win-1:wsl:Ubuntu'])

    await engine2.disconnect()
    expect(killFns[1]).toHaveBeenCalledOnce()
  })
})
