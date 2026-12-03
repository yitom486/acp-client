import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AcpSessionEvent } from '../../../domain/session/session-events'
import { AcpClient } from '../../driving/sdk/acp-client'
import { codexNativeRuntimePlugin, resolveCodexCliCommand } from '../runtimes/codex/codex-native'

const MOCK_CODEX_APP_SERVER = `
const readline = require('node:readline');
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
let pendingApproval = null;
let lastTurnParams = null;

// Emit a noisy non-JSON banner line to verify NdjsonGuardTransform resilience.
process.stdout.write('Codex app-server starting...\\n');

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }

  if (frame.method === undefined && frame.id === 'appr-1') {
    if (pendingApproval) pendingApproval(frame.result);
    return;
  }
  if (frame.id === undefined) return;

  const reply = (result) => send({ id: frame.id, result });
  switch (frame.method) {
    case 'initialize':
      return reply({ serverInfo: { name: 'codex-app-server', version: '0.167.0' } });
    case 'model/list':
      return reply({
        data: [
          {
            model: 'gpt-5.4',
            displayName: 'GPT-5.4',
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
          },
          {
            model: 'gpt-5.4-mini',
            displayName: 'GPT-5.4 Mini',
            supportedReasoningEfforts: ['low', 'medium'],
          },
        ],
      });
    case 'account/read':
      return reply({ account: { id: 'acc-1' }, requiresOpenaiAuth: false });
    case 'thread/start':
      return reply({ thread: { id: 'thr-1' }, model: 'gpt-5.4', reasoningEffort: 'high' });
    case 'thread/resume':
      return reply({ thread: { id: frame.params.threadId }, model: 'gpt-5.4' });
    case 'thread/unsubscribe':
      return reply({});
    case 'thread/fork':
      return reply({ thread: { id: 'thr-forked' }, lastModel: lastTurnParams?.model });
    case 'turn/start': {
      lastTurnParams = frame.params;
      reply({ turn: { id: 'turn-1', status: 'inProgress' } });
      send({ method: 'turn/started', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'inProgress' } } });
      send({ method: 'item/reasoning/summaryTextDelta', params: { threadId: 'thr-1', delta: 'Thinking...' } });
      send({
        method: 'item/started',
        params: { threadId: 'thr-1', item: { id: 'cmd-1', type: 'commandExecution', command: 'echo hi' } },
      });
      new Promise((resolve) => { pendingApproval = resolve; }).then((decision) => {
        send({
          method: 'item/completed',
          params: {
            threadId: 'thr-1',
            item: { id: 'cmd-1', type: 'commandExecution', command: 'echo hi', status: 'completed', decision },
          },
        });
        send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', delta: 'Hello from native Codex!' } });
        send({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed' } } });
      });
      send({
        id: 'appr-1',
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'thr-1',
          turnId: 'turn-1',
          itemId: 'cmd-1',
          command: 'echo hi',
          availableDecisions: ['accept', 'decline'],
        },
      });
      return;
    }
    default:
      send({ id: frame.id, error: { code: -32601, message: 'Method not found: ' + frame.method } });
  }
});
`

describe('CodexAppServerTransport & codexNativeRuntimePlugin (real stdio end-to-end)', () => {
  it('connects, streams thought/tool/message deltas, handles approvals, and passes through native RPCs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-codex-native-'))
    const scriptPath = join(dir, 'mock-codex-app-server.cjs')
    writeFileSync(scriptPath, MOCK_CODEX_APP_SERVER, 'utf8')

    const events: AcpSessionEvent[] = []
    const onPermissionRequest = vi.fn(async () => ({
      outcome: 'selected' as const,
      optionId: 'accept',
    }))

    const client = new AcpClient({
      runtime: {
        ...codexNativeRuntimePlugin,
        manifest: {
          ...codexNativeRuntimePlugin.manifest,
          command: process.execPath,
          args: [scriptPath],
        },
      },
      workspaceRoot: dir,
      dataDir: join(dir, 'data'),
      callbacks: {
        onPermissionRequest,
        onSessionEvent: (event) => events.push(event),
      },
    })

    try {
      const connected = await client.connect()
      expect(connected.ok).toBe(true)
      expect(client.capabilities.fork).toBe('checkpoint')
      expect(client.capabilities.rewind).toBe(true)
      expect(client.capabilities.resumeSession).toBe(true)

      const opened = await client.createSession()
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      expect(opened.value.sessionId).toBe('thr-1')

      const updatedConfig = await client.setSessionConfigOption('thr-1', 'model', 'gpt-5.4-mini')
      expect(updatedConfig.ok).toBe(true)

      const prompted = await opened.value.prompt('Say hello')
      expect(prompted.ok).toBe(true)
      if (prompted.ok) {
        expect((prompted.value as { stopReason?: string }).stopReason).toBe('end_turn')
      }

      expect(onPermissionRequest).toHaveBeenCalledTimes(1)
      expect(onPermissionRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'thr-1',
          toolCall: expect.objectContaining({ title: 'echo hi', kind: 'execute' }),
        }),
      )

      expect(events).toContainEqual(
        expect.objectContaining({ type: 'message_delta', role: 'thought', text: 'Thinking...' }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'tool_call', toolCallId: 'cmd-1', phase: 'created', status: 'in_progress' }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'tool_call', toolCallId: 'cmd-1', phase: 'updated', status: 'completed' }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'message_delta', role: 'agent', text: 'Hello from native Codex!' }),
      )

      // Native codex app-server RPC passthrough (e.g. thread/fork) works directly.
      const forked = await client.requestAgent('thread/fork', { threadId: 'thr-1' })
      expect(forked.ok).toBe(true)
      if (forked.ok) {
        expect(forked.value).toEqual({ thread: { id: 'thr-forked' }, lastModel: 'gpt-5.4-mini' })
      }
    } finally {
      await client.disconnect()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolves host codex CLI on PATH for native app-server mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-codex-resolve-'))
    try {
      writeFileSync(join(dir, 'codex'), '#!/bin/sh\n')
      expect(resolveCodexCliCommand({ platform: 'linux', env: { PATH: dir }, home: dir })).toEqual({
        command: 'codex',
        args: ['app-server'],
      })
      expect(
        resolveCodexCliCommand({ platform: 'linux', env: { PATH: '' }, home: join(dir, 'empty') }),
      ).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
