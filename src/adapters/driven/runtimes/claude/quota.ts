import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AcpAgentQuota, AcpQuotaLimitWindow } from '../../../../domain/contracts'
import type { RuntimeQuotaProbeOptions } from '../../../../ports'
import {
  buildQuotaProbeEnv,
  computeQuotaWindowStatus,
  execCliText,
  isThirdPartyBaseUrl,
  parseRetryAfterMs,
  quotaFetch,
  resolveQuotaCliExecutable,
} from '../_shared/quota-http'

const CLAUDE_OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const CLAUDE_ALLOWED_HOSTS = ['api.anthropic.com'] as const
const CLAUDE_OFFICIAL_HOSTS = ['api.anthropic.com'] as const

interface ClaudeAuthStatusResult {
  loggedIn?: boolean
  email?: string
  subscriptionType?: string
  plan?: string
  authMethod?: string
  apiProvider?: string
  organization?: string
}

interface RawClaudeOAuthWindow {
  utilization?: unknown
  resets_at?: unknown
}

interface RawClaudeExtraUsage {
  is_enabled?: unknown
  utilization?: unknown
}

interface RawClaudeUsageResponse {
  five_hour?: RawClaudeOAuthWindow | null
  seven_day?: RawClaudeOAuthWindow | null
  seven_day_sonnet?: RawClaudeOAuthWindow | null
  seven_day_opus?: RawClaudeOAuthWindow | null
  extra_usage?: RawClaudeExtraUsage | null
}

export interface ClaudeQuotaProbeOptions extends RuntimeQuotaProbeOptions {
  fetchImpl?: typeof fetch
  now?: () => number
}

let cachedClaudeAuth: { res: ClaudeAuthStatusResult; time: number } | null = null

function parseClaudeWindow(
  raw: RawClaudeOAuthWindow | null | undefined,
  label: string,
  windowDurationMins?: number,
): AcpQuotaLimitWindow | null {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.utilization !== 'number' || !Number.isFinite(raw.utilization)) return null
  const usedPercent = Math.max(0, Math.min(100, Math.round(raw.utilization)))
  const percentLeft = Math.max(0, 100 - usedPercent)
  let resetsAt: string | undefined
  if (typeof raw.resets_at === 'string' && raw.resets_at.trim()) {
    const ms = Date.parse(raw.resets_at)
    if (Number.isFinite(ms) && ms > 0) resetsAt = new Date(ms).toISOString()
  }
  return {
    label,
    percentLeft,
    usedPercent,
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  }
}

export function parseClaudeOAuthUsageResponse(
  payload: unknown,
  options: {
    runtimeId: string
    updatedAt: number
    account?: AcpAgentQuota['account']
  },
): AcpAgentQuota | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const data = payload as RawClaudeUsageResponse

  const primaryWindow = parseClaudeWindow(data.five_hour, '5h limit', 300)
  const sevenDay = parseClaudeWindow(data.seven_day, 'Weekly limit', 10_080)
  const sonnetWeekly = parseClaudeWindow(data.seven_day_sonnet, 'Sonnet Weekly', 10_080)
  const opusWeekly = parseClaudeWindow(data.seven_day_opus, 'Opus Weekly', 10_080)

  let extraUsageWin: AcpQuotaLimitWindow | null = null
  if (
    data.extra_usage &&
    data.extra_usage.is_enabled === true &&
    typeof data.extra_usage.utilization === 'number' &&
    Number.isFinite(data.extra_usage.utilization)
  ) {
    const usedPercent = Math.max(0, Math.min(100, Math.round(data.extra_usage.utilization)))
    extraUsageWin = {
      label: 'Extra Usage',
      percentLeft: Math.max(0, 100 - usedPercent),
      usedPercent,
    }
  }

  const secondaryWindow = sevenDay ?? sonnetWeekly ?? opusWeekly ?? extraUsageWin
  const all = [primaryWindow, sevenDay, sonnetWeekly, opusWeekly, extraUsageWin].filter(
    (w): w is AcpQuotaLimitWindow => w !== null,
  )
  if (all.length === 0) return null

  const extraWindows = all.filter((w) => w !== primaryWindow && w !== secondaryWindow)

  return {
    runtimeId: options.runtimeId,
    provider: 'Anthropic / Claude Code',
    ...(options.account ? { account: options.account } : {}),
    ...(primaryWindow ? { primaryWindow } : {}),
    ...(secondaryWindow && secondaryWindow !== primaryWindow ? { secondaryWindow } : {}),
    ...(extraWindows.length > 0 ? { extraWindows } : {}),
    status: computeQuotaWindowStatus(all),
    updatedAt: options.updatedAt,
  }
}

async function queryClaudeAuthStatus(
  env: NodeJS.ProcessEnv,
  options: { home?: string; platform?: NodeJS.Platform; signal?: AbortSignal; useCache: boolean },
  now: () => number,
): Promise<ClaudeAuthStatusResult | null> {
  if (options.useCache && cachedClaudeAuth && now() - cachedClaudeAuth.time < 30_000) {
    return cachedClaudeAuth.res
  }
  const executable = resolveQuotaCliExecutable('claude', {
    runtimeId: 'claude',
    env,
    home: options.home,
    platform: options.platform,
  })
  if (!executable) return null

  const res = await execCliText(executable, ['auth', 'status', '--json'], {
    env,
    timeoutMs: 1500,
    signal: options.signal,
  })
  if (res.timedOut || res.aborted || res.error || !res.stdout.trim()) return null
  try {
    const data = JSON.parse(res.stdout.trim()) as ClaudeAuthStatusResult
    if (options.useCache) {
      cachedClaudeAuth = { res: data, time: now() }
    }
    return data
  } catch {
    return null
  }
}

export async function probeClaudeQuota(options?: ClaudeQuotaProbeOptions): Promise<AcpAgentQuota | null> {
  const runtimeId = options?.runtimeId ?? 'claude'
  const now = options?.now ?? Date.now
  const updatedAt = now()

  const probeEnv = buildQuotaProbeEnv({
    runtimeId,
    env: options?.env,
    home: options?.home,
    platform: options?.platform,
    proxySettings: options?.proxySettings,
  })

  if (isThirdPartyBaseUrl(probeEnv.ANTHROPIC_BASE_URL, CLAUDE_OFFICIAL_HOSTS)) {
    return {
      runtimeId,
      provider: 'Anthropic / Claude Code',
      status: 'unavailable',
      message: '当前使用自定义 ANTHROPIC_BASE_URL，不查询官方订阅额度',
      updatedAt,
    }
  }

  const effectiveHome =
    options?.home?.trim() || probeEnv.HOME?.trim() || probeEnv.USERPROFILE?.trim() || homedir()
  const claudeHome = probeEnv.CLAUDE_CONFIG_DIR?.trim() || join(effectiveHome, '.claude')
  const claudeJsonPath = join(effectiveHome, '.claude.json')
  const credsPath = join(claudeHome, '.credentials.json')

  let isLoggedIn = false
  let isBanned = false
  let accountEmail: string | undefined
  let plan: string | undefined
  let oauthAccessToken: string | undefined

  if (existsSync(claudeJsonPath)) {
    try {
      const data = JSON.parse(readFileSync(claudeJsonPath, 'utf8')) as Record<string, unknown>
      const oauthAccount =
        data.oauthAccount && typeof data.oauthAccount === 'object'
          ? (data.oauthAccount as Record<string, unknown>)
          : null
      if (oauthAccount) {
        isLoggedIn = true
        if (typeof oauthAccount.emailAddress === 'string' && oauthAccount.emailAddress.trim()) {
          accountEmail = oauthAccount.emailAddress.trim()
        }
        if (typeof oauthAccount.subscriptionTier === 'string' && oauthAccount.subscriptionTier.trim()) {
          plan = oauthAccount.subscriptionTier.trim()
        }
      }
      if (data.isBanned || data.accountSuspended || data.status === 'banned') {
        isBanned = true
      }
    } catch {
      // Ignore malformed .claude.json.
    }
  }

  if (existsSync(credsPath)) {
    try {
      const creds = JSON.parse(readFileSync(credsPath, 'utf8')) as Record<string, unknown>
      const aiOauth =
        creds.claudeAiOauth && typeof creds.claudeAiOauth === 'object'
          ? (creds.claudeAiOauth as Record<string, unknown>)
          : null
      const tokenCandidate =
        (typeof aiOauth?.accessToken === 'string' && aiOauth.accessToken.trim()) ||
        (typeof creds.accessToken === 'string' && creds.accessToken.trim()) ||
        (typeof creds.sessionKey === 'string' && creds.sessionKey.trim()) ||
        ''
      if (tokenCandidate) {
        isLoggedIn = true
        oauthAccessToken = tokenCandidate
      }
      if (!plan) {
        const subType =
          (typeof aiOauth?.subscriptionType === 'string' && aiOauth.subscriptionType.trim()) ||
          (typeof aiOauth?.rateLimitTier === 'string' && aiOauth.rateLimitTier.trim()) ||
          ''
        if (subType) plan = subType
      }
    } catch {
      // Ignore malformed .credentials.json.
    }
  }

  if (!oauthAccessToken && probeEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
    isLoggedIn = true
    oauthAccessToken = probeEnv.CLAUDE_CODE_OAUTH_TOKEN.trim()
  }

  if (isBanned) {
    return {
      runtimeId,
      provider: 'Anthropic / Claude Code',
      status: 'banned',
      message: '账号已被封禁或暂停使用 (Account suspended / banned)',
      updatedAt,
    }
  }

  if (oauthAccessToken) {
    try {
      const res = await quotaFetch(CLAUDE_OAUTH_USAGE_URL, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${oauthAccessToken}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'User-Agent': 'claude-code/2.1.0',
          Accept: 'application/json',
        },
        timeoutMs: 8000,
        signal: options?.signal,
        env: probeEnv,
        proxySettings: options?.proxySettings,
        fetchImpl: options?.fetchImpl,
        allowedHosts: CLAUDE_ALLOWED_HOSTS,
      })

      if (res.ok) {
        const payload = await res.json().catch(() => null)
        const parsed = parseClaudeOAuthUsageResponse(payload, {
          runtimeId,
          updatedAt,
          account: {
            ...(accountEmail ? { email: accountEmail } : {}),
            plan: plan || 'Claude Pro',
            type: 'oauth',
          },
        })
        if (parsed) return parsed
      } else if (res.status === 401 || res.status === 403) {
        return {
          runtimeId,
          provider: 'Anthropic / Claude Code',
          status: 'unauthorized',
          message: `Claude Code OAuth 登录已失效 (HTTP ${res.status})`,
          updatedAt,
        }
      } else if (res.status === 429) {
        const retryMs = parseRetryAfterMs(res.headers.get('retry-after'), updatedAt)
        const waitSec = retryMs !== null ? Math.max(1, Math.ceil(retryMs / 1000)) : null
        return {
          runtimeId,
          provider: 'Anthropic / Claude Code',
          account: {
            ...(accountEmail ? { email: accountEmail } : {}),
            plan: plan || 'Claude Pro',
            type: 'oauth',
          },
          status: 'warning',
          message: waitSec
            ? `Claude 用量查询触发限流，约 ${waitSec} 秒后可重试`
            : 'Claude 用量查询触发限流，请稍后再试',
          updatedAt,
        }
      }
    } catch {
      // Network/proxy failure degrades smoothly to static account info below.
    }
  }

  const hasApiKeyEnv = Boolean(probeEnv.ANTHROPIC_API_KEY?.trim())
  const hasExplicitOverrides = Boolean(options?.env || options?.home || options?.platform || options?.force)
  const dynamic =
    !isLoggedIn && !hasApiKeyEnv && options?.fetchImpl === undefined
      ? await queryClaudeAuthStatus(
          probeEnv,
          {
            home: options?.home,
            platform: options?.platform,
            signal: options?.signal,
            useCache: !hasExplicitOverrides,
          },
          now,
        )
      : null

  if (dynamic) {
    if (dynamic.loggedIn) isLoggedIn = true
    if (dynamic.email) accountEmail = dynamic.email
    if (dynamic.subscriptionType) plan = dynamic.subscriptionType
    else if (dynamic.plan) plan = dynamic.plan
  }

  if (isLoggedIn) {
    return {
      runtimeId,
      provider: 'Anthropic / Claude Code',
      account: {
        ...(accountEmail ? { email: accountEmail } : {}),
        plan: plan || 'Claude Pro',
        type: dynamic?.authMethod || 'oauth',
      },
      status: 'ok',
      updatedAt,
    }
  }

  if (hasApiKeyEnv) {
    return {
      runtimeId,
      provider: 'Anthropic / Claude Code',
      account: {
        plan: 'API Key (Env)',
        type: 'apiKey',
      },
      status: 'unavailable',
      message: '当前使用 API Key 模式，Anthropic 按量计费不提供订阅窗口额度',
      updatedAt,
    }
  }

  return {
    runtimeId,
    provider: 'Anthropic / Claude Code',
    status: 'unavailable',
    message: '未检测到 Claude Code 登录凭证，可在终端运行 claude login',
    updatedAt,
  }
}
