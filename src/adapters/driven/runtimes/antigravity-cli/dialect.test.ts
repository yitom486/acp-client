import { describe, expect, it } from 'vitest'
import {
  antigravityCliDialect,
  classifyAntigravityError,
  extractAntigravitySecurityWarning,
  normalizeAntigravityToolCallUpdate,
  parseAntigravityResetWaitMs,
  transformAntigravityPermissionRequest,
  transformAntigravitySessionUpdate,
} from './dialect'
import { antigravityCliRuntimePlugin, buildAntigravityCliSpawnEnv } from './index'

describe('antigravity-cli dialect & runtime safeguards', () => {
  it('exposes dialect, error classifier, and auto-update suppression spawn env on the plugin', () => {
    expect(antigravityCliRuntimePlugin.dialect).toBe(antigravityCliDialect)
    expect(antigravityCliDialect.compactCommand).toBe('/compact')
    expect(antigravityCliRuntimePlugin.capabilities?.compaction).toBe(true)
    expect(antigravityCliRuntimePlugin.capabilities?.steering).toBe('queue')
    expect(typeof antigravityCliRuntimePlugin.errors?.classifyError).toBe('function')

    const posixEnv = buildAntigravityCliSpawnEnv('linux', { PATH: '/usr/bin' })
    expect(posixEnv).toEqual({
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      envRemove: [],
    })

    const winEnv = buildAntigravityCliSpawnEnv('win32', {
      agy_cli_disable_auto_update: 'false',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
      PATH: 'C:\\Windows',
    })
    expect(winEnv).toEqual({
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      envRemove: ['agy_cli_disable_auto_update'],
    })
  })

  it('classifies interaction_* permission requests as non-auto-approvable questions', () => {
    const normalized = transformAntigravityPermissionRequest({
      sessionId: 'sess-1',
      method: 'session/request_permission',
      params: {
        toolCall: { toolCallId: 'interaction_42', title: 'Choose deployment target' },
        options: [
          { optionId: 'staging', name: 'Staging', kind: 'allow_once' },
          { optionId: 'prod', name: 'Production', kind: 'allow_once' },
        ],
      },
    })

    expect(normalized).toEqual({
      kind: 'question',
      nonAutoApprovable: true,
    })
  })

  it('extracts agy.security.warning metadata from permission options and clamps overly long text', () => {
    const longMsg = 'x'.repeat(600)
    const warning = extractAntigravitySecurityWarning({
      toolCall: { toolCallId: 'tool-1', title: 'Run shell command' },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        {
          optionId: 'allow_always',
          name: 'Allow always',
          kind: 'allow_always',
          _meta: {
            'agy.security.warning': {
              title: 'Broad workspace command permission',
              message: longMsg,
            },
          },
        },
      ],
    })

    expect(warning?.title).toBe('Broad workspace command permission')
    expect(warning?.message?.length).toBe(512)

    const normalized = transformAntigravityPermissionRequest({
      sessionId: 'sess-1',
      method: 'session/request_permission',
      params: {
        toolCall: { toolCallId: 'tool-1' },
        options: [
          {
            optionId: 'allow_always',
            _meta: {
              'agy.security.warning': { message: 'Grants unrestricted shell execution' },
            },
          },
        ],
      },
    })

    expect(normalized).toEqual({
      kind: 'permission',
      securityWarning: { message: 'Grants unrestricted shell execution' },
    })
  })

  it('normalizes command tool_call input/output aliases while preserving raw fields', () => {
    const normalized = normalizeAntigravityToolCallUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'cmd-1',
      rawInput: { CommandLine: 'git status', WorkingDirectory: '/repo' },
      rawOutput: { combined_output: 'clean\n', exit_code: 0 },
    })

    expect(normalized).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'cmd-1',
      rawInput: {
        CommandLine: 'git status',
        WorkingDirectory: '/repo',
        command: 'git status',
        cwd: '/repo',
      },
      rawOutput: {
        combined_output: 'clean\n',
        exit_code: 0,
        stdout: 'clean\n',
        exitCode: 0,
      },
    })

    expect(
      normalizeAntigravityToolCallUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'read-1',
        rawInput: { path: 'README.md' },
      }),
    ).toBeUndefined()
  })

  it('parses quota notices with reset durations, retry notices, and Google executor errors', () => {
    expect(parseAntigravityResetWaitMs('Resets in 2h30m0s.')).toBe((2 * 3600 + 30 * 60) * 1000)

    const now = 1_700_000_000_000
    const quota = transformAntigravitySessionUpdate({
      sessionId: 'sess-1',
      now,
      raw: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: '\u26a0 Individual quota reached. Please upgrade your subscription. Resets in 1h30m.',
          },
        },
      },
    })
    expect(quota?.events).toEqual([
      expect.objectContaining({
        type: 'provider_notice',
        kind: 'quota',
        sessionId: 'sess-1',
        message: 'Individual quota reached. Please upgrade your subscription. Resets in 1h30m.',
        resetsAt: now + 90 * 60 * 1000,
      }),
    ])

    const retry = transformAntigravitySessionUpdate({
      sessionId: 'sess-1',
      now,
      raw: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '\u26a0 Model produced invalid output.' },
        },
      },
    })
    expect(retry?.events).toEqual([
      expect.objectContaining({
        type: 'provider_notice',
        kind: 'retry',
        message: 'Model produced invalid output.',
      }),
    ])

    const apiKeyError = transformAntigravitySessionUpdate({
      sessionId: 'sess-1',
      now,
      raw: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: '\u26a0 agent executor error: generating and executing: Error 400, Message: API key not valid., Status: INVALID_ARGUMENT, Details: [map[reason:API_KEY_INVALID]]',
          },
        },
      },
    })
    expect(apiKeyError?.events).toEqual([
      expect.objectContaining({
        type: 'provider_notice',
        kind: 'error',
        message: 'Google rejected the API key: API key not valid.',
      }),
    ])

    // Multi-paragraph assistant prose starting with a warning sign must not be misclassified.
    const normalProse = transformAntigravitySessionUpdate({
      sessionId: 'sess-1',
      now,
      raw: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: '\u26a0 agent executor error: example quoted in docs\n\nHere is how to fix it.',
          },
        },
      },
    })
    expect(normalProse).toBeUndefined()
  })

  it('classifies Antigravity auth, quota, and transient session errors', () => {
    expect(
      classifyAntigravityError(Object.assign(new Error('Authentication required'), { code: -32000 }), {
        stage: 'open_session',
      }),
    ).toEqual({
      kind: 'auth_required',
      code: 'UNAUTHORIZED',
      retryable: false,
      nextAction: 'authenticate',
    })

    expect(
      classifyAntigravityError(new Error('RESOURCE_EXHAUSTED: You have exhausted your quota on this model'), {
        stage: 'prompt',
      }),
    ).toEqual({
      kind: 'rate_limited',
      retryable: false,
    })

    expect(
      classifyAntigravityError(new Error('INVALID_ARGUMENT (code 400): Corrupted thought signature'), {
        stage: 'prompt',
      }),
    ).toEqual({
      kind: 'transient',
      retryable: true,
    })
  })
})
