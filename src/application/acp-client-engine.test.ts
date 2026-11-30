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
})
