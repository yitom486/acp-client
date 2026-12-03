import { describe, expect, it } from 'vitest'
import { copilotDialect, normalizeCopilotToolCallUpdate } from './dialect'

describe('copilotDialect', () => {
  it('extracts shell_exit exitCode and strips trailing <shellId: ...> marker', () => {
    const update = {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      rawOutput: {
        content: 'hello world\n<shellId: sh-42 completed with exit code 0>\n',
        contents: [{ type: 'shell_exit', exitCode: 0 }],
      },
    }

    const normalized = copilotDialect.normalizeToolCallUpdate?.(update)
    expect(normalized).toEqual({
      ...update,
      rawOutput: {
        content: 'hello world\n<shellId: sh-42 completed with exit code 0>\n',
        contents: [{ type: 'shell_exit', exitCode: 0 }],
        stdout: 'hello world',
        exitCode: 0,
      },
    })
  })

  it('handles non-zero exit codes and preserves content when shell_exit is absent', () => {
    const withError = normalizeCopilotToolCallUpdate({
      rawOutput: {
        content: 'failed\n<shellId: abc completed with exit code 127>',
        contents: [{ type: 'shell_exit', exitCode: 127 }],
      },
    })
    expect(withError?.rawOutput).toMatchObject({ stdout: 'failed', exitCode: 127 })

    const withoutExit = normalizeCopilotToolCallUpdate({
      rawOutput: {
        content: 'plain output',
        contents: [],
      },
    })
    expect(withoutExit?.rawOutput).toEqual({
      content: 'plain output',
      contents: [],
      stdout: 'plain output',
    })
  })

  it('returns undefined when already normalized or missing rawOutput.content', () => {
    expect(normalizeCopilotToolCallUpdate({ rawOutput: { stdout: 'x' } })).toBeUndefined()
    expect(
      normalizeCopilotToolCallUpdate({
        rawOutput: {
          content: 'done',
          stdout: 'done',
          exitCode: 0,
          contents: [{ type: 'shell_exit', exitCode: 0 }],
        },
      }),
    ).toBeUndefined()
  })
})
