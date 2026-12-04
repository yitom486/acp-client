import { describe, expect, it } from 'vitest'
import { AcpClient } from '../../driving/sdk/acp-client'
import { probeRuntimeQuota } from '../registry/runtime-quota'
import { probeCodexQuota } from './codex/quota'
import {
  agyRuntimePlugin,
  antigravityCliRuntimePlugin,
  claudeRuntimePlugin,
  codexRuntimePlugin,
  cursorRuntimePlugin,
  opencodeRuntimePlugin,
} from './index'

describe('runtimes quota probes', () => {
  it('probeCodexQuota preserves full ISO resetsAt timestamps for 5h and weekly windows', async () => {
    const primaryResetSec = Math.floor(Date.parse('2026-12-03T18:30:00.000Z') / 1000)
    const weeklyResetSec = Math.floor(Date.parse('2026-12-07T03:15:00.000Z') / 1000)
    const quota = await probeCodexQuota({
      runtimeId: 'codex-native',
      requestAgent: async <T>(method: string): Promise<T> => {
        if (method === 'account/read') {
          return { account: { email: 'dev@example.com', planType: 'pro', type: 'chatgpt' } } as T
        }
        if (method === 'account/rateLimits/read') {
          return {
            rateLimits: {
              primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: primaryResetSec },
              secondary: { usedPercent: 62, windowDurationMins: 10080, resetsAt: weeklyResetSec },
            },
          } as T
        }
        return {} as T
      },
    })
    expect(quota).toMatchObject({
      runtimeId: 'codex-native',
      status: 'ok',
      account: { email: 'dev@example.com', plan: 'ChatGPT pro' },
      primaryWindow: {
        percentLeft: 82,
        resetsAt: '2026-12-03T18:30:00.000Z',
      },
      secondaryWindow: {
        percentLeft: 38,
        resetsAt: '2026-12-07T03:15:00.000Z',
      },
    })
  })
  it('codexRuntimePlugin provides probeQuota and returns structured quota', async () => {
    expect(typeof codexRuntimePlugin.quota?.probeQuota).toBe('function')
    const quota = await codexRuntimePlugin.quota!.probeQuota()
    expect(quota).not.toBeNull()
    expect(quota?.runtimeId).toBe('codex-acp')
    expect(quota?.provider).toContain('Codex')
    if (quota?.status === 'ok') {
      expect(quota.account).toBeDefined()
      if (quota.account?.email) {
        expect(typeof quota.account.email).toBe('string')
      }
    }
  }, 15000)

  it('claudeRuntimePlugin provides probeQuota and gracefully handles unauthorized/banned', async () => {
    expect(typeof claudeRuntimePlugin.quota?.probeQuota).toBe('function')
    const quota = await claudeRuntimePlugin.quota!.probeQuota()
    expect(quota).not.toBeNull()
    expect(quota?.runtimeId).toBe('claude')
    expect(quota?.provider).toContain('Claude')
    expect(['ok', 'warning', 'exhausted', 'unauthorized', 'unavailable', 'banned']).toContain(quota?.status)
  }, 15000)

  it('opencodeRuntimePlugin provides official CLI/Go probeQuota', async () => {
    expect(typeof opencodeRuntimePlugin.quota?.probeQuota).toBe('function')
    const quota = await opencodeRuntimePlugin.quota!.probeQuota()
    expect(quota).not.toBeNull()
    expect(quota?.runtimeId).toBe('opencode')
    expect(['ok', 'warning', 'exhausted', 'unauthorized', 'unavailable']).toContain(quota?.status)
  }, 15000)

  it('cursorRuntimePlugin keeps probeQuota interface and returns null until official quota exists', async () => {
    expect(typeof cursorRuntimePlugin.quota?.probeQuota).toBe('function')
    expect(await cursorRuntimePlugin.quota!.probeQuota()).toBeNull()
  })

  it('agyRuntimePlugin keeps probeQuota interface and returns null until official ACP quota exists', async () => {
    expect(typeof agyRuntimePlugin.quota?.probeQuota).toBe('function')
    expect(await agyRuntimePlugin.quota!.probeQuota()).toBeNull()
  })

  it('antigravityCliRuntimePlugin returns null when agy CLI is unavailable', async () => {
    expect(typeof antigravityCliRuntimePlugin.quota?.probeQuota).toBe('function')
    expect(
      await antigravityCliRuntimePlugin.quota!.probeQuota({
        env: { PATH: '', AGY_PATH: '/nonexistent-acp-test/agy' },
        home: '/nonexistent-acp-test-home',
      }),
    ).toBeNull()
  })

  it('probeRuntimeQuota provides a unified public quota interface', async () => {
    expect(typeof probeRuntimeQuota).toBe('function')
    expect(await probeRuntimeQuota('cursor-cli')).toBeNull()
    expect(await probeRuntimeQuota('unknown-custom-runtime')).toBeNull()
  })

  it('AcpClient integrates quota methods', async () => {
    const client = new AcpClient({ workspaceRoot: process.cwd() })
    expect(typeof client.getQuota).toBe('function')
    expect(typeof client.getCachedQuota).toBe('function')
    const quota = await client.getQuota()
    expect(quota).not.toBeNull()
    expect(quota?.runtimeId).toBe('codex-acp')
    expect(client.getCachedQuota()).toBe(quota)
  }, 15000)
})
