import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseClaudeOAuthUsageResponse, probeClaudeQuota } from './quota'

const tempDirs: string[] = []

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acp-claude-quota-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('claude quota probe', () => {
  it('parses Anthropic OAuth usage windows accurately', () => {
    const quota = parseClaudeOAuthUsageResponse(
      {
        five_hour: { utilization: 12, resets_at: '2026-12-04T09:00:00Z' },
        seven_day: { utilization: 48, resets_at: '2026-12-09T00:00:00Z' },
        seven_day_sonnet: { utilization: 20 },
        extra_usage: { is_enabled: true, utilization: 5 },
      },
      {
        runtimeId: 'claude-sdk',
        updatedAt: 1700000000000,
        account: { email: 'claude@example.com', plan: 'max', type: 'oauth' },
      },
    )

    expect(quota?.runtimeId).toBe('claude-sdk')
    expect(quota?.status).toBe('ok')
    expect(quota?.primaryWindow?.percentLeft).toBe(88)
    expect(quota?.secondaryWindow?.percentLeft).toBe(52)
    expect(quota?.extraWindows?.map((w) => w.label)).toEqual(['Sonnet Weekly', 'Extra Usage'])
  })

  it('skips official usage API when ANTHROPIC_BASE_URL points to a third-party proxy', async () => {
    const home = makeHome()
    let fetched = false
    const quota = await probeClaudeQuota({
      runtimeId: 'claude-native',
      home,
      env: {
        HOME: home,
        ANTHROPIC_BASE_URL: 'https://proxy.example.com/anthropic',
        CLAUDE_CODE_OAUTH_TOKEN: 'proxy-token',
      },
      fetchImpl: async () => {
        fetched = true
        return new Response(null, { status: 200 })
      },
    })

    expect(fetched).toBe(false)
    expect(quota?.runtimeId).toBe('claude-native')
    expect(quota?.status).toBe('unavailable')
  })

  it('queries Anthropic OAuth usage endpoint and surfaces unauthorized on 401', async () => {
    const home = makeHome()
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(
      join(home, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-test', subscriptionType: 'pro' } }),
      'utf8',
    )

    const okQuota = await probeClaudeQuota({
      runtimeId: 'claude-sdk',
      home,
      env: { HOME: home },
      fetchImpl: async (_url, init) => {
        const headers = new Headers(init?.headers)
        expect(headers.get('authorization')).toBe('Bearer sk-ant-oat01-test')
        expect(headers.get('anthropic-beta')).toBe('oauth-2025-04-20')
        return new Response(
          JSON.stringify({
            five_hour: { utilization: 95, resets_at: '2026-12-04T09:00:00Z' },
            seven_day: { utilization: 30, resets_at: '2026-12-09T00:00:00Z' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    expect(okQuota?.status).toBe('warning')
    expect(okQuota?.primaryWindow?.percentLeft).toBe(5)

    const unauth = await probeClaudeQuota({
      runtimeId: 'claude',
      home,
      env: { HOME: home },
      fetchImpl: async () => new Response(null, { status: 401 }),
    })
    expect(unauth?.status).toBe('unauthorized')
  })

  it('returns unavailable silently when no Claude credentials exist', async () => {
    const home = makeHome()
    const quota = await probeClaudeQuota({
      runtimeId: 'claude-sdk',
      home,
      env: { HOME: home, PATH: '' },
      fetchImpl: async () => new Response(null, { status: 500 }),
    })
    expect(quota?.status).toBe('unavailable')
  })
})
