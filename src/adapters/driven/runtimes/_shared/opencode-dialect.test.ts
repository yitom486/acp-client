import { describe, expect, it } from 'vitest'
import {
  classifyOpencodeError,
  normalizeOpencodeToolCallUpdate,
  opencodeDialect,
  transformOpencodeSessionUpdate,
} from './opencode-dialect'

describe('opencodeDialect', () => {
  it('normalizes rawOutput.output and metadata.exit without overwriting shared fields', () => {
    const normalized = normalizeOpencodeToolCallUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      rawOutput: {
        output: 'ok\n',
        metadata: { exit: 0 },
      },
    })
    expect(normalized?.rawOutput).toEqual({
      output: 'ok\n',
      metadata: { exit: 0 },
      stdout: 'ok\n',
      exitCode: 0,
    })

    const alreadyShared = normalizeOpencodeToolCallUpdate({
      rawOutput: {
        stdout: 'existing',
        exitCode: 1,
        output: 'ignored',
        metadata: { exit: 0 },
      },
    })
    expect(alreadyShared).toBeUndefined()
  })

  it('maps opencode/retry and opencode/compaction _meta into provider_notice events', () => {
    const retryRaw = {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        _meta: {
          'opencode/retry': { attempt: 2, error: { message: 'Upstream 429' } },
        },
      },
    }
    const retry = opencodeDialect.transformSessionUpdate?.({
      sessionId: 'sess-1',
      raw: retryRaw,
      isReplay: false,
    })
    expect(retry?.events).toEqual([
      {
        sessionId: 'sess-1',
        raw: retryRaw,
        type: 'provider_notice',
        kind: 'retry',
        message: 'Upstream 429 (attempt 2)',
      },
    ])

    const failedCompaction = transformOpencodeSessionUpdate({
      sessionId: 'sess-1',
      raw: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'status',
          _meta: {
            'opencode/compaction': { status: 'failed', error: { message: 'Out of context' } },
          },
        },
      },
      isReplay: true,
    })
    expect(failedCompaction?.events?.[0]).toMatchObject({
      type: 'provider_notice',
      kind: 'error',
      message: 'Out of context',
      isReplay: true,
    })

    const startedCompaction = transformOpencodeSessionUpdate({
      sessionId: 'sess-1',
      raw: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'status',
          _meta: { 'opencode/compaction': { status: 'started' } },
        },
      },
      isReplay: false,
    })
    expect(startedCompaction?.events?.[0]).toMatchObject({
      type: 'provider_notice',
      kind: 'info',
      message: 'Context compaction started.',
    })
  })

  it('classifies transient rate-limit vs non-reset billing quota failures', () => {
    const rateLimited = Object.assign(new Error('Too many requests'), {
      data: { errorName: 'provider.rate-limit', status: 429 },
    })
    expect(classifyOpencodeError(rateLimited, { stage: 'prompt' })).toEqual({
      kind: 'rate_limited',
      retryable: true,
    })

    const billing402 = Object.assign(new Error('Payment required'), {
      data: { errorName: 'provider.quota', status: 402 },
    })
    expect(classifyOpencodeError(billing402, { stage: 'prompt' })).toBeUndefined()

    const insufficientFunds = Object.assign(new Error('Insufficient balance on account'), {
      data: { errorName: 'provider.quota', status: 400 },
    })
    expect(classifyOpencodeError(insufficientFunds, { stage: 'prompt' })).toBeUndefined()

    const transportErr = Object.assign(new Error('socket reset'), {
      data: { errorName: 'provider.transport' },
    })
    expect(classifyOpencodeError(transportErr, { stage: 'prompt' })).toEqual({
      kind: 'transient',
      retryable: true,
    })
  })
})
