import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AcpMcpSessionRecovery, AcpMcpRecoveryCancelledError, type AcpMcpRecoveryEvent } from './mcp-session-recovery'
import { McpConnectionHealth, McpDiscoveryTimeoutError } from '../domain/transport/connection-health'

let manager: AcpMcpSessionRecovery
let health: McpConnectionHealth
let client: object
let request: ReturnType<typeof vi.fn>
let suppressed: boolean
let suppressEvents: Array<[boolean, string | undefined]>
let connected: boolean
let events: AcpMcpRecoveryEvent[]
const sessionId = 'existing-session'
const servers = [{ name: 'host-tools', command: '/host/mcp', args: ['stdio'], env: [{ name: 'PRIVATE_TOKEN', value: 'never-log-me' }] }]
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const flush = () => delay(0)

beforeEach(() => {
  health = new McpConnectionHealth()
  client = {}
  suppressed = false
  suppressEvents = []
  connected = true
  events = []
  request = vi.fn(async () => ({ sessionId }))
  manager = new AcpMcpSessionRecovery({
    request,
    getCapabilities: () => ({ resume: true, load: true }),
    isConnected: () => connected,
    onSuppressUpdates: (value, sid) => {
      suppressed = value
      suppressEvents.push([value, sid])
    },
    onEvent: (event) => events.push(event),
    discoveryTimeoutMs: 100,
    requestTimeoutMs: 200,
  })
  manager.register({ sessionId, cwd: '/workspace', mcpServers: servers, sessionMeta: { toolsMode: 'ptc', custom: 'host-rules' }, monitor: health })
  health.discovered(client)
})
afterEach(() => { manager.reset() })

describe('AcpMcpSessionRecovery', () => {
  it('leaves healthy, unknown and initially lazy sessions alone', async () => {
    await manager.ensureReady(sessionId)
    await manager.ensureReady('unknown')
    health.closed(client)
    manager.register({ sessionId: 'lazy', cwd: '/workspace', mcpServers: servers, monitor: health })
    await manager.ensureReady('lazy')
    expect(request).not.toHaveBeenCalled()
  })

  it('restores the same session with saved descriptors and waits for new tools/list', async () => {
    health.closed(client)
    const pending = manager.ensureReady(sessionId)
    await flush()
    expect(request).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledWith('session/resume', { sessionId, cwd: '/workspace', mcpServers: servers, _meta: { toolsMode: 'ptc', custom: 'host-rules' } }, expect.any(AbortSignal))
    expect(suppressed).toBe(true)
    health.discovered({})
    await pending
    expect(suppressed).toBe(false)
    expect(suppressEvents).toEqual([
      [true, sessionId],
      [false, sessionId],
    ])
    await manager.ensureReady(sessionId)
    expect(request).toHaveBeenCalledOnce()
    expect(events.map((event) => event.type)).toEqual(['started', 'discovered'])
    expect(JSON.stringify(events)).not.toContain('never-log-me')
  })

  it('falls back to load with MCP intact and never creates a replacement session', async () => {
    health.closed(client)
    request.mockImplementation(async (method: string) => {
      if (method === 'session/resume') throw new Error('resume unavailable')
      health.discovered({})
      return { sessionId }
    })
    await manager.ensureReady(sessionId)
    expect(request.mock.calls.map(([method]) => method)).toEqual(['session/resume', 'session/load'])
    expect(request.mock.calls.every(([, params]) => params.mcpServers.length === 1)).toBe(true)
  })

  it('accepts spontaneous tool rediscovery after a disconnect without forcing another restore', async () => {
    health.closed(client)
    const newClient = {}
    health.discovered(newClient)
    await manager.ensureReady(sessionId)
    expect(request).not.toHaveBeenCalled()
    expect(events).toEqual([])

    health.closed(newClient)
    request.mockImplementation(async () => { health.discovered({}); return { sessionId } })
    await manager.ensureReady(sessionId)
    expect(request).toHaveBeenCalledOnce()
  })

  it('does not count an older surviving client as discovery after disconnect', async () => {
    health.discovered({})
    health.closed(client)
    request.mockImplementation(async () => { health.discovered({}); return { sessionId } })
    await manager.ensureReady(sessionId)
    expect(request).toHaveBeenCalledOnce()
  })

  it('ignores a discovery that closed before waiting even when an older client survives', async () => {
    const after = health.discoveries
    const transient = {}
    health.discovered(transient)
    health.closed(transient)

    const controller = new AbortController()
    const waiting = health.waitForDiscovery(after, controller.signal)
    controller.abort()
    await expect(waiting).rejects.toThrow('cancelled')
  })

  it('rechecks a discovery that closed before resume completed and falls back to load', async () => {
    health.discovered({})
    health.closed(client)
    request.mockImplementation(async (method: string) => {
      if (method === 'session/load') health.discovered({})
      return { sessionId }
    })
    const pending = manager.ensureReady(sessionId)
    await flush()
    const transient = {}
    health.discovered(transient)
    health.closed(transient)
    await pending
    expect(request.mock.calls.map(([method]) => method)).toEqual(['session/resume', 'session/load'])
    expect(events.filter(event => event.type === 'discovered')).toEqual([
      { type: 'discovered', sessionId, method: 'session/load' },
    ])
  })

  it('rejects a cold restart that leaves only an older client and retries on the next prompt', async () => {
    const restart = vi.fn(async () => {})
    const recovery = new AcpMcpSessionRecovery({
      request,
      getCapabilities: () => ({ resume: true, load: false }),
      isConnected: () => true,
      onRestartProcess: restart,
    })
    recovery.register({ sessionId, cwd: '/workspace', mcpServers: servers, monitor: health })
    health.discovered({})
    health.closed(client)
    vi.spyOn(health, 'waitForDiscovery').mockRejectedValueOnce(new McpDiscoveryTimeoutError())
    await expect(recovery.ensureReady(sessionId)).rejects.toThrow('MCP tools were not rediscovered')
    expect(restart).toHaveBeenCalledOnce()

    request.mockImplementation(async () => { health.discovered({}); return { sessionId } })
    await recovery.ensureReady(sessionId)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('does not mistake RPC success for rediscovered tools', async () => {
    health.closed(client)
    const checked = manager.ensureReady(sessionId).catch((error: unknown) => error)
    await delay(201)
    expect(await checked).toMatchObject({ message: expect.stringContaining('rediscover') })
    expect(request).toHaveBeenCalledTimes(2)
    expect(suppressed).toBe(false)
  })

  it('stops on a changed session id without trying another method', async () => {
    health.closed(client)
    request.mockResolvedValue({ sessionId: 'different-session' })
    await expect(manager.ensureReady(sessionId)).rejects.toThrow('different session')
    expect(request).toHaveBeenCalledOnce()
  })

  it('rejects a downgrade from requested PTC while keeping MCP on extension fallback', async () => {
    health.closed(client)
    request.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
      if (params._meta) throw new Error('unsupported meta')
      return { sessionId }
    })
    await expect(manager.ensureReady(sessionId)).rejects.toThrow('Code mode')
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls.every(([method, params]) => method === 'session/resume' && params.mcpServers.length === 1)).toBe(true)
  })

  it('cancels discovery waiting', async () => {
    health.closed(client)
    const checked = manager.ensureReady(sessionId).catch((error: unknown) => error)
    await flush()
    manager.cancel(sessionId)
    expect(await checked).toBeInstanceOf(AcpMcpRecoveryCancelledError)
    expect(suppressed).toBe(false)
    expect(request).toHaveBeenCalledOnce()
  })

  it('cancels a hanging restore RPC without waiting for its response', async () => {
    health.closed(client)
    request.mockReturnValue(new Promise(() => undefined))
    const checked = manager.ensureReady(sessionId).catch((error: unknown) => error)
    await flush()
    manager.cancel(sessionId)
    expect(await checked).toBeInstanceOf(AcpMcpRecoveryCancelledError)
    expect(suppressed).toBe(false)
    expect((request.mock.calls[0]?.[2] as AbortSignal).aborted).toBe(true)
  })

  it('bounds hanging RPC attempts and exposes a reconnect error', async () => {
    health.closed(client)
    request.mockReturnValue(new Promise(() => undefined))
    const checked = manager.ensureReady(sessionId).catch((error: unknown) => error)
    await delay(401)
    expect(await checked).toMatchObject({ message: expect.stringContaining('timed out') })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('shares recovery for the same session and blocks other prompts during replay', async () => {
    health.closed(client)
    const first = manager.ensureReady(sessionId)
    expect(manager.ensureReady(sessionId)).toBe(first)
    await expect(manager.ensureReady('another-session')).rejects.toThrow('Another session')
    await flush()
    health.discovered({})
    await first
    expect(request).toHaveBeenCalledOnce()
  })

  it('invalidates old work on reset and ignores late responses', async () => {
    health.closed(client)
    let finish!: (value: unknown) => void
    request.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const checked = manager.ensureReady(sessionId).catch((error: unknown) => error)
    await flush()
    manager.reset()
    suppressed = true // Represents the next connection owning replay suppression.
    finish({ sessionId })
    expect(await checked).toBeInstanceOf(AcpMcpRecoveryCancelledError)
    expect(suppressed).toBe(true)
    expect(suppressEvents).toEqual([
      [true, sessionId],
      [false, sessionId],
    ])
    expect(events.some((event) => event.type === 'discovered')).toBe(false)
  })

  it('snapshots descriptors instead of following caller mutations', async () => {
    const descriptor = [{ name: 'scope-specific', command: '/host/mcp', env: [] }]
    manager.register({ sessionId: 'secondary', cwd: '/other-workspace', mcpServers: descriptor, monitor: health })
    descriptor[0]!.name = 'mutated'
    health.closed(client)
    request.mockImplementation(async () => { health.discovered({}); return { sessionId: 'secondary' } })
    await manager.ensureReady('secondary')
    expect(request.mock.calls[0]).toEqual(['session/resume', { sessionId: 'secondary', cwd: '/other-workspace', mcpServers: [{ name: 'scope-specific', command: '/host/mcp', env: [] }] }, expect.any(AbortSignal)])
  })

  it('requires reconnect when restore capabilities are absent', async () => {
    const unsupported = new AcpMcpSessionRecovery({ request, getCapabilities: () => ({ resume: false, load: false }), isConnected: () => true })
    unsupported.register({ sessionId, cwd: '/workspace', mcpServers: servers, monitor: health })
    health.closed(client)
    await expect(unsupported.ensureReady(sessionId)).rejects.toThrow('cannot restore')
    expect(request).not.toHaveBeenCalled()
  })

  it('does not share bindings between independent owners', async () => {
    const other = new AcpMcpSessionRecovery({ request, getCapabilities: () => ({ resume: true, load: true }), isConnected: () => true })
    health.closed(client)
    await other.ensureReady(sessionId)
    expect(request).not.toHaveBeenCalled()
  })

  it('tracks activeClients, lastDiscoveredAt and rejects timed-out discovery with McpDiscoveryTimeoutError', async () => {
    expect(health.activeClients).toBe(1)
    expect(typeof health.lastDiscoveredAt).toBe('string')
    const second = {}
    health.discovered(second)
    expect(health.activeClients).toBe(2)
    health.closed(client)
    expect(health.activeClients).toBe(1)
    await expect(
      health.waitForDiscovery(health.discoveries, new AbortController().signal, 20),
    ).rejects.toBeInstanceOf(McpDiscoveryTimeoutError)
  })

  it('invokes onRestartProcess after discovery timeout and uses classifyError on restore attempts', async () => {
    const restartClient = {}
    const onRestartProcess = vi.fn(async ({ monitor }: { monitor: McpConnectionHealth }) => {
      monitor.discovered(restartClient)
    })
    const classifyError = vi.fn(() => ({ kind: 'unsupported_meta' as const }))
    const withColdRestart = new AcpMcpSessionRecovery({
      request: vi.fn(async () => ({ sessionId })),
      getCapabilities: () => ({ resume: true, load: false }),
      isConnected: () => true,
      classifyError,
      onRestartProcess: onRestartProcess as never,
      discoveryTimeoutMs: 25,
      requestTimeoutMs: 100,
    })
    withColdRestart.register({ sessionId, cwd: '/workspace', mcpServers: servers, monitor: health })
    health.closed(client)

    await withColdRestart.ensureReady(sessionId)
    expect(onRestartProcess).toHaveBeenCalledOnce()
    await withColdRestart.ensureReady(sessionId)
    expect(onRestartProcess).toHaveBeenCalledOnce()
    expect(classifyError).not.toHaveBeenCalled()

    const failing = new AcpMcpSessionRecovery({
      request: vi.fn(async () => { throw new Error('vendor meta error') }),
      getCapabilities: () => ({ resume: true, load: false }),
      isConnected: () => true,
      classifyError,
      discoveryTimeoutMs: 25,
      requestTimeoutMs: 100,
    })
    failing.register({ sessionId: 'err-sess', cwd: '/workspace', mcpServers: servers, sessionMeta: { custom: 'rules' }, monitor: health })
    health.closed(restartClient)
    await failing.ensureReady('err-sess').catch(() => undefined)
    expect(classifyError).toHaveBeenCalled()
  })
})
