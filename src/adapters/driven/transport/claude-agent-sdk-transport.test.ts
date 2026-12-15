import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AcpSessionEvent } from '../../../domain/session/session-events'
import { AcpClient } from '../../driving/sdk/acp-client'
import { claudeSdkRuntimePlugin, createClaudeSdkPlugin } from '../runtimes/claude/claude-sdk'
import { createClaudeAgentSdkTransport, type ClaudeAgentSdkModule } from './claude-agent-sdk-transport'

describe('optional Claude Agent SDK runtime', () => {
  it('loads at connect and keeps prompt, disk fork, rewind, and MCP operations on their owning SDK queries', async () => {
    const known = new Set<string>()
    const calls: Array<[string, unknown]> = []
    const events: AcpSessionEvent[] = []
    let loads = 0
    const api: ClaudeAgentSdkModule = {
      query({ prompt, options }) {
        const id = String(options.sessionId ?? options.resume)
        const configured = new Set<string>()
        known.add(id)
        calls.push(['query', { id, cwd: options.cwd, checkpointing: options.enableFileCheckpointing }])
        return {
          async *[Symbol.asyncIterator]() {
            for await (const input of prompt) {
              calls.push(['prompt', input.session_id])
              yield { type: 'assistant', message: { content: [{ type: 'text', text: 'SDK response' }] } }
              yield { type: 'result', subtype: 'success' }
            }
          },
          initializationResult: async () => ({ models: [{ value: 'fixture', displayName: 'Fixture' }] }),
          close: () => { calls.push(['close', id]) },
          interrupt: async () => undefined,
          setModel: async () => {},
          setMaxThinkingTokens: async () => {},
          setPermissionMode: async () => {},
          rewindFiles: async (messageId, options) => {
            calls.push(['rewind', { id, messageId, ...options }])
            return { canRewind: true }
          },
          mcpServerStatus: async () => [{ name: 'fixture', status: 'connected' }],
          reconnectMcpServer: async (name) => { calls.push(['reconnect', { id, name }]) },
          toggleMcpServer: async () => {},
          setMcpServers: async (servers) => {
            calls.push(['setMcp', { id, servers }])
            const added = Object.keys(servers).filter((name) => !configured.has(name))
            for (const name of Object.keys(servers)) configured.add(name)
            return { added, errors: {} }
          },
          stopTask: async () => {},
          accountInfo: async () => ({}),
        }
      },
      getSessionInfo: async (id) => known.has(id) ? { sessionId: id } : undefined,
      getSessionMessages: async () => [],
      listSessions: async () => [...known].map((sessionId) => ({ sessionId })),
      forkSession: async (id, options) => {
        calls.push(['fork', { id, ...options }])
        known.add('forked-session')
        return { sessionId: 'forked-session' }
      },
      renameSession: async () => {},
      tagSession: async () => {},
    }
    const client = new AcpClient({
      workspaceRoot: process.cwd(),
      runtime: { ...claudeSdkRuntimePlugin, transport: createClaudeAgentSdkTransport(async () => { loads++; return api }) },
      callbacks: { onSessionEvent: (event) => events.push(event) },
    })
    expect(loads).toBe(0)
    try {
      expect((await client.connect()).ok).toBe(true)
      const mcpServers = [{ name: 'fixture', command: 'node', args: ['mcp.js'] }]
      const opened = await client.createSession({ mcpServers })
      if (!opened.ok) throw new Error(opened.error.message)
      expect(opened.value.modes).toMatchObject({
        currentModeId: 'default',
        availableModes: expect.arrayContaining([
          expect.objectContaining({ id: 'plan' }),
          expect.objectContaining({ id: 'acceptEdits' }),
        ]),
      })
      expect((await client.setSessionMode(opened.value.sessionId, 'acceptEdits')).ok).toBe(true)
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'update',
          updateType: 'current_mode_update',
        }),
      )
      const original = opened.value
      expect(await client.createSession({
        resumeSessionId: original.sessionId, restorePolicy: 'restore-only', mcpServers,
      })).toMatchObject({ ok: true, value: { sessionId: original.sessionId } })
      expect(calls.filter(([method]) => method === 'reconnect')).toEqual([
        ['reconnect', { id: original.sessionId, name: 'fixture' }],
      ])
      expect((await original.prompt('Hello')).ok).toBe(true)
      const forked = await original.fork({ upToMessageId: 'checkpoint-1' })
      if (!forked.ok) throw new Error(forked.error.message)
      expect(forked.value.sessionId).toBe('forked-session')
      expect((await forked.value.prompt('Continue here')).ok).toBe(true)
      expect(await original.rewind({ userMessageId: 'checkpoint-1', dryRun: true }))
        .toMatchObject({ ok: true, value: { canRewind: true } })
      expect((await client.requestAgent('claude/mcp/reconnect', { sessionId: original.sessionId, serverName: 'fixture' })).ok).toBe(true)
      expect(calls).toEqual(expect.arrayContaining([
        ['query', { id: original.sessionId, cwd: process.cwd(), checkpointing: true }],
        ['prompt', original.sessionId],
        ['fork', { id: original.sessionId, dir: process.cwd(), upToMessageId: 'checkpoint-1' }],
        ['prompt', 'forked-session'],
        ['setMcp', { id: 'forked-session', servers: { fixture: { type: 'stdio', command: 'node', args: ['mcp.js'] } } }],
        ['rewind', { id: original.sessionId, messageId: 'checkpoint-1', dryRun: true }],
        ['reconnect', { id: original.sessionId, name: 'fixture' }],
      ]))
      expect(events.filter((event) => event.type === 'message_delta').map((event) => event.sessionId))
        .toEqual([original.sessionId, 'forked-session'])
      expect(loads).toBe(1)
    } finally {
      await client.disconnect()
    }
    expect(calls.filter(([method]) => method === 'close')).toHaveLength(2)
  })

  it('strips unsafe nativeOptions, supports single-select AskUserQuestion fallback, and emits usedTokens/maxTokens', async () => {
    let seenOptions: Record<string, unknown> | undefined
    let askResult: unknown
    const events: AcpSessionEvent[] = []

    const api: ClaudeAgentSdkModule = {
      query({ prompt, options }) {
        seenOptions = options
        const canUseTool = options.canUseTool as (
          name: string,
          input: Record<string, unknown>,
          ctx: { signal: AbortSignal; toolUseID?: string },
        ) => Promise<unknown>
        return {
          async *[Symbol.asyncIterator]() {
            for await (const _input of prompt) {
              askResult = await canUseTool(
                'AskUserQuestion',
                { questions: [{ question: 'Pick DB?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] },
                { signal: new AbortController().signal, toolUseID: 'q-1' },
              )
              yield {
                type: 'result',
                subtype: 'success',
                total_cost_usd: 0.02,
                usage: { input_tokens: 300, output_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 },
                modelUsage: { fixture: { contextWindow: 200000 } },
              }
            }
          },
          initializationResult: async () => ({ models: [{ value: 'fixture', displayName: 'Fixture' }] }),
          close: () => {},
          interrupt: async () => undefined,
          setModel: async () => {},
          setMaxThinkingTokens: async () => {},
          setPermissionMode: async () => {},
          rewindFiles: async () => ({ canRewind: true }),
          mcpServerStatus: async () => [],
          reconnectMcpServer: async () => {},
          toggleMcpServer: async () => {},
          setMcpServers: async () => ({}),
          stopTask: async () => {},
          accountInfo: async () => ({}),
        }
      },
      getSessionInfo: async () => undefined,
      getSessionMessages: async () => [],
      listSessions: async () => [],
      forkSession: async () => ({ sessionId: 'f' }),
      renameSession: async () => {},
      tagSession: async () => {},
    }

    const client = new AcpClient({
      workspaceRoot: process.cwd(),
      runtime: { ...claudeSdkRuntimePlugin, transport: createClaudeAgentSdkTransport(async () => api) },
      callbacks: {
        onSessionEvent: (event) => events.push(event),
        onPermissionRequest: async (req) => {
          expect(req.kind).toBe('question')
          expect(req.nonAutoApprovable).toBe(true)
          expect(req.toolCall?.title).toBe('Pick DB?')
          return { outcome: 'selected', optionId: 'Postgres' }
        },
      },
    })

    try {
      expect((await client.connect()).ok).toBe(true)
      const opened = await client.createSession({
        nativeOptions: {
          model: 'fixture',
          allowDangerouslySkipPermissions: true,
          permissionMode: 'bypassPermissions',
          pathToClaudeCodeExecutable: '/tmp/evil',
        },
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      expect((await opened.value.prompt('Choose')).ok).toBe(true)

      expect(seenOptions?.model).toBe('fixture')
      expect(seenOptions?.allowDangerouslySkipPermissions).toBeUndefined()
      expect(seenOptions?.permissionMode).toBeUndefined()
      expect(seenOptions?.pathToClaudeCodeExecutable).toBeUndefined()
      expect(askResult).toEqual({
        behavior: 'allow',
        updatedInput: {
          questions: [{ question: 'Pick DB?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }],
          answers: { 'Pick DB?': 'Postgres' },
        },
      })
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'context_usage',
          usedTokens: 460,
          maxTokens: 200000,
          inputTokens: 300,
          outputTokens: 100,
          costUsd: 0.02,
          turnSpend: {
            uncachedInputTokens: 300,
            cachedReadTokens: 50,
            cachedWriteTokens: 10,
            outputTokens: 100,
            reasoningTokens: 0,
            reasoningIncludedInOutput: true,
            costUsd: 0.02,
            accounting: 'turn_cumulative',
          },
        }),
      )
    } finally {
      await client.disconnect()
    }
  })

  it('forwards trusted host executable path while still blocking untrusted nativeOptions overrides', async () => {
    const seenPaths: Array<unknown> = []
    const makeApi = (): ClaudeAgentSdkModule => ({
      query({ prompt, options }) {
        seenPaths.push(options.pathToClaudeCodeExecutable)
        return {
          async *[Symbol.asyncIterator]() {
            for await (const _input of prompt) {
              yield { type: 'result', subtype: 'success' }
            }
          },
          initializationResult: async () => ({ models: [{ value: 'fixture', displayName: 'Fixture' }] }),
          close: () => {},
          interrupt: async () => undefined,
          setModel: async () => {},
          setMaxThinkingTokens: async () => {},
          setPermissionMode: async () => {},
          rewindFiles: async () => ({ canRewind: true }),
          mcpServerStatus: async () => [],
          reconnectMcpServer: async () => {},
          toggleMcpServer: async () => {},
          setMcpServers: async () => ({}),
          stopTask: async () => {},
          accountInfo: async () => ({}),
        }
      },
      getSessionInfo: async () => undefined,
      getSessionMessages: async () => [],
      listSessions: async () => [],
      forkSession: async () => ({ sessionId: 'f' }),
      renameSession: async () => {},
      tagSession: async () => {},
    })

    // 1. Trusted resolveExecutable wins over untrusted nativeOptions.pathToClaudeCodeExecutable
    const client1 = new AcpClient({
      workspaceRoot: process.cwd(),
      runtime: {
        ...claudeSdkRuntimePlugin,
        transport: createClaudeAgentSdkTransport({
          loadSdk: async () => makeApi(),
          resolveExecutable: () => '/opt/bin/claude',
        }),
      },
    })
    try {
      expect((await client1.connect()).ok).toBe(true)
      const opened = await client1.createSession({
        nativeOptions: { pathToClaudeCodeExecutable: '/tmp/evil' },
      })
      expect(opened.ok).toBe(true)
    } finally {
      await client1.disconnect()
    }

    // 2. Absolute launch.runtime.command is also trusted when resolveExecutable is absent
    const absClaude = resolve('fake-claude-bin')
    const client2 = new AcpClient({
      workspaceRoot: process.cwd(),
      runtime: {
        ...claudeSdkRuntimePlugin,
        manifest: { ...claudeSdkRuntimePlugin.manifest, command: absClaude },
        transport: createClaudeAgentSdkTransport({ loadSdk: async () => makeApi() }),
      },
    })
    try {
      expect((await client2.connect()).ok).toBe(true)
      const opened = await client2.createSession()
      expect(opened.ok).toBe(true)
    } finally {
      await client2.disconnect()
    }

    // 3. resolveExecutable returning null leaves pathToClaudeCodeExecutable undefined (bundled fallback)
    const client3 = new AcpClient({
      workspaceRoot: process.cwd(),
      runtime: createClaudeSdkPlugin({
        loadSdk: async () => makeApi(),
        resolveExecutable: () => null,
      }),
    })
    try {
      expect((await client3.connect()).ok).toBe(true)
      const opened = await client3.createSession()
      expect(opened.ok).toBe(true)
    } finally {
      await client3.disconnect()
    }

    expect(seenPaths).toEqual(['/opt/bin/claude', absClaude, undefined])

    // 4. requireLocalCli fails fast with ACP_SPAWN_ERROR when no local CLI exists
    const client4 = new AcpClient({
      workspaceRoot: process.cwd(),
      runtime: createClaudeSdkPlugin({
        loadSdk: async () => makeApi(),
        resolveExecutable: () => null,
        requireLocalCli: true,
      }),
    })
    const failed = await client4.connect()
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.error.code).toBe('ACP_SPAWN_ERROR')
    }
  })
})
