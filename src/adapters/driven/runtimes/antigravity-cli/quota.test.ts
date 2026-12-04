import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clearAntigravityQuotaCaches,
  parseAntigravityUsageJson,
  probeAntigravityCliQuota,
} from './quota'

const tempDirs: string[] = []

function makeFakeAgyBinary(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acp-agy-bin-'))
  tempDirs.push(dir)
  const file = join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
  writeFileSync(file, 'placeholder', 'utf8')
  return file
}

beforeEach(() => {
  clearAntigravityQuotaCaches()
})

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('antigravity-cli quota probe', () => {
  it('parses multi-group agy /usage JSON and drops epoch-0 reset timestamps', () => {
    const parsed = parseAntigravityUsageJson(
      {
        conversation_id: '',
        status: 'SUCCESS',
        num_turns: 0,
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  {
                    id: 'gemini-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 0.353,
                    reset_time: '2026-12-08T06:22:45Z',
                  },
                  {
                    id: 'gemini-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 0.99,
                    reset_time: '2026-12-04T09:57:44Z',
                  },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  {
                    id: '3p-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 0.5,
                    reset_time: '2026-12-08T18:51:50Z',
                  },
                  {
                    id: '3p-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 1,
                    reset_time: '1970-01-01T00:00:00Z',
                  },
                ],
              },
            ],
          },
        },
      },
      { runtimeId: 'antigravity-cli', updatedAt: 1700000000000 },
    )

    expect(parsed.unsafePromptExecution).toBe(false)
    expect(parsed.quota?.status).toBe('ok')
    expect(parsed.quota?.primaryWindow?.group).toBe('Gemini Models')
    expect(parsed.quota?.primaryWindow?.label).toBe('5h limit')
    expect(parsed.quota?.primaryWindow?.percentLeft).toBe(99)
    expect(parsed.quota?.secondaryWindow?.percentLeft).toBe(35)
    expect(parsed.quota?.extraWindows).toHaveLength(2)
    expect(parsed.quota?.extraWindows?.[0].group).toBe('Claude and GPT models')
    expect(parsed.quota?.extraWindows?.[0].label).toBe('5h limit')
    expect(parsed.quota?.extraWindows?.[0].resetsAt).toBeUndefined()
  })

  it('refuses auto-invoking older CLI < 1.1.11 and latches off if num_turns > 0', async () => {
    const fakeAgy = makeFakeAgyBinary()
    const oldCliQuota = await probeAntigravityCliQuota({
      env: { PATH: '', AGY_PATH: fakeAgy },
      execCli: async (_cmd, args) => {
        if (args[0] === '--version') {
          return { stdout: '1.1.10\n', stderr: '', exitCode: 0, timedOut: false, aborted: false }
        }
        throw new Error('Should not execute /usage on old CLI')
      },
    })
    expect(oldCliQuota?.status).toBe('unavailable')

    let usageCalls = 0
    const latchedFirst = await probeAntigravityCliQuota({
      env: { PATH: '', AGY_PATH: fakeAgy },
      execCli: async (_cmd, args) => {
        if (args[0] === '--version') {
          return { stdout: '1.5.21\n', stderr: '', exitCode: 0, timedOut: false, aborted: false }
        }
        usageCalls += 1
        return {
          stdout: JSON.stringify({ conversation_id: 'conv_accidental', num_turns: 1 }),
          stderr: '',
          exitCode: 0,
          timedOut: false,
          aborted: false,
        }
      },
    })
    expect(latchedFirst?.status).toBe('unavailable')
    expect(usageCalls).toBe(1)

    const latchedSecond = await probeAntigravityCliQuota({
      env: { PATH: '', AGY_PATH: fakeAgy },
      execCli: async () => {
        usageCalls += 1
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, aborted: false }
      },
    })
    expect(latchedSecond?.status).toBe('unavailable')
    expect(usageCalls).toBe(1)
  })

  it('sets AGY_CLI_DISABLE_AUTO_UPDATE=true and handles interactive sign-in errors', async () => {
    const fakeAgy = makeFakeAgyBinary()
    let seenAutoUpdateEnv: string | undefined
    const quota = await probeAntigravityCliQuota({
      env: { PATH: '', AGY_PATH: fakeAgy },
      execCli: async (_cmd, args, opts) => {
        seenAutoUpdateEnv = opts?.env?.AGY_CLI_DISABLE_AUTO_UPDATE
        if (args[0] === '--version') {
          return { stdout: '1.5.21\n', stderr: '', exitCode: 0, timedOut: false, aborted: false }
        }
        return {
          stdout: '',
          stderr: 'Not logged in. Please sign in with agy auth.',
          exitCode: 1,
          timedOut: false,
          aborted: false,
        }
      },
    })
    expect(seenAutoUpdateEnv).toBe('true')
    expect(quota?.status).toBe('unauthorized')
  })
})
