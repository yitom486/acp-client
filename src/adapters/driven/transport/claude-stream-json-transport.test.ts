import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AcpSessionEvent } from '../../../domain/session/session-events'
import { AcpClient } from '../../driving/sdk/acp-client'
import {
  CLAUDE_NATIVE_STREAM_JSON_ARGS,
  claudeNativeRuntimePlugin,
  resolveClaudeCliCommand,
} from '../runtimes/claude/claude-native'

const MOCK_CLAUDE_STREAM_JSON = `
const readline = require('node:readline');
const emit = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
let currentModel = 'claude-sonnet-4-5';
let currentMode = 'default';
let waitingApproval = null;

// Noisy non-JSON line should be diverted cleanly by NdjsonGuardTransform.
process.stdout.write('Claude Code CLI boot notice\\n');

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }

  if (frame.type === 'control_request') {
    const subtype = frame.request && frame.request.subtype;
    if (subtype === 'initialize') {
      emit({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: frame.request_id,
          response: {
            version: '2.1.280',
            model: currentModel,
            permissionMode: currentMode,
            commands: [{ name: 'compact', description: 'Compact context' }],
            models: [
              { value: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5' },
              { value: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
            ],
          },
        },
      });
      return;
    }
    if (subtype === 'set_model') {
      currentModel = frame.request.model;
      emit({
        type: 'control_response',
        response: { subtype: 'success', request_id: frame.request_id, response: {} },
      });
      return;
    }
    if (subtype === 'set_permission_mode') {
      currentMode = frame.request.mode;
      emit({
        type: 'control_response',
        response: { subtype: 'success', request_id: frame.request_id, response: { mode: currentMode } },
      });
      return;
    }
    if (subtype === 'mcp_status') {
      emit({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: frame.request_id,
          response: { servers: [{ name: 'local', status: 'connected' }], model: currentModel, mode: currentMode },
        },
      });
      return;
    }
  }

  if (frame.type === 'control_response' && frame.response && frame.response.request_id === 'perm-1') {
    if (waitingApproval) waitingApproval(frame.response);
    return;
  }

  if (frame.type === 'user') {
    const sid = frame.session_id || 'claude-sess-1';
    emit({
      type: 'system',
      subtype: 'init',
      session_id: sid,
      model: currentModel,
      claude_code_version: '2.1.280',
      slash_commands: ['compact', 'review'],
    });
    emit({
      type: 'rate_limit_event',
      session_id: sid,
      rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: 1796340000 },
    });
    emit({
      type: 'stream_event',
      session_id: sid,
      event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Reasoning...' } },
    });
    emit({
      type: 'rate_limit_event',
      session_id: sid,
      rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: 1796340000 },
    });
    emit({
      type: 'stream_event',
      session_id: sid,
      event: {
        type: 'content_block_start',
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
      },
    });
    new Promise((resolve) => { waitingApproval = resolve; }).then((approval) => {
      emit({
        type: 'user',
        session_id: sid,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok', is_error: approval.response?.behavior !== 'allow' }],
        },
      });
      emit({
        type: 'stream_event',
        session_id: sid,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done via native Claude!' } },
      });
      emit({ type: 'result', subtype: 'success', session_id: sid, is_error: false });
    });
    emit({
      type: 'control_request',
      request_id: 'perm-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        tool_use_id: 'toolu_1',
        input: { command: 'ls' },
      },
    });
  }
});
`

describe('ClaudeStreamJsonTransport & claudeNativeRuntimePlugin (real stdio end-to-end)', () => {
  it('connects, sets model, streams thought/tool/text deltas, handles can_use_tool, and passes through control/*', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-claude-native-'))
    const scriptPath = join(dir, 'mock-claude-stream-json.cjs')
    writeFileSync(scriptPath, MOCK_CLAUDE_STREAM_JSON, 'utf8')

    const events: AcpSessionEvent[] = []
    const onPermissionRequest = vi.fn(async () => ({
      outcome: 'selected' as const,
      optionId: 'allow',
    }))

    const client = new AcpClient({
      runtime: {
        ...claudeNativeRuntimePlugin,
        manifest: {
          ...claudeNativeRuntimePlugin.manifest,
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
      expect(client.capabilities.compactionInstructions).toBe(true)

      const opened = await client.createSession()
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const sessionId = opened.value.sessionId
      expect(opened.value.modes).toMatchObject({
        currentModeId: 'default',
        availableModes: expect.arrayContaining([
          expect.objectContaining({ id: 'default' }),
          expect.objectContaining({ id: 'acceptEdits' }),
          expect.objectContaining({ id: 'plan' }),
          expect.objectContaining({ id: 'bypassPermissions' }),
        ]),
      })
      // Commands from initialize response are available before the first prompt.
      expect(client.getAvailableCommands(sessionId)?.map((c) => c.name)).toEqual(['compact'])

      const modeRes = await client.setSessionMode(sessionId, 'plan')
      expect(modeRes.ok).toBe(true)
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'update',
          updateType: 'current_mode_update',
          raw: expect.objectContaining({
            update: expect.objectContaining({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' }),
          }),
        }),
      )

      const switched = await client.setSessionConfigOption(sessionId, 'model', 'claude-opus-4-6')
      expect(switched.ok).toBe(true)

      const prompted = await opened.value.prompt('List files')
      expect(prompted.ok).toBe(true)
      if (prompted.ok) {
        expect((prompted.value as { stopReason?: string }).stopReason).toBe('end_turn')
      }

      expect(onPermissionRequest).toHaveBeenCalledTimes(1)
      expect(onPermissionRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId,
          toolCall: expect.objectContaining({ title: 'Bash', kind: 'execute' }),
        }),
      )

      expect(events).toContainEqual(
        expect.objectContaining({ type: 'message_delta', role: 'thought', text: 'Reasoning...' }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'tool_call', toolCallId: 'toolu_1', phase: 'created', status: 'in_progress' }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'tool_call', toolCallId: 'toolu_1', phase: 'updated', status: 'completed' }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'message_delta', role: 'agent', text: 'Done via native Claude!' }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'provider_notice',
          kind: 'quota',
          message: 'Claude 5h limit is nearing its limit.',
          resetsAt: 1796340000000,
        }),
      )
      expect(client.getAvailableCommands(sessionId)?.map((c) => c.name)).toEqual(['compact', 'review'])

      // Native control request passthrough (`control/<subtype>`).
      const mcpStatus = await client.requestAgent('control/mcp_status', {})
      expect(mcpStatus.ok).toBe(true)
      if (mcpStatus.ok) {
        expect(mcpStatus.value).toEqual({
          servers: [{ name: 'local', status: 'connected' }],
          model: 'claude-opus-4-6',
          mode: 'plan',
        })
      }
    } finally {
      await client.disconnect()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolves host claude CLI strictly preferring PATH before standard local install dirs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-claude-resolve-'))
    try {
      const pathDir = join(dir, 'path-bin')
      const localDir = join(dir, '.local', 'bin')
      mkdirSync(pathDir, { recursive: true })
      mkdirSync(localDir, { recursive: true })
      const localBin = join(localDir, 'claude')
      writeFileSync(localBin, '#!/bin/sh\n')

      // When absent from PATH, falls back to ~/.local/bin/claude.
      expect(
        resolveClaudeCliCommand({ platform: 'linux', env: { PATH: '' }, home: dir }),
      ).toEqual({
        command: localBin,
        args: [...CLAUDE_NATIVE_STREAM_JSON_ARGS],
      })

      // Once present on PATH, host PATH always wins over ~/.local/bin.
      writeFileSync(join(pathDir, 'claude'), '#!/bin/sh\n')
      expect(
        resolveClaudeCliCommand({ platform: 'linux', env: { PATH: pathDir }, home: dir }),
      ).toEqual({
        command: 'claude',
        args: [...CLAUDE_NATIVE_STREAM_JSON_ARGS],
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
