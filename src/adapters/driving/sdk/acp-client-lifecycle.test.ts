import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AcpSessionEvent } from '../../../domain/session/session-events'
import { AcpClient } from './acp-client'

const MOCK_ACP_AGENT = String.raw`
const { createInterface } = require('node:readline');
const mode = process.argv[2] || 'full';
const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
const hostRequests = new Map();
const sessions = new Map();
let rejectNextDelete = true;
let seq = 0;

createInterface({ input: process.stdin }).on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const { id, method, params, result, error } = JSON.parse(trimmed);

  if (!method && hostRequests.has(id)) {
    const resolve = hostRequests.get(id);
    hostRequests.delete(id);
    resolve({ result, error });
    return;
  }

  if (id == null) return;

  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        authMethods: [],
        agentInfo: { name: 'blackbox-agent', version: '1.0.0' },
        agentCapabilities: {
          sessionCapabilities: mode === 'limited' ? {} : { list: {}, resume: {}, close: {}, delete: {} },
        },
        _meta: { clientCapabilities: params.clientCapabilities },
      },
    });
    return;
  }

  if (method === 'session/new') {
    const sessionId = 'bb-session-' + (++seq);
    sessions.set(sessionId, { sessionId, cwd: params.cwd, title: 'Session ' + seq });
    send({ id, result: { sessionId } });
    return;
  }

  if (method === 'session/resume') {
    if (sessions.has(params.sessionId)) {
      send({ id, result: { sessionId: params.sessionId } });
    } else {
      send({ id, error: { code: -32602, message: 'Session not found' } });
    }
    return;
  }

  if (method === 'session/list') {
    const all = [...sessions.values()].filter((s) => !params.cwd || s.cwd === params.cwd);
    const offset = params.cursor ? Number(params.cursor) : 0;
    const page = all.slice(offset, offset + 1);
    const nextCursor = offset + 1 < all.length ? String(offset + 1) : null;
    send({ id, result: { sessions: page, nextCursor } });
    return;
  }

  if (method === 'session/close') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/delete') {
    if (rejectNextDelete) {
      rejectNextDelete = false;
      send({ id, error: { code: -32042, message: 'Delete temporarily blocked' } });
    } else {
      sessions.delete(params.sessionId);
      send({ id, result: {} });
    }
    return;
  }

  if (method === 'session/set_config_option') {
    send({ id, result: { configOptions: [{ configId: params.configId, currentValue: params.value }] } });
    return;
  }

  if (method === 'session/set_mode') {
    send({ id, result: { modeId: params.modeId } });
    return;
  }

  if (method === 'logout') {
    if (mode === 'limited') {
      send({ id, error: { code: -32601, message: 'Method not found: logout' } });
    } else {
      send({ id, result: {} });
    }
    return;
  }

  if (method === 'session/prompt') {
    const text = params.prompt?.[0]?.text ?? '';
    if (text === 'echo-blocks') {
      send({ id, result: { stopReason: 'end_turn', receivedBlocks: params.prompt } });
      return;
    }
    if (text === 'fail-prompt') {
      send({ id, error: { code: -32010, message: 'Agent execution failed' } });
      return;
    }
    if (text === 'hang-prompt') {
      return;
    }
    send({
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello from agent' } },
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read file', status: 'in_progress' },
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' },
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [{
            id: 'model',
            name: 'Model',
            type: 'select',
            currentValue: 'gpt-5',
            options: [{ value: 'gpt-5', name: 'GPT-5' }],
          }],
        },
      },
    });
    send({ id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (method === 'custom/echo') {
    send({ id, result: { echoed: params } });
    return;
  }

  if (method === 'fixture/probe_host_caps') {
    const calls = [
      ['fs/read_text_file', { path: params.path, sessionId: params.sessionId }],
      ['fs/write_text_file', { path: params.path, content: 'mutated', sessionId: params.sessionId }],
      ['terminal/create', { command: process.execPath, args: ['-e', '0'], sessionId: params.sessionId }],
    ];
    Promise.all(
      calls.map(([rpcMethod, rpcParams], idx) => new Promise((resolve) => {
        const reqId = 'host-' + id + '-' + idx;
        hostRequests.set(reqId, resolve);
        send({ id: reqId, method: rpcMethod, params: rpcParams });
      })),
    ).then((results) => send({ id, result: results }));
    return;
  }

  if (method === 'fixture/terminal') {
    const reqId = 'term-' + id;
    hostRequests.set(reqId, (resp) => send({ id, result: resp }));
    if (params.terminalId) {
      send({ id: reqId, method: 'terminal/output', params: { terminalId: params.terminalId, sessionId: params.sessionId } });
    } else {
      send({
        id: reqId,
        method: 'terminal/create',
        params: { command: process.execPath, args: ['-e', '0'], sessionId: params.sessionId },
      });
    }
    return;
  }

  if (method === 'fixture/elicit') {
    const reqId = 'elicit-' + id;
    hostRequests.set(reqId, (resp) => {
      if (params.completeId) {
        send({ method: 'elicitation/complete', params: { elicitationId: params.completeId } });
      }
      send({ id, result: resp });
    });
    send({ id: reqId, method: 'elicitation/create', params: params.request });
    return;
  }

  send({ id, error: { code: -32601, message: 'Method not found: ' + method } });
});
`

function createBlackboxClient(
  workspaceRoot: string,
  agentScript: string,
  opts?: {
    mode?: 'full' | 'limited'
    hostCapabilities?: {
      readTextFile?: boolean
      writeTextFile?: boolean
      terminal?: boolean
      elicitation?: { form?: boolean; url?: boolean }
    }
    onSessionEvent?: (event: AcpSessionEvent) => void
    onElicitationRequest?: Parameters<typeof AcpClient>[0] extends never
      ? never
      : NonNullable<ConstructorParameters<typeof AcpClient>[0]['callbacks']>['onElicitationRequest']
    onElicitationComplete?: NonNullable<ConstructorParameters<typeof AcpClient>[0]['callbacks']>['onElicitationComplete']
    onBeforeTerminalCreate?: NonNullable<ConstructorParameters<typeof AcpClient>[0]['callbacks']>['onBeforeTerminalCreate']
    wrapFs?: ConstructorParameters<typeof AcpClient>[0]['wrapFs']
  },
) {
  return new AcpClient({
    workspaceRoot,
    dataDir: workspaceRoot,
    runtime: {
      id: 'antigravity-cli',
      name: 'Blackbox ACP Peer',
      description: 'Blackbox test fixture',
      command: process.execPath,
      args: [agentScript, opts?.mode ?? 'full'],
      requiredEnvKeys: [],
    },
    hostCapabilities: opts?.hostCapabilities,
    wrapFs: opts?.wrapFs,
    callbacks: {
      onSessionEvent: opts?.onSessionEvent,
      onElicitationRequest: opts?.onElicitationRequest,
      onElicitationComplete: opts?.onElicitationComplete,
      onBeforeTerminalCreate: opts?.onBeforeTerminalCreate,
    },
  })
}

describe('AcpClient black-box lifecycle, events, and host capabilities (real stdio)', () => {
  it('rejects invalid hostCapabilities at construction', () => {
    expect(() => new AcpClient({
      workspaceRoot: process.cwd(),
      hostCapabilities: { terminal: 'yes' as unknown as boolean },
    })).toThrow(TypeError)
  })

  it('enforces hostCapabilities in handshake and rejects disabled agent callbacks', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'acp-bb-caps-'))
    const agentScript = join(workspaceRoot, 'agent.cjs')
    const sampleFile = join(workspaceRoot, 'sample.txt')
    await writeFile(agentScript, MOCK_ACP_AGENT)
    await writeFile(sampleFile, 'original-content')

    const client = createBlackboxClient(workspaceRoot, agentScript, {
      hostCapabilities: { readTextFile: true, writeTextFile: false, terminal: false },
    })

    try {
      const connected = await client.connect()
      expect(connected.ok).toBe(true)
      if (!connected.ok) return

      const advertised = (connected.value.init as { _meta?: { clientCapabilities?: Record<string, unknown> } })._meta?.clientCapabilities
      expect(advertised).toMatchObject({
        fs: { readTextFile: true, writeTextFile: false },
        terminal: false,
      })

      const opened = await client.createSession()
      expect(opened.ok).toBe(true)
      if (!opened.ok) return

      const probe = await client.requestAgent('fixture/probe_host_caps', {
        path: sampleFile,
        sessionId: opened.value.sessionId,
      })
      expect(probe.ok).toBe(true)
      if (!probe.ok) return

      const [readRes, writeRes, termRes] = probe.value as Array<{ result?: any; error?: { code: number } }>
      expect(readRes.result?.content).toBe('original-content')
      expect(writeRes.error?.code).toBe(-32601)
      expect(termRes.error?.code).toBe(-32601)
      expect(await readFile(sampleFile, 'utf8')).toBe('original-content')
    } finally {
      await client.disconnect()
      await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => undefined)
    }
  })

  it('covers restore-only, openReport, listSessions pagination, typed events, close/delete cleanup, and disconnect cancellation', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'acp-bb-lifecycle-'))
    const agentScript = join(workspaceRoot, 'agent.cjs')
    await writeFile(agentScript, MOCK_ACP_AGENT)

    const allEvents: AcpSessionEvent[] = []
    const client = createBlackboxClient(workspaceRoot, agentScript, {
      onSessionEvent: (event) => allEvents.push(event),
    })

    try {
      expect((await client.connect()).ok).toBe(true)

      // 1. restore-only rejects missing session without creating a new one
      const strictMissing = await client.createSession({
        resumeSessionId: 'non-existent',
        restorePolicy: 'restore-only',
      })
      expect(strictMissing).toMatchObject({
        ok: false,
        error: {
          code: 'ACP_SESSION_RESTORE_FAILED',
          stage: 'open_session',
          nextAction: 'open_new_session',
          requestedSessionId: 'non-existent',
          restoreAttempts: [{ method: 'resume', ok: false, tries: 1 }],
        },
      })

      // 2. restore-or-create falls back to new session with accurate openReport
      const opened1 = await client.createSession({
        resumeSessionId: 'non-existent',
        mcpServers: [{ name: 'demo-mcp', command: 'echo', args: [], env: [] }],
      })
      expect(opened1.ok).toBe(true)
      if (!opened1.ok) return
      const session1 = opened1.value
      expect(session1.openReport).toMatchObject({
        sessionId: 'bb-session-1',
        requestedSessionId: 'non-existent',
        restoreMethod: 'new',
        sessionRestored: false,
        mcpStatus: 'accepted',
      })

      // Open a second session to verify pagination
      const opened2 = await client.createSession()
      expect(opened2.ok).toBe(true)
      if (!opened2.ok) return
      const session2 = opened2.value

      // 3. listSessions validates absolute cwd and paginates via nextCursor
      expect(await client.listSessions({ cwd: 'relative/dir' })).toMatchObject({
        ok: false,
        error: { code: 'INVALID_ARGUMENT', stage: 'list_sessions', nextAction: 'change_input' },
      })
      const page1 = await client.listSessions({ cwd: workspaceRoot })
      expect(page1.ok).toBe(true)
      if (!page1.ok) return
      expect(page1.value.sessions.map((s) => s.sessionId)).toEqual(['bb-session-1'])
      expect(page1.value.nextCursor).toBe('1')

      const page2 = await client.listSessions({ cwd: workspaceRoot, cursor: page1.value.nextCursor })
      expect(page2).toEqual({
        ok: true,
        value: {
          sessions: [{ sessionId: 'bb-session-2', cwd: workspaceRoot, title: 'Session 2' }],
          nextCursor: null,
        },
      })

      // 4. Typed session events, listener isolation, and prompt failure reporting
      const session1Events: AcpSessionEvent[] = []
      const unsubThrowing = session1.subscribe(() => {
        throw new Error('listener boom')
      })
      const unsub1 = session1.subscribe((event) => session1Events.push(event))

      const okPrompt = await session1.prompt('hello')
      expect(okPrompt).toEqual({ ok: true, value: { stopReason: 'end_turn' } })
      expect(session1Events).toMatchObject([
        { type: 'message_delta', sessionId: 'bb-session-1', role: 'agent', text: 'hello from agent' },
        { type: 'tool_call', sessionId: 'bb-session-1', phase: 'created', toolCallId: 'tc-1', title: 'Read file', status: 'in_progress' },
        { type: 'tool_call', sessionId: 'bb-session-1', phase: 'updated', toolCallId: 'tc-1', status: 'completed' },
        { type: 'config_options', sessionId: 'bb-session-1', options: [{ configId: 'model', currentValue: 'gpt-5' }] },
        { type: 'prompt_finished', sessionId: 'bb-session-1', stopReason: 'end_turn' },
      ])

      const failedPrompt = await session1.prompt('fail-prompt')
      expect(failedPrompt).toMatchObject({
        ok: false,
        error: { code: 'ACP_PROTOCOL_ERROR', stage: 'prompt', rpcCode: -32010 },
      })
      expect(session1Events.at(-1)).toMatchObject({
        type: 'prompt_failed',
        sessionId: 'bb-session-1',
        error: { code: 'ACP_PROTOCOL_ERROR', stage: 'prompt', rpcCode: -32010 },
      })

      unsubThrowing()
      unsub1()
      expect(allEvents.length).toBe(session1Events.length)

      // 5. requestAgent passthrough & argument validation
      expect(await client.requestAgent('')).toMatchObject({
        ok: false,
        error: { code: 'INVALID_ARGUMENT', stage: 'agent_request' },
      })
      expect(await client.requestAgent('custom/echo', { ping: 1 })).toEqual({
        ok: true,
        value: { echoed: { ping: 1 } },
      })

      // 6. Failed delete keeps session active; close releases session terminal & blocks operations
      const termCreated = await client.requestAgent('fixture/terminal', { sessionId: session1.sessionId })
      expect(termCreated.ok).toBe(true)
      const terminalId = (termCreated.ok ? (termCreated.value as { result?: { terminalId?: string } }).result?.terminalId : undefined)
      expect(typeof terminalId).toBe('string')

      const failedDelete = await session1.delete()
      expect(failedDelete).toMatchObject({
        ok: false,
        error: { code: 'ACP_PROTOCOL_ERROR', stage: 'delete_session', rpcCode: -32042 },
      })

      expect(await session1.close()).toEqual({ ok: true, value: undefined })

      const termAfterClose = await client.requestAgent('fixture/terminal', {
        sessionId: session1.sessionId,
        terminalId,
      })
      expect(termAfterClose).toMatchObject({ ok: true, value: { error: { code: -32000 } } })

      expect(await session1.prompt('after close')).toMatchObject({
        ok: false,
        error: { code: 'INVALID_STATE', stage: 'prompt', nextAction: 'check_session' },
      })
      expect(await session1.setConfigOption('model', 'x')).toMatchObject({
        ok: false,
        error: { code: 'INVALID_STATE', stage: 'configure', nextAction: 'check_session' },
      })

      // 7. Closed session can be explicitly restored in restore-only mode, then deleted
      const restored = await client.createSession({
        resumeSessionId: session1.sessionId,
        restorePolicy: 'restore-only',
      })
      expect(restored.ok).toBe(true)
      if (!restored.ok) return
      expect(restored.value.openReport).toMatchObject({
        sessionId: 'bb-session-1',
        requestedSessionId: 'bb-session-1',
        restoreMethod: 'resume',
        sessionRestored: true,
      })
      expect(await restored.value.delete()).toEqual({ ok: true, value: undefined })

      // 8. Disconnecting mid-prompt resolves in-flight prompt as CANCELLED
      const hangingPrompt = session2.prompt('hang-prompt')
      await new Promise((r) => setTimeout(r, 50))
      await client.disconnect()
      expect(await hangingPrompt).toMatchObject({
        ok: false,
        error: { code: 'CANCELLED', stage: 'prompt' },
      })
    } finally {
      await client.disconnect()
      await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => undefined)
    }
  })

  it('returns ACP_UNSUPPORTED when agent does not advertise session list/close/delete', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'acp-bb-limited-'))
    const agentScript = join(workspaceRoot, 'agent.cjs')
    await writeFile(agentScript, MOCK_ACP_AGENT)

    const client = createBlackboxClient(workspaceRoot, agentScript, { mode: 'limited' })
    try {
      expect((await client.connect()).ok).toBe(true)
      expect(await client.listSessions()).toMatchObject({
        ok: false,
        error: { code: 'ACP_UNSUPPORTED', stage: 'list_sessions' },
      })
      expect(await client.closeSession('s1')).toMatchObject({
        ok: false,
        error: { code: 'ACP_UNSUPPORTED', stage: 'close_session' },
      })
      expect(await client.deleteSession('s1')).toMatchObject({
        ok: false,
        error: { code: 'ACP_UNSUPPORTED', stage: 'delete_session' },
      })
      expect(await client.logout()).toMatchObject({
        ok: false,
        error: { code: 'ACP_UNSUPPORTED', stage: 'logout', rpcCode: -32601 },
      })
    } finally {
      await client.disconnect()
      await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => undefined)
    }
  })

  it('covers elicitation/create (form & url), elicitation/complete, logout, session/set_mode, and extended prompt blocks', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'acp-bb-v1-full-'))
    const agentScript = join(workspaceRoot, 'agent.cjs')
    await writeFile(agentScript, MOCK_ACP_AGENT)

    const completedIds: string[] = []
    const client = createBlackboxClient(workspaceRoot, agentScript, {
      hostCapabilities: { elicitation: { form: true, url: true } },
      onElicitationRequest: async ({ mode, message }) => {
        if (mode === 'form') {
          return { action: 'accept', content: { answer: `replied:${message}`, confirmed: true } }
        }
        return { action: 'accept' }
      },
      onElicitationComplete: ({ elicitationId }) => {
        completedIds.push(elicitationId)
      },
    })

    try {
      const connected = await client.connect()
      expect(connected.ok).toBe(true)
      if (!connected.ok) return

      const advertised = (connected.value.init as { _meta?: { clientCapabilities?: Record<string, unknown> } })._meta?.clientCapabilities
      expect(advertised).toMatchObject({
        elicitation: { form: {}, url: {} },
      })

      const opened = await client.createSession()
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const session = opened.value

      // 1. session/set_mode validation & execution
      expect(await session.setMode('')).toMatchObject({
        ok: false,
        error: { code: 'INVALID_ARGUMENT', stage: 'set_mode' },
      })
      expect(await session.setMode('plan')).toEqual({
        ok: true,
        value: { modeId: 'plan' },
      })

      // 2. Extended prompt content blocks (audio, resource_link, embedded text & blob resource)
      const blocksResp = await session.prompt('echo-blocks', {
        blocks: [
          { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' },
          { type: 'resource_link', uri: 'file:///README.md', name: 'README.md', mimeType: 'text/markdown' },
          { type: 'resource', resource: { uri: 'file:///a.ts', text: 'const a = 1', mimeType: 'text/typescript' } },
          { type: 'resource', resource: { uri: 'file:///b.bin', blob: 'AQID', mimeType: 'application/octet-stream' } },
        ],
      })
      expect(blocksResp.ok).toBe(true)
      if (blocksResp.ok) {
        const received = (blocksResp.value as { receivedBlocks: Array<{ type: string }> }).receivedBlocks
        expect(received.map((b) => b.type)).toEqual(['text', 'audio', 'resource_link', 'resource', 'resource'])
      }

      // 3. elicitation/create (form)
      const formRes = await client.requestAgent('fixture/elicit', {
        request: {
          mode: 'form',
          sessionId: session.sessionId,
          message: 'Enter target',
          requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } },
        },
      })
      expect(formRes).toEqual({
        ok: true,
        value: { result: { action: 'accept', content: { answer: 'replied:Enter target', confirmed: true } } },
      })

      // 4. elicitation/create (url) + elicitation/complete notification
      const urlRes = await client.requestAgent('fixture/elicit', {
        completeId: 'elicit-url-42',
        request: {
          mode: 'url',
          sessionId: session.sessionId,
          elicitationId: 'elicit-url-42',
          url: 'https://example.com/auth',
          message: 'Finish login in browser',
        },
      })
      expect(urlRes).toEqual({
        ok: true,
        value: { result: { action: 'accept' } },
      })
      expect(completedIds).toEqual(['elicit-url-42'])

      // 5. logout succeeds cleanly
      expect(await client.logout()).toEqual({ ok: true, value: undefined })
    } finally {
      await client.disconnect()
      await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => undefined)
    }
  })

  it('rejects elicitation/create with -32601 when elicitation capability is disabled', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'acp-bb-elicit-off-'))
    const agentScript = join(workspaceRoot, 'agent.cjs')
    await writeFile(agentScript, MOCK_ACP_AGENT)

    const client = createBlackboxClient(workspaceRoot, agentScript)
    try {
      expect((await client.connect()).ok).toBe(true)
      const opened = await client.createSession()
      expect(opened.ok).toBe(true)
      if (!opened.ok) return

      const denied = await client.requestAgent('fixture/elicit', {
        request: {
          mode: 'form',
          sessionId: opened.value.sessionId,
          message: 'Should be rejected',
          requestedSchema: { type: 'object', properties: {} },
        },
      })
      expect(denied).toMatchObject({
        ok: true,
        value: { error: { code: -32601 } },
      })
    } finally {
      await client.disconnect()
      await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => undefined)
    }
  })

  it('enforces onBeforeTerminalCreate decisions and wrapFs host filesystem interception over stdio', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'acp-bb-hooks-'))
    const agentScript = join(workspaceRoot, 'agent.cjs')
    const secretFile = join(workspaceRoot, 'secret.epub')
    await writeFile(agentScript, MOCK_ACP_AGENT)
    await writeFile(secretFile, 'binary-content')

    let allowTerminal = false
    const approvalCalls: string[] = []
    const client = createBlackboxClient(workspaceRoot, agentScript, {
      onBeforeTerminalCreate: async ({ command }) => {
        approvalCalls.push(command)
        return allowTerminal ? { allowed: true } : { allowed: false, reason: 'Host blocked command' }
      },
      wrapFs: (baseFs) => ({
        ...baseFs,
        async readTextFile(params) {
          if (params.path.endsWith('.epub')) throw new Error('Blocked binary ebook path')
          return baseFs.readTextFile(params)
        },
      }),
    })

    try {
      expect((await client.connect()).ok).toBe(true)
      const opened = await client.createSession()
      expect(opened.ok).toBe(true)
      if (!opened.ok) return

      const deniedTerm = await client.requestAgent('fixture/terminal', { sessionId: opened.value.sessionId })
      expect(deniedTerm).toMatchObject({
        ok: true,
        value: { error: { code: -32000, message: 'Host blocked command' } },
      })

      allowTerminal = true
      const allowedTerm = await client.requestAgent('fixture/terminal', { sessionId: opened.value.sessionId })
      expect(allowedTerm).toMatchObject({
        ok: true,
        value: { result: { terminalId: expect.any(String) } },
      })
      expect(approvalCalls).toHaveLength(2)

      const probed = await client.requestAgent('fixture/probe_host_caps', {
        path: secretFile,
        sessionId: opened.value.sessionId,
      })
      expect(probed).toMatchObject({
        ok: true,
        value: [
          { error: { code: -32000, message: 'Blocked binary ebook path' } },
          { result: {} },
          { result: { terminalId: expect.any(String) } },
        ],
      })
    } finally {
      await client.disconnect()
      await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => undefined)
    }
  })
})
