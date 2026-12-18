import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AcpSessionEvent } from '../../../domain/session/session-events'
import { AcpClient } from '../../driving/sdk/acp-client'
import { piNativeRuntimePlugin, resolvePiCliCommand } from '../runtimes/pi'

const MOCK_PI_RPC = `
const readline = require('node:readline');
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
let currentModel = { provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' };
let thinkingLevel = 'medium';
let waitingUi = null;

// Non-JSON startup notice must be cleanly diverted by NdjsonGuardTransform.
process.stdout.write('Pi coding agent RPC mode ready\\n');

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }

  if (frame.type === 'get_state') {
    emit({
      type: 'response',
      id: frame.id,
      command: 'get_state',
      success: true,
      data: {
        sessionId: 'pi-sess-42',
        model: currentModel,
        thinkingLevel,
      },
    });
    return;
  }

  if (frame.type === 'get_available_models') {
    emit({
      type: 'response',
      id: frame.id,
      command: 'get_available_models',
      success: true,
      data: {
        models: [
          { provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
          { provider: 'openai', id: 'gpt-5', name: 'GPT-5' },
        ],
      },
    });
    return;
  }

  if (frame.type === 'get_commands') {
    emit({
      type: 'response',
      id: frame.id,
      command: 'get_commands',
      success: true,
      data: {
        commands: [{ name: 'compact', description: 'Compact session context' }],
      },
    });
    return;
  }

  if (frame.type === 'set_model') {
    currentModel = { provider: frame.provider, id: frame.modelId, name: frame.modelId };
    emit({ type: 'response', id: frame.id, command: 'set_model', success: true, data: {} });
    return;
  }

  if (frame.type === 'set_thinking_level') {
    thinkingLevel = frame.level;
    emit({ type: 'response', id: frame.id, command: 'set_thinking_level', success: true, data: {} });
    return;
  }

  if (frame.type === 'custom_ping') {
    emit({
      type: 'response',
      id: frame.id,
      command: 'custom_ping',
      success: true,
      data: { pong: frame.value, model: currentModel.id, thinkingLevel },
    });
    return;
  }

  if (frame.type === 'extension_ui_response' && waitingUi) {
    const resolve = waitingUi;
    waitingUi = null;
    resolve(frame);
    return;
  }

  if (frame.type === 'prompt') {
    emit({ type: 'response', id: frame.id, command: 'prompt', success: true, data: {} });
    emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_delta', delta: 'Thinking carefully...' },
    });
    emit({
      type: 'tool_execution_start',
      toolCallId: 'tool-1',
      toolName: 'bash',
      args: { command: 'echo hi' },
    });
    const askConfirm = new Promise((resolve) => { waitingUi = resolve; });
    emit({
      type: 'extension_ui_request',
      id: 'ui-confirm-1',
      method: 'confirm',
      title: 'Allow bash execution?',
    });
    askConfirm.then((confirmResp) => {
      const askSelect = new Promise((resolve) => { waitingUi = resolve; });
      emit({
        type: 'extension_ui_request',
        id: 'ui-select-1',
        method: 'select',
        title: 'Choose branch',
        options: ['main', 'dev'],
      });
      return askSelect.then((selectResp) => ({ confirmResp, selectResp }));
    }).then(({ confirmResp, selectResp }) => {
      emit({
        type: 'tool_execution_end',
        toolCallId: 'tool-1',
        toolName: 'bash',
        isError: !confirmResp.confirmed,
        result: { stdout: 'hi', branch: selectResp.value },
      });
      emit({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'text_delta',
          delta: 'Done on ' + String(selectResp.value || 'cancelled'),
        },
      });
      emit({ type: 'message_end', message: { stopReason: 'stop' } });
      emit({ type: 'agent_end' });
    });
    return;
  }
});
`

describe('PiJsonlRpcTransport & pi-native plugin', () => {
  it('runs initialize, config options, streaming deltas, tools, confirm/select UI, and pi/* passthrough', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-pi-native-'))
    const scriptPath = join(dir, 'mock-pi.cjs')
    writeFileSync(scriptPath, MOCK_PI_RPC, 'utf8')

    const events: AcpSessionEvent[] = []
    const permissionCalls: Array<{
      kind?: string
      nonAutoApprovable?: boolean
      title?: string
    }> = []
    const onPermissionRequest = vi.fn(async (req) => {
      permissionCalls.push({
        kind: req.kind,
        nonAutoApprovable: req.nonAutoApprovable,
        title: req.toolCall?.title,
      })
      if (req.kind === 'question') {
        return { outcome: 'selected' as const, optionId: 'dev' }
      }
      return { outcome: 'selected' as const, optionId: 'confirm' }
    })

    const client = new AcpClient({
      workspaceRoot: dir,
      runtime: {
        ...piNativeRuntimePlugin,
        spawn: {
          resolveCommand: () => ({ command: process.execPath, args: [scriptPath] }),
          getSpawnEnv: piNativeRuntimePlugin.spawn?.getSpawnEnv,
        },
      },
      callbacks: {
        onSessionEvent: (event) => events.push(event),
        onPermissionRequest,
      },
    })

    try {
      const connected = await client.connect()
      expect(connected.ok).toBe(true)
      if (!connected.ok) return
      expect(connected.value.init.agentInfo?.name).toBe('pi-rpc')

      const opened = await client.createSession()
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const session = opened.value
      expect(session.sessionId).toBe('pi-sess-42')
      expect(session.capabilities.audioPromptSupport).toBe('transport-unavailable')
      expect(await session.prompt('Listen', {
        blocks: [{ type: 'audio', mimeType: 'audio/mpeg', data: 'SUQz' }],
      })).toMatchObject({ ok: false, error: { code: 'ACP_UNSUPPORTED' } })
      expect(session.configOptions.map((c) => c.configId)).toEqual(['model', 'effort'])

      const modelRes = await session.setConfigOption('model', 'openai/gpt-5')
      expect(modelRes.ok).toBe(true)
      const effortRes = await session.setConfigOption('effort', 'high')
      expect(effortRes.ok).toBe(true)

      const passthrough = await client.requestAgent<{
        pong: string
        model: string
        thinkingLevel: string
      }>('pi/custom_ping', { value: 'ok' })
      expect(passthrough.ok).toBe(true)
      if (passthrough.ok) {
        expect(passthrough.value).toEqual({
          pong: 'ok',
          model: 'gpt-5',
          thinkingLevel: 'high',
        })
      }

      const promptRes = await session.prompt('Run echo')
      expect(promptRes.ok).toBe(true)
      if (promptRes.ok) {
        expect(promptRes.value).toEqual({ stopReason: 'end_turn' })
      }

      expect(onPermissionRequest).toHaveBeenCalledTimes(2)
      expect(permissionCalls[0]).toMatchObject({ title: 'Allow bash execution?' })
      expect(permissionCalls[1]).toEqual({
        kind: 'question',
        nonAutoApprovable: true,
        title: 'Choose branch',
      })

      expect(
        events.some((e) => e.type === 'message_delta' && e.role === 'thought' && e.text === 'Thinking carefully...'),
      ).toBe(true)
      expect(
        events.some((e) => e.type === 'message_delta' && e.role === 'agent' && e.text === 'Done on dev'),
      ).toBe(true)
      expect(
        events.some((e) => e.type === 'tool_call' && e.toolCallId === 'tool-1' && e.status === 'completed'),
      ).toBe(true)

      // In auto mode the command is confirmed, but only a human can choose a branch.
      expect(session.setPermissionMode('auto').ok).toBe(true)
      expect((await session.prompt('Run echo again')).ok).toBe(true)
      expect(onPermissionRequest).toHaveBeenCalledTimes(3)
      expect(permissionCalls[2]).toEqual(permissionCalls[1])
      const calls = events.filter((event) => event.type === 'tool_call' && event.status === 'completed')
      expect(calls).toHaveLength(2)
    } finally {
      await client.disconnect()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolves local host pi strictly preferring PATH before user-dir fallbacks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-pi-path-'))
    const pathBinDir = join(dir, 'path-bin')
    const homeLocalBin = join(dir, '.local', 'bin')
    mkdirSync(pathBinDir, { recursive: true })
    mkdirSync(homeLocalBin, { recursive: true })
    writeFileSync(join(pathBinDir, 'pi'), '#!/bin/sh\n', 'utf8')
    writeFileSync(join(homeLocalBin, 'pi'), '#!/bin/sh\n', 'utf8')

    try {
      const fromPath = resolvePiCliCommand({
        platform: 'linux',
        env: { PATH: pathBinDir },
        home: dir,
      })
      expect(fromPath).toEqual({ command: 'pi', args: ['--mode', 'rpc'] })

      const fromHome = resolvePiCliCommand({
        platform: 'linux',
        env: { PATH: '' },
        home: dir,
      })
      expect(fromHome).toEqual({ command: join(homeLocalBin, 'pi'), args: ['--mode', 'rpc'] })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
