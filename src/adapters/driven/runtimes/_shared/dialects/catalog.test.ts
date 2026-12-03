import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createPluginFromRegistryAgent } from '../../../registry/registry-plugin-factory'
import {
  auggieDialect,
  BUILTIN_REGISTRY_DIALECTS,
  classifyDevinError,
  classifyDshError,
  classifyGooseError,
  classifyGrokError,
  classifyPiFamilyAuthError,
  clineDialect,
  codebuddyDialect,
  droidDialect,
  gooseDialect,
  grokDialect,
  hermesDialect,
  kimiDialect,
  kiroDialect,
  ompDialect,
  qwenCodeDialect,
  resolveRegistryDialectBundle,
} from './catalog'

describe('Registry ACP dialect catalog', () => {
  it('auto-attaches matching dialect, error classifier, and capabilities in createPluginFromRegistryAgent', () => {
    const qwenPlugin = createPluginFromRegistryAgent(
      {
        id: 'qwen-code',
        name: 'Qwen Code',
        version: '0.24.0',
        distribution: { npx: { package: '@qwen-code/qwen-code@latest', args: ['--acp'] } },
      },
      { platform: 'linux', arch: 'x64' },
    )
    expect(qwenPlugin?.dialect).toBe(qwenCodeDialect)
    expect(qwenPlugin?.capabilities).toEqual({ compaction: true })

    const clinePlugin = createPluginFromRegistryAgent(
      {
        id: 'cline',
        name: 'Cline',
        version: '3.0.75',
        distribution: { npx: { package: 'cline@latest', args: ['acp'] } },
      },
      { platform: 'linux', arch: 'x64' },
    )
    expect(clinePlugin?.dialect).toBe(clineDialect)
    expect(clinePlugin?.capabilities).toEqual({ imagePrompts: false })
    expect(resolveRegistryDialectBundle('KIMI-CLI')?.dialect).toBe(kimiDialect)
    expect(Object.keys(BUILTIN_REGISTRY_DIALECTS).length).toBeGreaterThanOrEqual(20)
  })

  it('normalizes Auggie, Cline, CodeBuddy, Droid, Goose, Kiro, and OMP tool calls', () => {
    // Auggie
    expect(
      auggieDialect.normalizeToolCallUpdate?.({
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: 'boom\n\nCommand exited with code 2' } }],
      }),
    ).toMatchObject({ rawOutput: { stdout: 'boom', exitCode: 2 }, content: [] })

    // Cline
    expect(
      clineDialect.normalizeToolCallUpdate?.({
        status: 'completed',
        rawInput: { commands: ['echo a', 'false'] },
        rawOutput: [
          { result: 'a', success: true },
          { result: '[Command exited with code 1]\nerr', success: false },
        ],
      }),
    ).toMatchObject({
      status: 'failed',
      rawInput: { command: 'echo a\nfalse' },
      rawOutput: { stdout: 'a\nerr', exitCode: 1 },
    })

    // CodeBuddy
    expect(
      codebuddyDialect.normalizeToolCallUpdate?.({
        status: 'completed',
        rawOutput: { type: 'text', text: 'Stdout: hi\nStderr: bad\nExit Code: 1\nSignal: none' },
        _meta: { 'codebuddy.ai/toolName': 'Bash', 'codebuddy.ai/rawResponse': { exitCode: 1 } },
      }),
    ).toMatchObject({
      status: 'failed',
      rawOutput: { stdout: 'hi', stderr: 'bad', exitCode: 1 },
    })

    // Droid shell + Task subagent
    expect(
      droidDialect.normalizeToolCallUpdate?.({
        status: 'failed',
        rawOutput: 'Error: Command failed (exit code: 127)\nnot found\n[Process exited with code 127]',
      }),
    ).toMatchObject({ rawOutput: { stdout: 'not found', exitCode: 127 } })
    expect(
      droidDialect.transformSessionUpdate?.({
        sessionId: 's1',
        isReplay: false,
        raw: {
          sessionId: 's1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'task-1',
            name: 'Task',
            status: 'completed',
            rawInput: { description: 'Audit deps' },
            rawOutput: { text: 'All clean' },
          },
        },
      })?.events?.[0],
    ).toMatchObject({
      type: 'subagent_update',
      agentId: 'task-1',
      state: 'completed',
      label: 'Audit deps',
      summary: 'All clean',
    })

    // Goose tool output & readable permission labels
    expect(
      gooseDialect.normalizeToolCallUpdate?.({
        rawOutput: { stdout: 'ok', stderr: '', exit_code: 0 },
        content: [{ type: 'content', content: { type: 'text', text: 'ok\n\nCommand exited with code 0' } }],
      }),
    ).toMatchObject({
      rawOutput: { stdout: 'ok', stderr: '', exit_code: 0, exitCode: 0 },
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
    })
    expect(
      gooseDialect.transformPermissionRequest?.({
        sessionId: 's1',
        params: {
          options: [{ optionId: 'allow_once', name: 'allow_once', kind: 'allow_once' }],
        },
      })?.params,
    ).toEqual({
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    })

    // Kiro file:// URI diff normalization
    const kiroDiffPath = join(tmpdir(), 'demo.ts')
    const kiroNorm = kiroDialect.normalizeToolCallUpdate?.({
      content: [{ type: 'diff', path: pathToFileURL(kiroDiffPath).href }],
    })
    expect((kiroNorm?.content as Array<{ path: string }>)[0]?.path).toBe(kiroDiffPath)

    // OMP echo stripping + exitCode inference
    expect(
      ompDialect.normalizeToolCallUpdate?.({
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: '$ ls' } }],
        rawOutput: {
          content: [{ type: 'text', text: 'file.ts\n\nWall time: 0.1 seconds' }],
          details: { wallTimeMs: 100 },
        },
      }),
    ).toMatchObject({
      content: [],
      rawOutput: { stdout: 'file.ts', exitCode: 0 },
    })
  })

  it('handles Kimi, Qwen Code, Hermes, Grok, Devin, and DSH permissions, events, and errors', () => {
    // Kimi approval action enrichment & shell failure
    expect(
      kimiDialect.transformPermissionRequest?.({
        sessionId: 's1',
        params: {
          toolCall: {
            toolCallId: 'tc-1',
            title: 'Shell',
            content: [{ type: 'content', content: { type: 'text', text: 'Requesting approval to rm -rf build' } }],
          },
        },
      })?.params,
    ).toMatchObject({ toolCall: { title: 'rm -rf build' } })
    expect(
      kimiDialect.normalizeToolCallUpdate?.({
        status: 'failed',
        rawOutput: 'oops\nCommand failed with exit code: 3.',
      }),
    ).toMatchObject({ rawOutput: { stdout: 'oops', exitCode: 3 } })

    // Qwen Code user_question protection & shell_result
    expect(
      qwenCodeDialect.transformPermissionRequest?.({
        sessionId: 's1',
        params: {
          toolCall: {
            _meta: { qwenInteractionKind: 'user_question', qwenQuestions: [{ question: 'Pick one', options: [] }] },
          },
        },
      }),
    ).toMatchObject({ kind: 'question', nonAutoApprovable: true, params: { questions: [{ id: '0' }] } })
    expect(
      qwenCodeDialect.normalizeToolCallUpdate?.({
        rawOutput: { type: 'shell_result', output: 'done', exitCode: 0, error: null },
      }),
    ).toMatchObject({ rawOutput: { stdout: 'done', exitCode: 0 } })

    // Hermes decision prompt, terminal result, and no-provider notice
    expect(
      hermesDialect.transformPermissionRequest?.({
        sessionId: 's1',
        params: { toolCall: { toolCallId: 'clarify-1' } },
      }),
    ).toEqual({ kind: 'question', nonAutoApprovable: true })
    expect(
      hermesDialect.normalizeToolCallUpdate?.({
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'terminal result\n- **output:** hi\n- **exit_code:** 0' } }],
      }),
    ).toMatchObject({ rawOutput: { stdout: 'hi', exitCode: 0 }, content: [] })
    expect(
      hermesDialect.transformSessionUpdate?.({
        sessionId: 's1',
        isReplay: false,
        raw: {
          sessionId: 's1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '⚠️ Hermes is not connected to any AI provider yet.' },
          },
        },
      })?.events?.[0],
    ).toMatchObject({ type: 'provider_notice', kind: 'error' })

    // Grok usage & retry_state & -32003 rate-limit
    expect(
      grokDialect.transformSessionUpdate?.({
        sessionId: 's1',
        isReplay: false,
        raw: {
          sessionId: 's1',
          update: {
            sessionUpdate: 'response_completed',
            usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 0 },
          },
        },
      })?.events?.[0],
    ).toMatchObject({ type: 'context_usage', usedTokens: 170, inputTokens: 100, outputTokens: 50 })
    expect(classifyGrokError({ code: -32003 }, { stage: 'prompt' })).toEqual({
      kind: 'rate_limited',
      retryable: true,
    })

    // Devin, DSH, Goose, Pi-family error classifiers
    expect(
      classifyDevinError(new Error('Your weekly usage quota has been exhausted'), { stage: 'prompt' }),
    ).toEqual({ kind: 'rate_limited', retryable: true })
    expect(
      classifyDshError(new Error('DEEPSEEK_API_KEY missing'), { stage: 'prompt' }),
    ).toEqual({ kind: 'auth_required', retryable: false, nextAction: 'authenticate' })
    expect(
      classifyGooseError({ data: 'Failed to resolve provider and model: Configuration value not found: api_key' }, { stage: 'prompt' }),
    ).toEqual({ kind: 'auth_required', retryable: false, nextAction: 'authenticate' })
    expect(
      classifyPiFamilyAuthError({ data: { details: 'No API key found for openai' } }, { stage: 'prompt' }),
    ).toEqual({ kind: 'auth_required', retryable: false, nextAction: 'authenticate' })
  })
})
