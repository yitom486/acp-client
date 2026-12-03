import { createHash, randomUUID } from 'node:crypto'
import type { AcpSessionHandle } from './adapters/driving/sdk/acp-client'
import type { AppError } from './domain/contracts'
import { readPromptStopReason, type AcpPromptStopReason } from './domain/session/session-events'

export type AcpMessageTarget = Pick<AcpSessionHandle, 'prompt' | 'subscribe'>

export interface AcpAgentMessage {
  from: string
  to: string
  text: string
  /** Retry with the same ID to recover the original receipt within this messenger. */
  requestId?: string
}

export interface AcpMessageReceipt {
  readonly requestId: string
  readonly from: string
  readonly to: string
  /** Admission to the host's in-memory queue. */
  readonly acceptedAt: number
}

export type AcpMessageOutcome =
  | { status: 'completed'; stopReason: AcpPromptStopReason | 'unknown'; text: string; truncated: boolean }
  | { status: 'failed'; error: AppError }
  | { status: 'unknown'; reason: 'not_found' | 'delivery_unconfirmed'; error?: AppError }
  | { status: 'timed_out' | 'wait_cancelled' }

interface PendingMessage {
  receipt: AcpMessageReceipt
  fingerprint: string
  outcome: Promise<AcpMessageOutcome>
  settled?: AcpMessageOutcome
  waiters: Set<(outcome: AcpMessageOutcome) => void>
}

const unconfirmedErrors = new Set<AppError['code']>([
  'ACP_TIMEOUT', 'ACP_PROTOCOL_ERROR', 'ACP_NOT_CONNECTED', 'NETWORK_ERROR', 'UNKNOWN', 'CANCELLED',
])

/** Host-side mailbox for already-open sessions. Each target has its own serial queue. */
export class AcpAgentMessenger {
  private readonly targets = new Map<string, AcpMessageTarget>()
  private readonly receipts = new Map<string, PendingMessage>()
  private readonly tails = new WeakMap<AcpMessageTarget, Promise<AcpMessageOutcome>>()
  private readonly maxReceipts: number
  private readonly maxReplyChars: number

  constructor(options?: { maxReceipts?: number; maxReplyChars?: number }) {
    this.maxReceipts = options?.maxReceipts ?? 1024
    this.maxReplyChars = options?.maxReplyChars ?? 64_000
    if (!Number.isSafeInteger(this.maxReceipts) || this.maxReceipts < 1 ||
        !Number.isSafeInteger(this.maxReplyChars) || this.maxReplyChars < 1) {
      throw new RangeError('Message limits must be positive integers')
    }
  }

  register(address: string, target: AcpMessageTarget): () => void {
    const id = address.trim()
    if (!id) throw new TypeError('Agent address is required')
    if (this.targets.has(id)) throw new Error(`Agent address already registered: ${id}`)
    this.targets.set(id, target)
    let registered = true
    return () => {
      if (!registered) return
      registered = false
      this.targets.delete(id)
    }
  }

  send(message: AcpAgentMessage): AcpMessageReceipt {
    const { text } = message
    const from = message.from.trim()
    const to = message.to.trim()
    const requestId = message.requestId?.trim() ?? randomUUID()
    if (!requestId || !from || !to || !text.trim()) {
      throw new TypeError('Request ID, sender, recipient and message text are required')
    }
    const fingerprint = createHash('sha256').update(JSON.stringify([from, to, text])).digest('hex')
    const previous = this.receipts.get(requestId)
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        throw new Error(`Request ID already belongs to a different message: ${requestId}`)
      }
      return previous.receipt
    }
    const target = this.targets.get(to)
    if (!target) throw new Error(`Agent address not registered: ${to}`)
    if (this.receipts.size >= this.maxReceipts) throw new Error('Message receipt capacity reached')

    const receipt = Object.freeze({ requestId, from, to, acceptedAt: Date.now() })
    const ready = this.tails.get(target) ?? Promise.resolve()
    const outcome = ready.then(() => this.deliver(target, receipt, text))
    const entry: PendingMessage = { receipt, fingerprint, outcome, waiters: new Set() }
    this.receipts.set(requestId, entry)
    this.tails.set(target, outcome)
    void outcome.then((result) => {
      entry.settled = result
      if (this.tails.get(target) === outcome) this.tails.delete(target)
      for (const finish of entry.waiters) finish(result)
    })
    return receipt
  }

  /** Drop a finished receipt when the host no longer needs to deduplicate that ID. */
  forget(requestId: string): boolean {
    return this.receipts.get(requestId)?.settled !== undefined && this.receipts.delete(requestId)
  }

  wait(requestId: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<AcpMessageOutcome> {
    const entry = this.receipts.get(requestId)
    if (!entry) return Promise.resolve({ status: 'unknown', reason: 'not_found' })
    const { timeoutMs, signal } = options ?? {}
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)) {
      throw new RangeError('Wait timeout must be a valid timer duration')
    }
    if (signal?.aborted) return Promise.resolve({ status: 'wait_cancelled' })
    if (entry.settled) return Promise.resolve(entry.settled)
    if (timeoutMs === undefined && !signal) return entry.outcome

    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (outcome: AcpMessageOutcome) => {
        entry.waiters.delete(finish)
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(outcome)
      }
      const onAbort = () => finish({ status: 'wait_cancelled' })
      entry.waiters.add(finish)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs !== undefined) timer = setTimeout(() => finish({ status: 'timed_out' }), timeoutMs)
    })
  }

  private async deliver(target: AcpMessageTarget, receipt: AcpMessageReceipt, body: string): Promise<AcpMessageOutcome> {
    let text = ''
    let truncated = false
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = target.subscribe((event) => {
        if (event.type !== 'message_delta' || event.role !== 'agent' || event.isReplay || !event.text) return
        const remaining = this.maxReplyChars - text.length
        if (event.text.length > remaining) truncated = true
        text += event.text.slice(0, remaining)
      })
      const message = `Agent message ${JSON.stringify(receipt.requestId)}\nFrom ${JSON.stringify(receipt.from)}\n\n${body}`
      const result = await target.prompt(message)
      if (!result.ok) {
        return unconfirmedErrors.has(result.error.code)
          ? { status: 'unknown', reason: 'delivery_unconfirmed', error: result.error }
          : { status: 'failed', error: result.error }
      }
      return { status: 'completed', stopReason: readPromptStopReason(result.value), text, truncated }
    } catch {
      return { status: 'unknown', reason: 'delivery_unconfirmed' }
    } finally {
      try { unsubscribe?.() } catch { /* Host cleanup must not change the recorded outcome. */ }
    }
  }
}
