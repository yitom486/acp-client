import type { AcpAgentQuota, AcpQuotaLimitWindow, AcpQuotaStatus } from '../../../../domain/contracts'
import type { RuntimeQuotaProbeOptions } from '../../../../ports'
import { probeOpencodeAuth, resolveOpencodeGoCredentials, type OpencodeGoCredential } from './opencode-auth'
import {
  buildQuotaProbeEnv,
  computeQuotaWindowStatus,
  execCliText,
  parseRetryAfterMs,
  quotaFetch,
  resolveQuotaCliExecutable,
} from './quota-http'

const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'
const OPENCODE_ALLOWED_HOSTS = ['opencode.ai', 'console.opencode.ai'] as const

interface OpenCodeStatsJson {
  totalCost?: number
  cost?: number
  totalTokens?: {
    input?: number
    output?: number
    reasoning?: number
    cache?: { read?: number; write?: number }
  }
  tokens?: {
    input?: number
    output?: number
    reasoning?: number
    cache?: { read?: number; write?: number }
  }
}

interface RawGoUsageWindow {
  status?: unknown
  percent?: unknown
  resetsAt?: unknown
}

interface RawGoUsageResponse {
  usage?: {
    rolling?: RawGoUsageWindow | null
    weekly?: RawGoUsageWindow | null
    monthly?: RawGoUsageWindow | null
  } | null
}

function clampPercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.max(0, Math.min(100, Math.round(value)))
}

function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const ms = Date.parse(value)
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  return new Date(ms).toISOString()
}

function parseGoWindow(
  raw: RawGoUsageWindow | null | undefined,
  label: string,
  windowDurationMins: number,
): AcpQuotaLimitWindow | null {
  if (!raw || typeof raw !== 'object') return null
  const usedPercent = clampPercent(raw.percent)
  if (usedPercent === null) return null
  const resetsAt = normalizeIsoTimestamp(raw.resetsAt)
  return {
    label,
    percentLeft: Math.max(0, 100 - usedPercent),
    usedPercent,
    windowDurationMins,
    ...(resetsAt ? { resetsAt } : {}),
  }
}

function buildAccountInfo(
  email?: string,
  orgName?: string,
  plan?: string,
  source?: OpencodeGoCredential['source'],
): AcpAgentQuota['account'] | undefined {
  if (!email && !orgName && !plan) return undefined
  return {
    ...(email ? { email } : {}),
    ...(orgName ? { name: orgName } : {}),
    ...(plan ? { plan } : {}),
    ...(source ? { type: source === 'sqlite-oauth' ? 'oauth' : 'apiKey' } : {}),
  }
}

export function parseOpencodeGoUsageResponse(
  payload: unknown,
  options: {
    runtimeId: string
    updatedAt: number
    credential: Pick<OpencodeGoCredential, 'accountEmail' | 'organization' | 'source'>
  },
): AcpAgentQuota | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const usage = (payload as RawGoUsageResponse).usage
  if (!usage || typeof usage !== 'object') return null

  const rolling = parseGoWindow(usage.rolling, '5h limit', 300)
  const weekly = parseGoWindow(usage.weekly, 'Weekly limit', 10_080)
  const monthly = parseGoWindow(usage.monthly, 'Monthly limit', 43_200)
  const all = [rolling, weekly, monthly].filter((w): w is AcpQuotaLimitWindow => w !== null)

  if (all.length === 0) return null

  const rawStatuses = [usage.rolling?.status, usage.weekly?.status, usage.monthly?.status]
    .filter((s): s is string => typeof s === 'string')
    .map((s) => s.toLowerCase())

  let status: AcpQuotaStatus = computeQuotaWindowStatus(all)
  if (rawStatuses.some((s) => s === 'exhausted' || s === 'limit_reached' || s === 'blocked')) {
    status = 'exhausted'
  } else if (rawStatuses.some((s) => s === 'warning') && status === 'ok') {
    status = 'warning'
  }

  const primaryWindow = rolling ?? all[0]
  const secondaryWindow = weekly ?? (rolling ? monthly : all[1])
  const extraWindows = all.filter((w) => w !== primaryWindow && w !== secondaryWindow)

  return {
    runtimeId: options.runtimeId,
    provider: 'OpenCode Go',
    account: buildAccountInfo(
      options.credential.accountEmail,
      options.credential.organization,
      'OpenCode Go',
      options.credential.source,
    ),
    primaryWindow,
    ...(secondaryWindow ? { secondaryWindow } : {}),
    ...(extraWindows.length > 0 ? { extraWindows } : {}),
    status,
    updatedAt: options.updatedAt,
  }
}

async function probeOpencodeCliStats(
  runtimeId: string,
  options: RuntimeQuotaProbeOptions | undefined,
  updatedAt: number,
  account: { email?: string; organization?: string },
): Promise<AcpAgentQuota | null> {
  const probeEnv = buildQuotaProbeEnv({
    runtimeId: 'opencode',
    env: options?.env,
    home: options?.home,
    platform: options?.platform,
    proxySettings: options?.proxySettings,
  })
  const executable = resolveQuotaCliExecutable('opencode', {
    runtimeId: 'opencode',
    env: probeEnv,
    home: options?.home,
    platform: options?.platform,
  })
  if (!executable) return null

  const res = await execCliText(executable, ['stats', '--standalone', '--cost', '--json'], {
    env: probeEnv,
    timeoutMs: 8000,
    signal: options?.signal,
  })
  if (res.timedOut || res.aborted || res.error || res.exitCode !== 0 || !res.stdout.trim()) {
    return null
  }
  let parsed: OpenCodeStatsJson
  try {
    parsed = JSON.parse(res.stdout) as OpenCodeStatsJson
  } catch {
    return null
  }
  const rawCost = typeof parsed.totalCost === 'number' ? parsed.totalCost : parsed.cost
  const totalCost = typeof rawCost === 'number' && Number.isFinite(rawCost) ? rawCost : 0
  const t = parsed.totalTokens ?? parsed.tokens
  const totalTokens =
    (t?.input ?? 0) +
    (t?.output ?? 0) +
    (t?.reasoning ?? 0) +
    (t?.cache?.read ?? 0) +
    (t?.cache?.write ?? 0)

  if (totalCost <= 0 && totalTokens <= 0) {
    return null
  }

  const parts: string[] = []
  if (totalTokens > 0) parts.push(`累计已用量: ${(totalTokens / 1000).toFixed(1)}K Tokens`)
  if (totalCost > 0) parts.push(`估算费用: $${totalCost.toFixed(2)}`)

  return {
    runtimeId,
    provider: 'OpenCode',
    account: buildAccountInfo(account.email, account.organization, 'OpenCode'),
    status: 'ok',
    message: parts.join(' · '),
    updatedAt,
  }
}

export interface OpencodeQuotaProbeInternalOptions extends RuntimeQuotaProbeOptions {
  fetchImpl?: typeof fetch
}

/**
 * Probes OpenCode Go 5h/weekly/monthly quota via `https://opencode.ai/zen/go/v1/usage`
 * using OpenCode 2.x SQLite OAuth / API-key or 1.x `auth.json` credentials, with
 * read-only CLI stats fallback for non-Go local setups.
 */
export async function probeOpencodeQuota(
  runtimeIdOrOptions: string | OpencodeQuotaProbeInternalOptions = 'opencode',
  maybeOptions?: OpencodeQuotaProbeInternalOptions,
): Promise<AcpAgentQuota | null> {
  const runtimeId =
    typeof runtimeIdOrOptions === 'string'
      ? runtimeIdOrOptions
      : (runtimeIdOrOptions.runtimeId ?? 'opencode')
  const options: OpencodeQuotaProbeInternalOptions | undefined =
    typeof runtimeIdOrOptions === 'string' ? maybeOptions : runtimeIdOrOptions

  const updatedAt = Date.now()
  const authOpts = {
    env: options?.env,
    home: options?.home,
    platform: options?.platform,
  }
  const auth = probeOpencodeAuth(authOpts)
  const goCredentials = resolveOpencodeGoCredentials(authOpts)

  let firstUnauthorized: { status: number; credential: OpencodeGoCredential } | null = null
  for (const goCredential of goCredentials) {
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${goCredential.token}`,
        Accept: 'application/json',
        ...(goCredential.workspaceId ? { 'x-opencode-workspace': goCredential.workspaceId } : {}),
      }
      const res = await quotaFetch(OPENCODE_GO_USAGE_URL, {
        method: 'GET',
        headers,
        timeoutMs: 8000,
        signal: options?.signal,
        env: options?.env,
        proxySettings: options?.proxySettings,
        fetchImpl: options?.fetchImpl,
        allowedHosts: OPENCODE_ALLOWED_HOSTS,
      })

      if (res.ok) {
        let data: unknown = null
        try {
          data = await res.json()
        } catch {
          data = null
        }
        const parsed = parseOpencodeGoUsageResponse(data, {
          runtimeId,
          updatedAt,
          credential: goCredential,
        })
        if (parsed) return parsed
      } else if (res.status === 401 || res.status === 403) {
        if (!firstUnauthorized) {
          firstUnauthorized = { status: res.status, credential: goCredential }
        }
        continue
      } else if (res.status === 429) {
        const retryMs = parseRetryAfterMs(res.headers.get('retry-after'), updatedAt)
        const waitSec = retryMs !== null ? Math.max(1, Math.ceil(retryMs / 1000)) : null
        return {
          runtimeId,
          provider: 'OpenCode Go',
          status: 'warning',
          message: waitSec
            ? `OpenCode 用量查询触发限流，约 ${waitSec} 秒后可重试`
            : 'OpenCode 用量查询触发限流，请稍后再试',
          updatedAt,
        }
      }
    } catch {
      // Network or proxy error: try next candidate or fall through cleanly.
    }
  }

  if (firstUnauthorized) {
    const isExpired =
      typeof firstUnauthorized.credential.expiresAtMs === 'number' &&
      firstUnauthorized.credential.expiresAtMs > 0 &&
      firstUnauthorized.credential.expiresAtMs <= Date.now()
    return {
      runtimeId,
      provider: 'OpenCode Go',
      status: 'unauthorized',
      message: isExpired
        ? 'OpenCode 登录已过期，请执行 opencode auth login 重新登录'
        : `OpenCode 认证失效 (HTTP ${firstUnauthorized.status})，请重新登录`,
      updatedAt,
    }
  }

  if (auth.looksLoggedIn) {
    const cliStats = await probeOpencodeCliStats(runtimeId, options, updatedAt, {
      ...(auth.accountEmail ? { email: auth.accountEmail } : {}),
      ...(auth.organization ? { organization: auth.organization } : {}),
    })
    if (cliStats) return cliStats

    return {
      runtimeId,
      provider: 'OpenCode',
      account: buildAccountInfo(auth.accountEmail, auth.organization),
      status: 'unavailable',
      message: '已连接 OpenCode，当前 Provider 未提供订阅额度信息',
      updatedAt,
    }
  }

  return {
    runtimeId,
    provider: 'OpenCode',
    status: 'unavailable',
    message: '未检测到 OpenCode 登录凭证，可在终端运行 opencode auth login',
    updatedAt,
  }
}
