import { describe, expect, it } from 'vitest'
import {
  buildQuotaProbeEnv,
  compareSemver,
  computeQuotaWindowStatus,
  isThirdPartyBaseUrl,
  parseCliVersion,
  parseRetryAfterMs,
  quotaFetch,
  resolveQuotaProxyUrl,
} from './quota-http'

describe('quota-http shared helpers', () => {
  it('resolveQuotaProxyUrl prefers enabled proxySettings and honors NO_PROXY', () => {
    expect(
      resolveQuotaProxyUrl(
        { HTTPS_PROXY: 'http://env-proxy:8080' },
        { enabled: true, host: '127.0.0.1', port: 7897 },
        'https://opencode.ai/zen/go/v1/usage',
      ),
    ).toBe('http://127.0.0.1:7897')

    expect(
      resolveQuotaProxyUrl(
        { HTTPS_PROXY: 'http://env-proxy:8080', NO_PROXY: 'opencode.ai,localhost' },
        undefined,
        'https://opencode.ai/zen/go/v1/usage',
      ),
    ).toBeNull()

    expect(
      resolveQuotaProxyUrl(
        { HTTPS_PROXY: 'http://env-proxy:8080' },
        { enabled: true, host: '127.0.0.1', port: 7897 },
        'http://127.0.0.1:8080/health',
      ),
    ).toBeNull()
  })

  it('buildQuotaProbeEnv appends user dirs and proxy env overrides', () => {
    const env = buildQuotaProbeEnv({
      runtimeId: 'opencode',
      platform: 'linux',
      home: '/home/tester',
      env: { PATH: '/usr/bin' },
      proxySettings: { enabled: true, host: '127.0.0.1', port: 7897 },
    })
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7897')
    expect(env.PATH).toContain('/home/tester/.opencode/bin')
    expect(env.PATH).toContain('/home/tester/.local/bin')

    const winEnv = buildQuotaProbeEnv({
      runtimeId: 'opencode',
      platform: 'win32',
      home: 'C:\\Users\\tester',
      env: { PATH: 'C:\\Windows\\System32' },
    })
    expect(winEnv.PATH).toContain('C:\\Users\\tester\\AppData\\Local\\opencode')
  })

  it('quotaFetch blocks redirects to untrusted hosts', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.net/steal' },
      })
    await expect(
      quotaFetch('https://opencode.ai/zen/go/v1/usage', {
        fetchImpl: mockFetch,
        allowedHosts: ['opencode.ai'],
      }),
    ).rejects.toThrow(/untrusted host/)
  })

  it('parses Retry-After seconds and semver comparisons', () => {
    expect(parseRetryAfterMs('42', 1000)).toBe(42_000)
    expect(parseCliVersion('agy 1.5.21')).toEqual([1, 5, 21])
    expect(compareSemver([1, 5, 21], [1, 1, 11])).toBeGreaterThan(0)
    expect(compareSemver([1, 1, 10], [1, 1, 11])).toBeLessThan(0)
  })

  it('computeQuotaWindowStatus handles ok, warning, and exhausted windows', () => {
    expect(computeQuotaWindowStatus([{ label: '5h', percentLeft: 92 }])).toBe('ok')
    expect(computeQuotaWindowStatus([{ label: '5h', percentLeft: 18 }])).toBe('warning')
    expect(computeQuotaWindowStatus([{ label: '5h', percentLeft: 0 }])).toBe('exhausted')
  })

  it('isThirdPartyBaseUrl detects custom proxies vs official domains', () => {
    expect(isThirdPartyBaseUrl(undefined, ['api.anthropic.com'])).toBe(false)
    expect(isThirdPartyBaseUrl('https://api.anthropic.com', ['api.anthropic.com'])).toBe(false)
    expect(isThirdPartyBaseUrl('http://127.0.0.1:4000/v1', ['api.anthropic.com'])).toBe(true)
    expect(isThirdPartyBaseUrl('https://openrouter.ai/api', ['api.openai.com'])).toBe(true)
  })
})
