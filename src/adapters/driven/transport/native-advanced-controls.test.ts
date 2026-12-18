import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AcpSessionEvent } from '../../../domain/session/session-events'
import { AcpClient } from '../../driving/sdk/acp-client'
import { claudeNativeRuntimePlugin } from '../runtimes/claude/claude-native'
import { codexNativeRuntimePlugin } from '../runtimes/codex/codex-native'

const MOCK_CODEX_ADVANCED = `
const readline = require('node:readline');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let waitingAnswer = null;
const recorded = { steered: null, rolledBack: null, compacted: false, archived: null, mcpConfig: null };
let legacyHistory = false;

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === 901 && !msg.method) { recorded.dynamic = msg.result; return; }
  if (msg.id === 902 && !msg.method) { recorded.elicitation = msg.result; return; }
  if (msg.id === 900 && !msg.method && waitingAnswer) {
    const r = waitingAnswer;
    waitingAnswer = null;
    r(msg.result);
    return;
  }
  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    send({ id, result: { serverInfo: { name: 'codex-app-server', version: '0.118.0' } } });
    return;
  }
  if (method === 'model/list') {
    send({ id, result: { data: [{ id: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true, supportedReasoningEfforts: ['low', 'high'] }] } });
    return;
  }
  if (method === 'account/read') {
    send({ id, result: { requiresOpenaiAuth: false } });
    return;
  }
  if (method === 'thread/start') {
    recorded.mcpConfig = params.config || null;
    recorded.dynamicTools = params.dynamicTools;
    send({ id, result: { thread: { id: 'thr-adv-1' }, model: 'gpt-5.4', reasoningEffort: 'high' } });
    return;
  }
  if (method === 'turn/start') {
    send({ id, result: { turn: { id: 'turn-1' } } });
    send({ method: 'turn/started', params: { threadId: params.threadId, turn: { id: 'turn-1' } } });
    send({ method: 'thread/goal/updated', params: { threadId: params.threadId, goal: { objective: 'Verify output' } } });
    send({ method: 'account/updated', params: { authMode: 'chatgpt' } });
    send({ id: 901, method: 'item/tool/call', params: { threadId: params.threadId, tool: 'lookup', arguments: { key: 'example' } } });
    send({ id: 902, method: 'mcpServer/elicitation/request', params: {
      threadId: params.threadId, mode: 'form', serverName: 'montree', message: 'Confirm',
      requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean' } } },
    } });
    send({ method: 'error', params: { threadId: params.threadId, willRetry: true, message: 'Retrying transient 503' } });
    send({ method: 'item/started', params: { threadId: params.threadId, item: { id: 'sub-1', type: 'collabAgentToolCall', agentNickname: 'Researcher' } } });
    send({ method: 'item/commandExecution/outputDelta', params: { threadId: params.threadId, itemId: 'cmd-1', delta: 'chunk-1\\n' } });

    const askUser = new Promise((resolve) => { waitingAnswer = resolve; });
    send({
      id: 900,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: params.threadId,
        itemId: 'q-item-1',
        questions: [{ id: 'q1', question: 'Select mode?', options: [{ label: 'Fast' }, { label: 'Thorough' }] }],
      },
    });
    askUser.then((res) => {
      const picked = res?.answers?.q1?.answers?.[0] || 'none';
      send({ method: 'item/completed', params: { threadId: params.threadId, item: { id: 'sub-1', type: 'collabAgentToolCall', status: 'completed' } } });
      send({ method: 'thread/tokenUsage/updated', params: { threadId: params.threadId, tokenUsage: { modelContextWindow: 200000, last: { totalTokens: 1500, inputTokens: 1000, outputTokens: 500 } } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: params.threadId, delta: 'Picked ' + picked } });
      send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'turn-1', status: 'completed' } } });
    });
    return;
  }
  if (method === 'turn/steer') {
    recorded.steered = params;
    send({ id, result: { accepted: true, inputCount: (params.input || []).length } });
    return;
  }
  if (method === 'thread/fork') {
    recorded.fork = params;
    send({ id, result: { thread: { id: 'thr-adv-forked' }, model: 'gpt-5.4' } });
    return;
  }
  if (method === 'thread/turns/list' && !legacyHistory) {
    send({ id, result: { data: params.cursor ? [{ id: 'turn-0' }] : [{ id: 'turn-1' }],
      nextCursor: params.cursor ? null : 'next' } });
    return;
  }
  if (method === 'thread/revert') {
    if (params.beforeTurnId === 'foreign-thread') {
      send({ id, result: { thread: { id: 'another-thread' } } });
      return;
    }
    recorded.revert = params;
    send({ id, result: { thread: { id: params.threadId } } });
    return;
  }
  if (method === 'debug/legacy-history') {
    legacyHistory = true;
    send({ id, result: {} });
    return;
  }
  if (method === 'thread/rollback') {
    recorded.rolledBack = params.numTurns;
    send({ id, result: { rolledBack: params.numTurns } });
    return;
  }
  if (method === 'thread/compact/start') {
    recorded.compacted = true;
    send({ id, result: { started: true } });
    return;
  }
  if (method === 'thread/archive') {
    recorded.archived = params.threadId;
    send({ id, result: {} });
    return;
  }
  if (method === 'debug/recorded') {
    send({ id, result: recorded });
    return;
  }
  if (method === 'thread/unsubscribe') {
    send({ id, result: {} });
    return;
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: 'Method not found' } });
});
`

const MOCK_CLAUDE_ADVANCED = `
const readline = require('node:readline');
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
let waitingQuestion = null;
const recorded = { thinkingTokens: null, mcpServers: null, rewound: null, steeredTexts: [] };

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }

  if (frame.type === 'control_request') {
    const req = frame.request || {};
    const ok = (response) => emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response } });
    if (req.subtype === 'initialize') {
      ok({ version: '2.2.0', model: 'claude-sonnet-4-5', models: [{ value: 'claude-sonnet-4-5', displayName: 'Sonnet 4.5' }] });
      return;
    }
    if (req.subtype === 'set_max_thinking_tokens') {
      recorded.thinkingTokens = req.max_thinking_tokens;
      ok({});
      return;
    }
    if (req.subtype === 'mcp_set_servers') {
      recorded.mcpServers = req.servers;
      ok({});
      return;
    }
    if (req.subtype === 'fork_session') {
      ok({ session_id: 'claude-forked-2' });
      return;
    }
    if (req.subtype === 'rewind_files') {
      recorded.rewound = req.user_message_id;
      ok({ rewound: true });
      return;
    }
    if (req.subtype === 'debug_state') {
      ok(recorded);
      return;
    }
  }

  if (frame.type === 'control_response' && frame.response?.request_id === 'ask-1' && waitingQuestion) {
    const r = waitingQuestion;
    waitingQuestion = null;
    r(frame.response);
    return;
  }

  if (frame.type === 'user') {
    const text = frame.message?.content?.[0]?.text || '';
    const sid = frame.session_id || 'claude-adv-1';
    if (text.startsWith('/compact')) {
      emit({ type: 'system', subtype: 'compact_boundary', session_id: sid });
      emit({ type: 'result', subtype: 'success', session_id: sid, is_error: false });
      return;
    }
    if (text.startsWith('STEER:')) {
      recorded.steeredTexts.push(text);
      return;
    }
    emit({ type: 'system', subtype: 'task_started', session_id: sid, task_id: 'bg-1', description: 'Scan repo' });
    const ask = new Promise((resolve) => { waitingQuestion = resolve; });
    emit({
      type: 'control_request',
      request_id: 'ask-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'toolu_ask_1',
        input: {
          questions: [{ question: 'Pick DB?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }],
        },
      },
    });
    ask.then((resp) => {
      const answer = resp?.response?.updatedInput?.answers?.['Pick DB?'] || 'missing';
      emit({ type: 'system', subtype: 'task_notification', session_id: sid, task_id: 'bg-1', status: 'completed', summary: 'Found 3 files' });
      emit({ type: 'stream_event', session_id: sid, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Using ' + answer } } });
      emit({
        type: 'result',
        subtype: 'success',
        session_id: sid,
        is_error: false,
        total_cost_usd: 0.012,
        usage: { input_tokens: 400, output_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 },
        modelUsage: { 'claude-sonnet-4-5': { contextWindow: 200000 } },
      });
    });
  }
});
`

describe('Codex & Claude native advanced capabilities & first-class session controls', () => {
  it('supports Codex outputDelta, tokenUsage, subagent_update, retry notice, requestUserInput, and steer/fork/rewind/compact/delete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-codex-adv-'))
    const script = join(dir, 'mock-codex-adv.cjs')
    writeFileSync(script, MOCK_CODEX_ADVANCED, 'utf8')

    const events: AcpSessionEvent[] = []
    const permissionRequests: Array<{ kind?: string; nonAutoApprovable?: boolean; title?: string }> = []
    const notifications: string[] = []
    let steer: (() => Promise<unknown>) | undefined

    const client = new AcpClient({
      workspaceRoot: dir,
      runtime: {
        ...codexNativeRuntimePlugin,
        spawn: { resolveCommand: () => ({ command: process.execPath, args: [script] }) },
      },
      callbacks: {
        onSessionEvent: (e) => events.push(e),
        onNativeNotification: ({ method }) => notifications.push(method),
        onNativeRequest: async ({ method }) => method === 'item/tool/call'
          ? { success: true, contentItems: [{ type: 'inputText', text: 'lookup result' }] }
          : undefined,
        onElicitationRequest: async () => ({ action: 'accept', content: { confirm: true } }),
        onPermissionRequest: async (req) => {
          permissionRequests.push({
            kind: req.kind,
            nonAutoApprovable: req.nonAutoApprovable,
            title: req.toolCall?.title,
          })
          await steer?.()
          return { outcome: 'selected', optionId: 'Fast' }
        },
      },
    })

    try {
      expect((await client.connect()).ok).toBe(true)
      const opened = await client.createSession({
        mcpServers: [{ name: 'montree', url: 'http://127.0.0.1:9999/mcp', headers: [{ name: 'X-Test', value: 'fixture' }] }],
        nativeOptions: { dynamicTools: [{ name: 'lookup', description: 'Fixture lookup', inputSchema: { type: 'object' } }] },
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const session = opened.value
      steer = async () => {
        expect(await session.rewind()).toMatchObject({ ok: false, error: { code: 'INVALID_STATE' } })
        expect((await session.steer('Focus on tests')).ok).toBe(true)
      }

      const promptRes = await session.prompt('Run analysis')
      expect(promptRes.ok).toBe(true)

      expect(permissionRequests).toEqual([
        { kind: 'question', nonAutoApprovable: true, title: 'Select mode?' },
      ])
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'provider_notice', kind: 'retry', message: 'Retrying transient 503' }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'subagent_update', agentId: 'sub-1', state: 'running', label: 'Researcher' }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'context_usage', usedTokens: 1500, maxTokens: 200000, inputTokens: 1000, outputTokens: 500 }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'message_delta', role: 'agent', text: 'Picked Fast' }),
      )

      expect(notifications).toContain('account/updated')
      expect(events).toContainEqual(expect.objectContaining({ type: 'thread_goal', goal: { objective: 'Verify output' } }))
      expect(session.controls).toMatchObject({ rewind: 'conversation', fork: 'checkpoint', steering: 'inject', compact: 'plain' })
      expect(await session.rewind({ userMessageId: 'claude-only' })).toMatchObject({ ok: false })
      expect(await session.compact({ instructions: 'never drop this' })).toMatchObject({ ok: false })
      const forked = await session.fork({ lastTurnId: 'turn-1' })
      expect(forked.ok).toBe(true)
      if (forked.ok) expect(forked.value.sessionId).toBe('thr-adv-forked')
      expect((await session.rewind({ numTurns: 2 })).ok).toBe(true)
      expect(await session.rewind({ beforeTurnId: 'foreign-thread' }))
        .toMatchObject({ ok: false, error: { rpcCode: -32603 } })
      expect(await session.rewind({ beforeTurnId: 'turn-1', numTurns: 2 })).toMatchObject({ ok: false })
      expect((await session.rewind({ beforeTurnId: 'do-not-revert', dryRun: true })).ok).toBe(true)
      expect((await client.requestAgent('debug/legacy-history')).ok).toBe(true)
      expect((await session.rewind({ numTurns: 1 })).ok).toBe(true)
      expect((await session.compact()).ok).toBe(true)
      expect((await session.delete()).ok).toBe(true)

      const debug = await client.requestAgent<Record<string, unknown>>('debug/recorded', {})
      expect(debug.ok).toBe(true)
      if (debug.ok) {
        expect(debug.value).toMatchObject({
          rolledBack: 1,
          revert: { threadId: 'thr-adv-1', beforeTurnId: 'turn-0' },
          fork: { threadId: 'thr-adv-1', lastTurnId: 'turn-1' },
          steered: { expectedTurnId: 'turn-1' },
          dynamic: { success: true, contentItems: [{ type: 'inputText', text: 'lookup result' }] },
          dynamicTools: [{ name: 'lookup' }],
          elicitation: { action: 'accept', content: { confirm: true }, _meta: null },
          compacted: true,
          archived: 'thr-adv-1',
          mcpConfig: { mcp_servers: { montree: { url: 'http://127.0.0.1:9999/mcp', http_headers: { 'X-Test': 'fixture' } } } },
        })
      }
    } finally {
      await client.disconnect()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports Claude effort budget, AskUserQuestion answers, usage/subagent/compact events, MCP injection, and steer/fork/rewind/compact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-claude-adv-'))
    const script = join(dir, 'mock-claude-adv.cjs')
    writeFileSync(script, MOCK_CLAUDE_ADVANCED, 'utf8')

    const events: AcpSessionEvent[] = []
    const permissionRequests: Array<{ kind?: string; nonAutoApprovable?: boolean; title?: string }> = []

    const client = new AcpClient({
      workspaceRoot: dir,
      runtime: {
        ...claudeNativeRuntimePlugin,
        spawn: { resolveCommand: () => ({ command: process.execPath, args: [script] }) },
      },
      callbacks: {
        onSessionEvent: (e) => events.push(e),
        onPermissionRequest: async (req) => {
          permissionRequests.push({
            kind: req.kind,
            nonAutoApprovable: req.nonAutoApprovable,
            title: req.toolCall?.title,
          })
          return { outcome: 'selected', optionId: 'Postgres' }
        },
      },
    })

    try {
      expect((await client.connect()).ok).toBe(true)
      const opened = await client.createSession({
        mcpServers: [{ name: 'local-mcp', command: 'node', args: ['srv.js'] }],
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const session = opened.value

      expect((await session.setConfigOption('effort', 'high')).ok).toBe(true)
      expect((await session.prompt('Configure database')).ok).toBe(true)

      expect(permissionRequests).toEqual([
        { kind: 'question', nonAutoApprovable: true, title: 'Pick DB?' },
      ])
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'message_delta', role: 'agent', text: 'Using Postgres' }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'subagent_update', agentId: 'bg-1', state: 'completed', summary: 'Found 3 files' }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'context_usage', usedTokens: 550, maxTokens: 200000, costUsd: 0.012 }),
      )

      expect((await session.steer('STEER: keep it concise')).ok).toBe(true)
      expect((await session.compact({ instructions: 'preserve schemas' })).ok).toBe(true)
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'provider_notice', kind: 'info', message: 'Context compaction completed.' }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({ raw: expect.objectContaining({ update: expect.objectContaining({ sessionUpdate: 'compaction_update', status: 'completed' }) }) }),
      )
      expect(session.controls).toMatchObject({ rewind: 'files', compact: 'instructions' })
      expect(await session.fork({ beforeTurnId: 'codex-only' })).toMatchObject({ ok: false })
      expect(await session.rewind({ numTurns: 1 })).toMatchObject({ ok: false })
      expect((await session.rewind({ userMessageId: 'msg-7' })).ok).toBe(true)
      const forked = await session.fork()
      expect(forked.ok).toBe(true)
      if (forked.ok) expect(forked.value.sessionId).toBe('claude-forked-2')

      const state = await client.requestAgent<Record<string, unknown>>('control/debug_state', {})
      expect(state.ok).toBe(true)
      if (state.ok) {
        expect(state.value).toMatchObject({
          thinkingTokens: 32000,
          rewound: 'msg-7',
          mcpServers: { 'local-mcp': { type: 'stdio', command: 'node', args: ['srv.js'] } },
          steeredTexts: ['STEER: keep it concise'],
        })
      }
    } finally {
      await client.disconnect()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
