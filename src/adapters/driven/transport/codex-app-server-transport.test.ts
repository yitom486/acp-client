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
            inputModalities: ['text', 'image'],
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
          },
          {
            model: 'gpt-5.4-mini',
            displayName: 'GPT-5.4 Mini',
            inputModalities: ['text', 'audio'],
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

      expect(client.capabilities.audioPromptSupport).toBe('unsupported')
      expect(opened.value.capabilities.audioPromptSupport).toBe('unsupported')
      const updatedConfig = await client.setSessionConfigOption('thr-1', 'model', 'gpt-5.4-mini')
      expect(updatedConfig.ok).toBe(true)
      expect(opened.value.capabilities.audioPromptSupport).toBe('supported')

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

      const sibling = await opened.value.fork()
      expect(sibling.ok).toBe(true)
      if (!sibling.ok) return
      expect(sibling.value.capabilities.audioPromptSupport).toBe('supported')
      expect((await sibling.value.setConfigOption('model', 'gpt-5.4')).ok).toBe(true)
      expect(sibling.value.capabilities.audioPromptSupport).toBe('unsupported')
      expect(opened.value.capabilities.audioPromptSupport).toBe('supported')
      expect(client.capabilities.audioPromptSupport).toBe('unknown')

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

  it('exposes permission modes, fast/serviceTier, collaboration_mode, and reconciles on model switch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-codex-native-options-'))
    const scriptPath = join(dir, 'mock-codex-options.cjs')
    const mockScript = `
const readline = require('node:readline');
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
let turnCount = 0;
const turnParamsHistory = [];

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.id === undefined) return;
  const reply = (result) => send({ id: frame.id, result });
  switch (frame.method) {
    case 'initialize':
      return reply({ serverInfo: { name: 'codex-app-server', version: '0.168.0' } });
    case 'model/list':
      return reply({
        data: [
          {
            model: 'gpt-5.4',
            displayName: 'GPT-5.4',
            isDefault: true,
            defaultReasoningEffort: 'high',
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
            serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Priority speed' }],
          },
          {
            model: 'gpt-5.4-mini',
            displayName: 'GPT-5.4 Mini',
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: ['low', 'medium'],
            additionalSpeedTiers: ['fast'],
          },
          {
            model: 'gpt-5.4-flex',
            displayName: 'GPT-5.4 Flex',
            supportedReasoningEfforts: ['low'],
            serviceTiers: [
              { id: 'fast', name: 'Fast' },
              { id: 'flex', name: 'Flex' },
            ],
          },
          {
            model: 'gpt-5.4-nano',
            displayName: 'GPT-5.4 Nano',
            supportedReasoningEfforts: ['low'],
            serviceTiers: [],
          },
        ],
      });
    case 'account/read':
      return reply({ account: { id: 'acc-1' }, requiresOpenaiAuth: false });
    case 'thread/start':
      return reply({ thread: { id: 'thr-opt' }, model: 'gpt-5.4', reasoningEffort: 'high' });
    case 'thread/unsubscribe':
      return reply({});
    case 'turn/start': {
      turnCount += 1;
      turnParamsHistory.push(frame.params);
      const turnId = 'turn-' + turnCount;
      reply({ turn: { id: turnId, status: 'inProgress' } });
      send({ method: 'turn/started', params: { threadId: frame.params.threadId, turn: { id: turnId, status: 'inProgress' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: frame.params.threadId, delta: 'ok' } });
      send({ method: 'turn/completed', params: { threadId: frame.params.threadId, turn: { id: turnId, status: 'completed' } } });
      return;
    }
    case 'debug/turns':
      return reply({ turns: turnParamsHistory });
    default:
      send({ id: frame.id, error: { code: -32601, message: 'Method not found: ' + frame.method } });
  }
});
`
    writeFileSync(scriptPath, mockScript, 'utf8')

    const events: AcpSessionEvent[] = []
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
        onSessionEvent: (event) => events.push(event),
      },
    })

    try {
      const connected = await client.connect()
      expect(connected.ok).toBe(true)

      const opened = await client.createSession()
      expect(opened.ok).toBe(true)
      if (!opened.ok) return

      // Initial modes & configOptions
      expect(opened.value.modes).toEqual({
        currentModeId: 'auto',
        availableModes: expect.arrayContaining([
          expect.objectContaining({ id: 'read-only', name: 'Read Only' }),
          expect.objectContaining({ id: 'auto', name: 'Auto' }),
          expect.objectContaining({ id: 'full-access', name: 'Full Access' }),
        ]),
      })
      const initialConfig = opened.value.configOptions
      expect(initialConfig.find((o) => o.configId === 'fast')).toMatchObject({
        type: 'boolean',
        currentValue: false,
      })
      expect(initialConfig.find((o) => o.configId === 'collaboration_mode')).toMatchObject({
        type: 'select',
        currentValue: 'default',
      })

      // Switch permission mode + fast + plan collaboration mode
      const modeRes = await client.setSessionMode('thr-opt', 'full-access')
      expect(modeRes.ok).toBe(true)
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'update',
          updateType: 'current_mode_update',
          raw: expect.objectContaining({
            update: expect.objectContaining({ sessionUpdate: 'current_mode_update', currentModeId: 'full-access' }),
          }),
        }),
      )

      const fastRes = await client.setSessionConfigOption('thr-opt', 'fast', true)
      expect(fastRes.ok).toBe(true)
      const planRes = await client.setSessionConfigOption('thr-opt', 'collaboration_mode', 'plan')
      expect(planRes.ok).toBe(true)

      const turn1 = await opened.value.prompt('Plan something')
      expect(turn1.ok).toBe(true)

      // Switch to gpt-5.4-mini: reconciles effort ('high' -> 'medium') and fast tier ('priority' -> 'fast')
      const miniRes = await client.setSessionConfigOption('thr-opt', 'model', 'gpt-5.4-mini')
      expect(miniRes.ok).toBe(true)
      const miniConfig = (miniRes.ok ? (miniRes.value as { configOptions: Array<Record<string, unknown>> }).configOptions : [])
      expect(miniConfig.find((o) => o.configId === 'effort')?.currentValue).toBe('medium')
      expect(miniConfig.find((o) => o.configId === 'fast')?.currentValue).toBe(true)

      // Switch mode to read-only and turn off collaboration plan
      expect((await client.setSessionMode('thr-opt', 'read-only')).ok).toBe(true)
      expect((await client.setSessionConfigOption('thr-opt', 'collaboration_mode', 'default')).ok).toBe(true)
      expect((await opened.value.prompt('Inspect')).ok).toBe(true)

      // Switch to gpt-5.4-flex: exposes multi-tier select `service_tier`
      const flexRes = await client.setSessionConfigOption('thr-opt', 'model', 'gpt-5.4-flex')
      expect(flexRes.ok).toBe(true)
      const flexConfig = (flexRes.ok ? (flexRes.value as { configOptions: Array<Record<string, unknown>> }).configOptions : [])
      expect(flexConfig.find((o) => o.configId === 'service_tier')).toMatchObject({
        type: 'select',
        currentValue: 'fast',
      })
      expect((await client.setSessionConfigOption('thr-opt', 'service_tier', 'flex')).ok).toBe(true)

      // Switch to gpt-5.4-nano (no serviceTiers): hides fast/service_tier and resets to default
      const nanoRes = await client.setSessionConfigOption('thr-opt', 'model', 'gpt-5.4-nano')
      expect(nanoRes.ok).toBe(true)
      const nanoConfig = (nanoRes.ok ? (nanoRes.value as { configOptions: Array<Record<string, unknown>> }).configOptions : [])
      expect(nanoConfig.find((o) => o.configId === 'fast')).toBeUndefined()
      expect(nanoConfig.find((o) => o.configId === 'service_tier')).toBeUndefined()
      expect((await opened.value.prompt('Quick')).ok).toBe(true)

      const debug = await client.requestAgent<{ turns: Array<Record<string, unknown>> }>('debug/turns', {})
      expect(debug.ok).toBe(true)
      if (!debug.ok) return

      expect(debug.value.turns[0]).toMatchObject({
        model: 'gpt-5.4',
        effort: 'high',
        serviceTier: 'priority',
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'dangerFullAccess' },
        collaborationMode: {
          mode: 'plan',
          settings: { model: 'gpt-5.4', reasoning_effort: 'high', developer_instructions: null },
        },
      })
      expect(debug.value.turns[1]).toMatchObject({
        model: 'gpt-5.4-mini',
        effort: 'medium',
        serviceTier: 'fast',
        approvalPolicy: 'on-request',
        sandboxPolicy: { type: 'readOnly' },
        collaborationMode: {
          mode: 'default',
          settings: { model: 'gpt-5.4-mini', reasoning_effort: 'medium', developer_instructions: null },
        },
      })
      expect(debug.value.turns[2]).toMatchObject({
        model: 'gpt-5.4-nano',
        effort: 'low',
        serviceTier: 'default',
      })
    } finally {
      await client.disconnect()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('advertises audio capability from model/list, forwards audio blocks, and redacts inline base64 in MCP tool telemetry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-codex-media-'))
    const scriptPath = join(dir, 'mock-codex-media.cjs')
    const mockScript = `
const readline = require('node:readline');
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
let capturedInput = null;
const hugeB64 = 'A'.repeat(4096);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.id === undefined) return;
  const reply = (result) => send({ id: frame.id, result });
  switch (frame.method) {
    case 'initialize':
      return reply({ serverInfo: { name: 'codex-app-server', version: '0.177.1' } });
    case 'model/list':
      return reply({
        data: [
          { model: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', isDefault: true, inputModalities: ['text', 'image', 'audio'] },
          { model: 'text-only', inputModalities: ['text'] },
          { model: 'unspecified' },
        ],
      });
    case 'account/read':
      return reply({ account: { id: 'acc-1' }, requiresOpenaiAuth: false });
    case 'thread/start':
      return reply({ thread: { id: 'thr-media' }, model: 'gpt-6.3-astra' });
    case 'turn/start': {
      capturedInput = frame.params.input;
      reply({ turn: { id: 'turn-media', status: 'inProgress' } });
      send({ method: 'turn/started', params: { threadId: 'thr-media', turn: { id: 'turn-media', status: 'inProgress' } } });
      send({
        method: 'item/completed',
        params: {
          threadId: 'thr-media',
          item: {
            id: 'mcp-1',
            type: 'mcpToolCall',
            server: 'dawnsight',
            tool: 'dawnsight_capture_audio_clip',
            arguments: { startMs: 0, endMs: 2000 },
            status: 'completed',
            result: {
              content: [
                { type: 'text', text: 'audio ok' },
                { type: 'audio', mimeType: 'audio/mpeg', data: hugeB64 },
                { type: 'resource', resource: { uri: 'dawnsight://clip/1/0-2000.mp4', mimeType: 'video/mp4', blob: hugeB64 } },
              ],
            },
          },
        },
      });
      send({ method: 'turn/completed', params: { threadId: 'thr-media', turn: { id: 'turn-media', status: 'completed' } } });
      return;
    }
    case 'debug/input':
      return reply({ input: capturedInput });
    default:
      return reply({});
  }
});
`
    writeFileSync(scriptPath, mockScript, 'utf8')
    const rawUpdates: Array<Record<string, unknown>> = []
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
        onSessionUpdate: (payload) => rawUpdates.push(payload),
      },
    })

    try {
      const connected = await client.connect()
      expect(connected.ok).toBe(true)
      if (!connected.ok) return
      expect(connected.value.init.agentCapabilities?.promptCapabilities?.audio).toBe(true)

      const opened = await client.createSession({ cwd: dir })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return

      const promptRes = await opened.value.prompt('', {
        blocks: [
          { type: 'text', text: 'Listen' },
          { type: 'audio', mimeType: 'audio/mpeg', data: 'SUQz' },
        ],
      })
      expect(promptRes.ok).toBe(true)

      const debug = await client.requestAgent<{ input: Array<Record<string, unknown>> }>('debug/input', {})
      expect(debug.ok).toBe(true)
      if (!debug.ok) return
      expect(debug.value.input).toEqual([
        { type: 'text', text: 'Listen' },
        { type: 'audio', url: 'data:audio/mpeg;base64,SUQz' },
      ])

      const session = opened.value
      const audio = { type: 'audio' as const, mimeType: 'audio/mpeg', data: 'SUQz' }
      expect(session.capabilities.audioPromptSupport).toBe('supported')
      expect((await session.setConfigOption('model', 'text-only')).ok).toBe(true)
      expect(session.capabilities.audioPromptSupport).toBe('unsupported')
      expect(await session.prompt('', { blocks: [audio] })).toMatchObject({
        ok: false, error: { code: 'ACP_UNSUPPORTED' },
      })
      expect((await session.prompt('', {
        blocks: [audio, audio, { type: 'text', text: 'after' }], audioFallbackText: 'transcript',
      })).ok).toBe(true)
      expect(await client.requestAgent('debug/input', {})).toEqual({
        ok: true, value: { input: [{ type: 'text', text: 'transcript' }, { type: 'text', text: 'after' }] },
      })
      expect((await session.setConfigOption('model', 'unspecified')).ok).toBe(true)
      expect(session.capabilities.audioPromptSupport).toBe('unknown')
      expect((await session.prompt('', { blocks: [audio] })).ok).toBe(true)
      expect(await client.requestAgent('debug/input', {})).toEqual({
        ok: true, value: { input: [{ type: 'audio', url: 'data:audio/mpeg;base64,SUQz' }] },
      })

      const toolUpdate = rawUpdates
        .map((entry) => entry.update as Record<string, unknown> | undefined)
        .find((u) => u?.sessionUpdate === 'tool_call_update' && u?.toolCallId === 'mcp-1')
      expect(toolUpdate).toBeDefined()
      expect((toolUpdate?.rawInput as Record<string, unknown>)?.result).toBeUndefined()
      expect((toolUpdate?.rawInput as Record<string, unknown>)?.arguments).toEqual({ startMs: 0, endMs: 2000 })
      const serialized = JSON.stringify(toolUpdate?.rawOutput)
      expect(serialized).not.toContain('A'.repeat(2000))
      expect(serialized).toContain('audio/mpeg base64 omitted from telemetry: 4096 chars')
      expect(serialized).toContain('video/mp4 base64 omitted from telemetry: 4096 chars')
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

  it('forwards Codex agentMessage messageId/lifecycle, retry notice additionalDetails, and normalized promptTokens', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-codex-retry-'))
    const scriptPath = join(dir, 'mock-codex-retry.cjs')
    const mockScript = `
const readline = require('node:readline');
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
let turnCount = 0;

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.id === undefined) return;
  const reply = (result) => send({ id: frame.id, result });
  switch (frame.method) {
    case 'initialize':
      return reply({ serverInfo: { name: 'codex-app-server', version: '0.177.1' } });
    case 'model/list':
      return reply({ data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true }] });
    case 'account/read':
      return reply({ account: { id: 'acc-1' }, requiresOpenaiAuth: false });
    case 'thread/start':
      return reply({ thread: { id: 'thr-retry' }, model: 'gpt-5.4' });
    case 'turn/start': {
      turnCount += 1;
      const turnId = 'turn-' + turnCount;
      reply({ turn: { id: turnId, status: 'inProgress' } });
      send({ method: 'turn/started', params: { threadId: 'thr-retry', turn: { id: turnId, status: 'inProgress' } } });
      if (turnCount === 1) {
        send({
          method: 'item/started',
          params: { threadId: 'thr-retry', item: { id: 'msg-aborted', type: 'agentMessage', phase: 'commentary', text: '' } },
        });
        send({
          method: 'item/agentMessage/delta',
          params: { threadId: 'thr-retry', itemId: 'msg-aborted', delta: '这个地方' },
        });
        send({
          method: 'error',
          params: {
            threadId: 'thr-retry',
            turnId,
            willRetry: true,
            error: {
              message: 'Reconnecting... 4/5',
              additionalDetails: 'stream disconnected before completion: 502: you can retry your request',
              codexErrorInfo: 'responseStreamDisconnected',
            },
          },
        });
        send({
          method: 'item/started',
          params: { threadId: 'thr-retry', item: { id: 'msg-final', type: 'agentMessage', phase: 'final_answer', text: '' } },
        });
        send({
          method: 'item/agentMessage/delta',
          params: { threadId: 'thr-retry', itemId: 'msg-final', delta: 'Natural English: OK' },
        });
        send({
          method: 'item/completed',
          params: { threadId: 'thr-retry', item: { id: 'msg-final', type: 'agentMessage', phase: 'final_answer', text: 'Natural English: OK' } },
        });
        send({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'thr-retry',
            tokenUsage: {
              modelContextWindow: 272000,
              last: {
                totalTokens: 191000,
                inputTokens: 190000,
                cachedInputTokens: 186200,
                outputTokens: 1000,
              },
            },
          },
        });
        send({ method: 'turn/completed', params: { threadId: 'thr-retry', turn: { id: turnId, status: 'completed' } } });
      } else {
        send({
          method: 'error',
          params: {
            threadId: 'thr-retry',
            turnId,
            willRetry: false,
            error: {
              message: 'Stream disconnected',
              additionalDetails: '502 bad gateway after 5/5 attempts',
            },
          },
        });
      }
      return;
    }
    default:
      send({ id: frame.id, error: { code: -32601, message: 'Method not found: ' + frame.method } });
  }
});
`
    writeFileSync(scriptPath, mockScript, 'utf8')

    const events: AcpSessionEvent[] = []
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
        onSessionEvent: (event) => events.push(event),
      },
    })

    try {
      expect((await client.connect()).ok).toBe(true)
      const opened = await client.createSession({ cwd: dir })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return

      const turn1 = await opened.value.prompt('Test retry')
      expect(turn1.ok).toBe(true)

      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'message_item',
          messageId: 'msg-aborted',
          phase: 'started',
          messagePhase: 'commentary',
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'message_delta',
          role: 'agent',
          messageId: 'msg-aborted',
          text: '这个地方',
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'provider_notice',
          kind: 'retry',
          message: 'Reconnecting... 4/5',
          detail: 'stream disconnected before completion: 502: you can retry your request',
          willRetry: true,
          retryAction: 'reset_pending_message',
          attempt: 4,
          maxAttempts: 5,
          code: 'responseStreamDisconnected',
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'message_delta',
          role: 'agent',
          messageId: 'msg-final',
          text: 'Natural English: OK',
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'message_item',
          messageId: 'msg-final',
          phase: 'completed',
          messagePhase: 'final_answer',
          text: 'Natural English: OK',
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'context_usage',
          usedTokens: 191000,
          maxTokens: 272000,
          promptTokens: 190000,
          inputTokens: 3800,
          outputTokens: 1000,
          cachedReadTokens: 186200,
          turnSpend: expect.objectContaining({
            uncachedInputTokens: 3800,
            cachedReadTokens: 186200,
            outputTokens: 1000,
            reasoningIncludedInOutput: true,
            stepCount: 1,
            accounting: 'turn_cumulative',
          }),
        }),
      )

      const turn2 = await opened.value.prompt('Test terminal error')
      expect(turn2.ok).toBe(false)
      if (!turn2.ok) {
        expect(turn2.error.message).toContain('Stream disconnected')
        expect(turn2.error.message).toContain('502 bad gateway after 5/5 attempts')
      }
    } finally {
      await client.disconnect()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
