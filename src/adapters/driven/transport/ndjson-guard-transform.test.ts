import { describe, expect, it } from 'vitest'
import { NdjsonGuardTransform, type OversizedNdjsonLineInfo } from './ndjson-guard-transform'

async function collectLines(
  guard: NdjsonGuardTransform,
  chunks: Array<string | Buffer>,
): Promise<string[]> {
  const output: string[] = []
  guard.setEncoding('utf8')
  const done = new Promise<void>((resolve, reject) => {
    let buf = ''
    guard.on('data', (chunk: string) => {
      buf += chunk
      while (true) {
        const idx = buf.indexOf('\n')
        if (idx === -1) break
        output.push(buf.slice(0, idx))
        buf = buf.slice(idx + 1)
      }
    })
    guard.on('end', () => {
      if (buf) output.push(buf)
      resolve()
    })
    guard.on('error', reject)
  })
  for (const chunk of chunks) {
    guard.write(chunk)
  }
  guard.end()
  await done
  return output
}

describe('NdjsonGuardTransform', () => {
  it('forwards valid JSON-RPC lines across split chunks and diverts non-protocol noise', async () => {
    const otherLines: string[] = []
    const guard = new NdjsonGuardTransform({
      onOtherLine: (line) => otherLines.push(line),
    })

    const passed = await collectLines(guard, [
      '\u001b[33mWarning: CLI update available\u001b[0m\n',
      '{"jsonrpc":"2.0","id":1,',
      '"result":{"ok":true}}\r\n',
      'not json at all\n',
      '["array-is-not-jsonrpc"]\n',
      '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1"}}',
    ])

    expect(passed).toEqual([
      '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}',
      '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1"}}',
    ])
    expect(otherLines).toEqual([
      '\u001b[33mWarning: CLI update available\u001b[0m',
      'not json at all',
      '["array-is-not-jsonrpc"]',
    ])
  })

  it('drops oversized lines without corrupting subsequent frames and extracts requestId', async () => {
    const oversized: OversizedNdjsonLineInfo[] = []
    const guard = new NdjsonGuardTransform({
      maxLineBytes: 128,
      onOversizedLine: (info) => oversized.push(info),
    })

    const hugePayload = `{"jsonrpc":"2.0","id":"req-99","result":{"data":"${'A'.repeat(300)}"}}\n`
    const passed = await collectLines(guard, [
      '{"jsonrpc":"2.0","id":1,"result":{}}\n',
      hugePayload.slice(0, 60),
      hugePayload.slice(60),
      '{"jsonrpc":"2.0","id":2,"result":{"after":true}}\n',
    ])

    expect(passed).toEqual([
      '{"jsonrpc":"2.0","id":1,"result":{}}',
      '{"jsonrpc":"2.0","id":2,"result":{"after":true}}',
    ])
    expect(oversized).toHaveLength(1)
    expect(oversized[0]?.requestId).toBe('req-99')
    expect(oversized[0]?.byteLength).toBe(Buffer.byteLength(hugePayload, 'utf8') - 1)
  })
})
