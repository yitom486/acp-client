import { afterEach, describe, expect, it, vi } from 'vitest'
import { ok } from '../../../domain/contracts'
import type { AcpSessionHandle } from '../sdk/acp-client'
import type { SidecarConnection } from './connection'
import { SidecarSessions } from './sessions'

function makeHandle(
  sessionId: string,
  initialModel: string,
  onSetConfig?: (configId: string, value: string | boolean) => unknown,
): AcpSessionHandle {
  return {
    sessionId,
    restoreMethod: 'new',
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: initialModel,
        options: [
          { value: 'model-a', name: 'Model A' },
          { value: 'model-b', name: 'Model B' },
        ],
      },
    ],
    resourceReport: null,
    openReport: {
      sessionId,
      requestedSessionId: null,
      restoreMethod: 'new',
      sessionRestored: false,
      restoreAttempts: [],
      mcpStatus: 'none',
    },
    prompt: vi.fn(async () => ok({ stopReason: 'end_turn' })),
    setConfigOption: vi.fn(async (configId, value) => ok(onSetConfig ? onSetConfig(configId, value) : {})),
    setMode: vi.fn(async (modeId) => ok({ modeId })),
  } as unknown as AcpSessionHandle
}

describe('SidecarSessions status and config option caching', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('tracks latest active session, updates modelOptions on set_config and config_option_update, and falls back on close', async () => {
    const writes: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk))
      return true
    }) as typeof process.stdout.write)

    const h1 = makeHandle('s-1', 'model-a')
    const h2 = makeHandle('s-2', 'model-a', () => ({
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          currentValue: 'model-b',
          options: [
            { value: 'model-a', name: 'Model A' },
            { value: 'model-b', name: 'Model B' },
          ],
        },
      ],
    }))
    const queue = [h1, h2]

    const fakeClient = {
      isConnected: true,
      createSession: vi.fn(async () => ok(queue.shift()!)),
      waitForAvailableCommands: vi.fn(async () => undefined),
      closeSession: vi.fn(async () => ok(undefined)),
    }
    const fakeConnection = { client: fakeClient } as unknown as SidecarConnection
    const sessions = new SidecarSessions()

    await sessions.handle(1, 'session/open', {}, fakeConnection)
    expect(sessions.getStatus()).toMatchObject({
      sessionId: 's-1',
      modelOptions: { current_model_id: 'model-a' },
    })

    // Opening a second session updates status/get to the most recently opened session
    await sessions.handle(2, 'session/open', {}, fakeConnection)
    expect(sessions.getStatus()).toMatchObject({
      sessionId: 's-2',
      modelOptions: { current_model_id: 'model-a' },
    })

    // session/set_config refreshes cached modelOptions for status/get
    await sessions.handle(3, 'session/set_config', { sessionId: 's-2', configId: 'model', value: 'model-b' }, fakeConnection)
    expect(sessions.getStatus()).toMatchObject({
      sessionId: 's-2',
      modelOptions: { current_model_id: 'model-b' },
    })

    // session/set_mode and extended prompt blocks forward cleanly to the session handle
    await sessions.handle(31, 'session/set_mode', { sessionId: 's-2', modeId: 'plan' }, fakeConnection)
    expect(h2.setMode).toHaveBeenCalledWith('plan')
    const blocks = [{ type: 'resource_link', uri: 'file:///a.md', name: 'a.md' }]
    await sessions.handle(32, 'session/prompt', { sessionId: 's-2', promptText: 'check', blocks }, fakeConnection)
    expect(h2.prompt).toHaveBeenCalledWith('check', expect.objectContaining({ blocks }))

    // Agent-pushed config_option_update also refreshes cached modelOptions
    sessions.observeSessionUpdate({
      sessionId: 's-1',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            currentValue: 'model-b',
            options: [{ value: 'model-b', name: 'Model B' }],
          },
        ],
      },
    })

    // Closing s-2 falls back cleanly to s-1 with its updated modelOptions
    await sessions.handle(4, 'session/close', { sessionId: 's-2' }, fakeConnection)
    expect(sessions.getStatus()).toMatchObject({
      sessionId: 's-1',
      modelOptions: { current_model_id: 'model-b' },
    })
    expect(writes.length).toBeGreaterThanOrEqual(4)
  })
})
