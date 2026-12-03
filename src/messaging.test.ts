import { describe, expect, it, vi } from 'vitest'
import type { AcpSessionEventListener } from './domain/session/session-events'
import { AcpAgentMessenger, type AcpMessageTarget } from './messaging'

function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

function target() {
  const listeners = new Set<AcpSessionEventListener>()
  const turns: Array<ReturnType<typeof pending<Awaited<ReturnType<AcpMessageTarget['prompt']>>>>> = []
  const peer: AcpMessageTarget = {
    prompt: vi.fn(() => {
      const turn = pending<Awaited<ReturnType<AcpMessageTarget['prompt']>>>()
      turns.push(turn)
      return turn.promise
    }),
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  function emit(text: string, isReplay?: boolean) {
    for (const listener of listeners) {
      listener({ sessionId: 'fixture', type: 'message_delta', role: 'agent', content: {}, raw: {}, text, isReplay })
    }
  }
  return { peer, turns, listeners, emit }
}

describe('host-side agent messages', () => {
  it('serializes messages per session, deduplicates retries and ties each reply to its own receipt', async () => {
    const mailbox = new AcpAgentMessenger({ maxReplyChars: 5 })
    const claude = target()
    const codex = target()
    mailbox.register('claude', claude.peer)
    mailbox.register('reviewer', claude.peer)
    mailbox.register('codex', codex.peer)

    const message = { requestId: 'first', from: 'codex', to: 'claude', text: 'Review one file' }
    const first = mailbox.send(message)
    expect(mailbox.send(message)).toBe(first)
    expect(() => mailbox.send({ ...message, text: 'Review a different file' })).toThrow('different message')
    const next = mailbox.send({ from: 'codex', to: 'reviewer', text: 'Review the next file' })
    const other = mailbox.send({ from: 'claude', to: 'codex', text: 'Summarize findings' })
    await Promise.resolve()
    expect(claude.peer.prompt).toHaveBeenCalledTimes(1)
    expect(claude.peer.prompt).toHaveBeenCalledWith(expect.stringContaining('From "codex"'))
    expect(codex.peer.prompt).toHaveBeenCalledTimes(1)

    claude.emit('old transcript', true)
    claude.emit('fresh reply')
    claude.turns[0].resolve({ ok: true, value: { stopReason: 'end_turn' } })
    expect(await mailbox.wait(first.requestId)).toEqual({
      status: 'completed', stopReason: 'end_turn', text: 'fresh', truncated: true,
    })

    claude.emit('short')
    claude.turns[1].resolve({ ok: true, value: { stopReason: 'max_tokens' } })
    codex.turns[0].resolve({ ok: false, error: { code: 'FORBIDDEN', message: 'Denied' } })
    expect(await mailbox.wait(next.requestId)).toMatchObject({ status: 'completed', stopReason: 'max_tokens', text: 'short' })
    expect(await mailbox.wait(other.requestId)).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } })
    expect(claude.listeners.size + codex.listeners.size).toBe(0)
  })

  it('leaves an admitted message alive when a caller stops waiting and records uncertain delivery', async () => {
    const mailbox = new AcpAgentMessenger({ maxReceipts: 1 })
    const claude = target()
    mailbox.register('claude', claude.peer)
    const receipt = mailbox.send({ from: 'codex', to: 'claude', text: 'Review' })
    expect(await mailbox.wait(receipt.requestId, { timeoutMs: 0 })).toEqual({ status: 'timed_out' })
    const abort = new AbortController()
    const cancelled = mailbox.wait(receipt.requestId, { signal: abort.signal })
    abort.abort()
    expect(await cancelled).toEqual({ status: 'wait_cancelled' })
    expect(mailbox.forget(receipt.requestId)).toBe(false)
    expect(() => mailbox.send({ from: 'codex', to: 'claude', text: 'Next' })).toThrow('capacity')

    claude.turns[0].resolve({ ok: false, error: { code: 'ACP_TIMEOUT', message: 'Prompt lost' } })
    expect(await mailbox.wait(receipt.requestId)).toMatchObject({ status: 'unknown', reason: 'delivery_unconfirmed' })
    expect(claude.peer.prompt).toHaveBeenCalledTimes(1)
    expect(mailbox.forget(receipt.requestId)).toBe(true)
    expect(await mailbox.wait(receipt.requestId)).toEqual({ status: 'unknown', reason: 'not_found' })
  })
})
