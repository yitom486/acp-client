import { Transform, type TransformCallback } from 'node:stream'

/** Default maximum allowed single NDJSON line length: 32 MiB. */
export const DEFAULT_MAX_NDJSON_LINE_BYTES = 32 * 1024 * 1024
const OVERSIZED_PREFIX_BYTES = 512
const NEWLINE_BYTE = 0x0a

export interface OversizedNdjsonLineInfo {
  byteLength: number
  prefix: string
  requestId?: string | number
}

export interface NdjsonGuardOptions {
  /** Maximum permitted bytes for a single newline-delimited JSON line (default 32 MiB). */
  maxLineBytes?: number
  /** Invoked when a non-JSON / non-protocol line is observed on stdout instead of crashing the stream. */
  onOtherLine?: (line: string) => void
  /** Invoked when a single line exceeds `maxLineBytes` and is dropped to protect memory. */
  onOversizedLine?: (info: OversizedNdjsonLineInfo) => void
  /** Custom predicate for valid protocol objects (defaults to JSON-RPC 2.0 object framing). */
  acceptObject?: (parsed: Record<string, unknown>) => boolean
}

function extractLeadingJsonRpcId(prefix: string): string | number | undefined {
  const match = /"id"\s*:\s*(?:"([^"\\]{1,128})"|(-?\d{1,16}))/.exec(prefix)
  if (!match) return undefined
  if (match[1] !== undefined) return match[1]
  const num = Number(match[2])
  return Number.isSafeInteger(num) ? num : undefined
}

function isDefaultJsonRpcObject(record: Record<string, unknown>): boolean {
  return (
    record.jsonrpc === '2.0' ||
    typeof record.method === 'string' ||
    'result' in record ||
    'error' in record
  )
}

function isAcceptedJsonObjectLine(
  trimmed: string,
  acceptObject: (record: Record<string, unknown>) => boolean,
): boolean {
  if (!trimmed.startsWith('{')) return false
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    return acceptObject(parsed as Record<string, unknown>)
  } catch {
    return false
  }
}

/**
 * Line-framing guard inserted between `child.stdout` and `@agentclientprotocol/sdk`'s
 * `ndJsonStream`:
 * - Diverts non-protocol noise lines (banners, ANSI logs, warnings) to `onOtherLine`
 *   instead of breaking JSON-RPC framing.
 * - Drops single lines exceeding `maxLineBytes` without buffering unbounded memory.
 * - Drains a final unterminated JSON-RPC frame on stream EOF (`_flush`).
 */
export class NdjsonGuardTransform extends Transform {
  private readonly maxLineBytes: number
  private readonly onOtherLine?: (line: string) => void
  private readonly onOversizedLine?: (info: OversizedNdjsonLineInfo) => void
  private readonly acceptObject: (record: Record<string, unknown>) => boolean

  private pendingChunks: Buffer[] = []
  private pendingBytes = 0
  private droppingOversized = false
  private droppedBytes = 0
  private oversizedPrefix = ''

  constructor(options: NdjsonGuardOptions = {}) {
    super()
    this.maxLineBytes =
      typeof options.maxLineBytes === 'number' &&
      Number.isFinite(options.maxLineBytes) &&
      options.maxLineBytes > 0
        ? Math.floor(options.maxLineBytes)
        : DEFAULT_MAX_NDJSON_LINE_BYTES
    this.onOtherLine = options.onOtherLine
    this.onOversizedLine = options.onOversizedLine
    this.acceptObject = options.acceptObject ?? isDefaultJsonRpcObject
  }

  private appendSegment(segment: Buffer): void {
    if (segment.length === 0) return
    if (this.droppingOversized) {
      this.droppedBytes += segment.length
      return
    }
    if (this.pendingBytes + segment.length > this.maxLineBytes) {
      const combinedPrefix = Buffer.concat(
        [...this.pendingChunks, segment],
        Math.min(this.pendingBytes + segment.length, OVERSIZED_PREFIX_BYTES),
      )
      this.oversizedPrefix = combinedPrefix.toString('utf8')
      this.droppedBytes = this.pendingBytes + segment.length
      this.pendingChunks = []
      this.pendingBytes = 0
      this.droppingOversized = true
      return
    }
    this.pendingChunks.push(segment)
    this.pendingBytes += segment.length
  }

  private emitCompletedLine(): void {
    if (this.droppingOversized) {
      const byteLength = this.droppedBytes
      const prefix = this.oversizedPrefix
      this.droppingOversized = false
      this.droppedBytes = 0
      this.oversizedPrefix = ''
      try {
        this.onOversizedLine?.({
          byteLength,
          prefix,
          requestId: extractLeadingJsonRpcId(prefix),
        })
      } catch {
        // Diagnostic callbacks must never break stream processing.
      }
      return
    }

    if (this.pendingBytes === 0) return
    const rawBuffer =
      this.pendingChunks.length === 1
        ? this.pendingChunks[0]!
        : Buffer.concat(this.pendingChunks, this.pendingBytes)
    this.pendingChunks = []
    this.pendingBytes = 0

    const line = rawBuffer.toString('utf8').replace(/\r$/, '')
    const trimmed = line.trim()
    if (!trimmed) return

    if (isAcceptedJsonObjectLine(trimmed, this.acceptObject)) {
      this.push(`${trimmed}\n`, 'utf8')
      return
    }

    try {
      this.onOtherLine?.(line)
    } catch {
      // Diagnostic callbacks must never break stream processing.
    }
  }

  override _transform(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)
    let offset = 0
    while (offset < buffer.length) {
      const nlIndex = buffer.indexOf(NEWLINE_BYTE, offset)
      if (nlIndex === -1) {
        this.appendSegment(buffer.subarray(offset))
        break
      }
      if (nlIndex > offset) {
        this.appendSegment(buffer.subarray(offset, nlIndex))
      }
      this.emitCompletedLine()
      offset = nlIndex + 1
    }
    callback()
  }

  override _flush(callback: TransformCallback): void {
    if (this.droppingOversized || this.pendingBytes > 0) {
      this.emitCompletedLine()
    }
    callback()
  }
}
