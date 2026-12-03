import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { normalizeSessionUpdate } from '../../../domain/session/session-events'
import type { AgentTransportHandlers, RuntimeDialectCapability } from '../../../ports'
import { opencodeDialect } from '../runtimes/_shared/opencode-dialect'
import { grokDialect, qwenCodeDialect } from '../runtimes/_shared/dialects/catalog'
import { cursorDialect } from '../runtimes/cursor/dialect'
import { registerAcpClientHandlers } from './client-handlers'
import { connectSdkClient } from './sdk-client'

async function withDialectPeer(
  dialect: RuntimeDialectCapability,
  callbacks: Pick<AgentTransportHandlers, 'onPermission' | 'onSessionUpdate'>,
  run: (send: (frame: Record<string, unknown>) => void, replies: Map<number, Record<string, unknown>>) => Promise<void>,
): Promise<void> {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const replies = new Map<number, Record<string, unknown>>()
  let pending = ''
  stdin.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) {
      const frame = JSON.parse(line)
      replies.set(frame.id, frame)
    }
  })
  const peer = connectSdkClient({ stdin, stdout } as ChildProcessWithoutNullStreams, (app) => {
    registerAcpClientHandlers(app, {
      dialect,
      getWorkspaceRoot: () => null,
      getActiveSessionId: () => 'active-session',
      fs: {} as Parameters<typeof registerAcpClientHandlers>[1]['fs'],
      terminals: {} as Parameters<typeof registerAcpClientHandlers>[1]['terminals'],
      ...callbacks,
    })
  })
  try {
    await run((frame) => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`), replies)
  } finally {
    peer.streamHandle.dispose()
    stdin.destroy()
    stdout.destroy()
  }
}

describe('ACP dialect extensions over JSON-RPC', () => {
  it('routes sessionless Cursor questions through interactive approval and preserves multiple selections', async () => {
    const permissions: Array<Parameters<AgentTransportHandlers['onPermission']>[0]> = []
    await withDialectPeer(cursorDialect, {
      onPermission: async (request) => {
        permissions.push(request)
        return { outcome: 'selected', optionId: 'a', answers: { first: ['a', 'b'] } }
      },
      onSessionUpdate: () => {},
    }, async (send, replies) => {
      send({ id: 1, method: 'cursor/ask_question', params: {
        questions: [{
          id: 'first', prompt: 'Choose any', allowMultiple: true,
          options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
        }],
      } })
      send({ id: 2, method: 'unregistered/request', params: {} })
      await expect.poll(() => replies.get(1)?.result).toEqual({
        outcome: { outcome: 'answered', answers: [{ questionId: 'first', selectedOptionIds: ['a', 'b'] }] },
      })
      await expect.poll(() => replies.get(2)?.error).toMatchObject({ code: -32601 })
      expect(permissions).toMatchObject([{
        sessionId: 'active-session',
        normalized: { kind: 'question', nonAutoApprovable: true },
      }])
    })
  })

  it('encodes Grok write-ins and Qwen permission answers in their provider wire formats', async () => {
    const onSessionUpdate = () => {}
    await withDialectPeer(grokDialect, {
      onPermission: async () => ({ outcome: 'selected', optionId: 'o1', answers: { q1: ['My answer'] } }),
      onSessionUpdate,
    }, async (send, replies) => {
      send({ id: 1, method: '_x.ai/ask_user_question', params: {
        sessionId: 'root', toolCallId: 'question', questions: [{ question: 'Choice?', options: [{ label: 'A' }] }],
      } })
      await expect.poll(() => replies.get(1)?.result).toEqual({
        outcome: 'accepted', answers: { 'Choice?': 'Other' },
        annotations: { 'Choice?': { notes: 'My answer' } },
      })
    })
    await withDialectPeer(qwenCodeDialect, {
      onPermission: async () => ({ outcome: 'selected', optionId: 'proceed_once', answers: { '0': ['o1', 'typed'] } }),
      onSessionUpdate,
    }, async (send, replies) => {
      send({ id: 1, method: 'session/request_permission', params: {
        sessionId: 'root',
        toolCall: { toolCallId: 'question', _meta: {
          qwenInteractionKind: 'user_question',
          qwenQuestions: [{ question: 'Choice?', multiSelect: true, options: [{ label: 'A' }] }],
        } },
        options: [{ optionId: 'proceed_once', name: 'Submit', kind: 'allow_once' }],
      } })
      await expect.poll(() => replies.get(1)?.result).toEqual({
        outcome: { outcome: 'selected', optionId: 'proceed_once' }, answers: { '0': 'A, typed' },
      })
    })
  })

  it('keeps child output attached to the child on the root session subscription', async () => {
    const updates: unknown[] = []
    await withDialectPeer(opencodeDialect, {
      onPermission: async () => ({ outcome: 'cancelled' }),
      onSessionUpdate: (update) => updates.push(normalizeSessionUpdate(update)),
    }, async (send) => {
      const child = { rootSessionId: 'root', parentSessionId: 'parent', childSessionId: 'child' }
      const frame = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'child answer' } }
      send({ method: 'opencode/session/child_update', params: { ...child, type: 'status', status: 'running' } })
      send({ method: '_opencode/session/child_update', params: { ...child, type: 'update', update: frame } })
      await expect.poll(() => updates).toMatchObject([
        { sessionId: 'root', type: 'subagent_update', agentId: 'child', parentAgentId: 'parent', state: 'working' },
        { sessionId: 'root', type: 'subagent_update', agentId: 'child', childUpdate: frame },
      ])
    })
  })
})
