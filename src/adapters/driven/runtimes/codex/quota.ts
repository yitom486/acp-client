import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import readline from 'node:readline'
import type { AcpAgentQuota, AcpQuotaLimitWindow } from '../../../../domain/contracts'
import type { RuntimeQuotaProbeOptions } from '../../../../ports'
import {
  buildQuotaProbeEnv,
  computeQuotaWindowStatus,
  isThirdPartyBaseUrl,
  resolveQuotaCliExecutable,
} from '../_shared/quota-http'
import { resolveCodexHome } from './codex-auth-preflight'

const OPENAI_OFFICIAL_HOSTS = ['api.openai.com', 'chatgpt.com'] as const

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.')
    if (parts.length < 2) return null
    const json = Buffer.from(parts[1], 'base64').toString('utf8')
    return JSON.parse(json)
  } catch {
    return null
  }
}

interface CodexAppServerResult {
  account?: {
    email?: string
    planType?: string
    type?: string
  }
  rateLimits?: {
    primary?: {
      usedPercent: number
      windowDurationMins: number
      resetsAt?: number
    }
    secondary?: {
      usedPercent: number
      windowDurationMins: number
      resetsAt?: number
    }
    credits?: {
      hasCredits?: boolean
      unlimited?: boolean
      balance?: string | number
    }
  }
}

let cachedDynamicResult: { res: CodexAppServerResult; time: number } | null = null

/**
 * 原生 JSON-RPC 探针: 直连 codex app-server 获取毫秒级实时额度与账户数据
 * 0 Token 消耗、0 ACP 上下文污染、独立并发安全
 */
async function queryCodexAppServer(
  timeoutMs = 10000,
  spawnOpts?: {
    env?: NodeJS.ProcessEnv
    home?: string
    platform?: NodeJS.Platform
    signal?: AbortSignal
  },
): Promise<CodexAppServerResult | null> {
  // 15 秒短缓存，避免高频请求重复创建子进程
  if (cachedDynamicResult && Date.now() - cachedDynamicResult.time < 120000) {
    return cachedDynamicResult.res
  }

  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | null = null
    let proc: ReturnType<typeof spawn> | null = null
    let finished = false

    const cleanup = (res: CodexAppServerResult | null) => {
      if (finished) return
      finished = true
      if (timer) clearTimeout(timer)
      if (proc) {
        try {
          proc.kill()
        } catch {
          // ignore
        }
      }
      if (res) {
        cachedDynamicResult = { res, time: Date.now() }
      }
      resolve(res)
    }

    timer = setTimeout(() => cleanup(null), timeoutMs)

    try {
      const platform = spawnOpts?.platform ?? process.platform
      const isWsl = platform !== 'win32' && existsSync('/mnt/c/Users')
      const baseCmd = platform === 'win32' ? 'codex' : isWsl ? 'codex.exe' : 'codex'
      const cmd =
        resolveQuotaCliExecutable(baseCmd, {
          runtimeId: 'codex-native',
          env: spawnOpts?.env,
          home: spawnOpts?.home,
          platform,
        }) ?? baseCmd
      proc = spawn(cmd, ['app-server'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: spawnOpts?.env ?? process.env,
        shell: platform === 'win32' && /\.(cmd|bat)$/i.test(cmd),
        windowsHide: true,
      })
      if (spawnOpts?.signal) {
        if (spawnOpts.signal.aborted) return cleanup(null)
        spawnOpts.signal.addEventListener('abort', () => cleanup(null), { once: true })
      }

      if (!proc.stdin || !proc.stdout) {
        return cleanup(null)
      }

      const rl = readline.createInterface({ input: proc.stdout })
      let reqSeq = 1
      const pending = new Map<number, (res: any) => void>()
      const result: CodexAppServerResult = {}

      rl.on('line', (line) => {
        try {
          const data = JSON.parse(line.trim())
          if (data && typeof data.id === 'number' && pending.has(data.id)) {
            const cb = pending.get(data.id)!
            pending.delete(data.id)
            cb(data.result)
          }
        } catch {
          // ignore notifications
        }
      })

      proc.on('error', () => cleanup(null))
      proc.on('exit', () => cleanup(Object.keys(result).length > 0 ? result : null))

      const send = (method: string, params?: unknown): Promise<any> => {
        const id = reqSeq++
        const msg = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
        proc!.stdin!.write(msg)
        return new Promise((res) => {
          pending.set(id, res)
        })
      }

      ;(async () => {
        try {
          await send('initialize', {
            clientInfo: { name: 'acp-client', version: '0.1.6' },
          })

          const acc = await send('account/read', { refreshToken: false })
          if (acc?.account) {
            result.account = acc.account
          }

          const limits = await send('account/rateLimits/read')
          if (limits?.rateLimits) {
            result.rateLimits = limits.rateLimits
          }

          cleanup(result)
        } catch {
          cleanup(null)
        }
      })()
    } catch {
      cleanup(null)
    }
  })
}

function formatEpochIso(epochSeconds?: number): string | undefined {
  if (typeof epochSeconds !== 'number' || !Number.isFinite(epochSeconds) || epochSeconds <= 0) {
    return undefined
  }
  const ms = epochSeconds > 1e12 ? epochSeconds : epochSeconds * 1000
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

async function queryLiveCodexRpc(
  requestAgent: NonNullable<RuntimeQuotaProbeOptions['requestAgent']>,
): Promise<CodexAppServerResult | null> {
  try {
    const [acc, limits] = await Promise.all([
      requestAgent<{ account?: CodexAppServerResult['account'] }>('account/read', {
        refreshToken: false,
      }).catch(() => null),
      requestAgent<{ rateLimits?: CodexAppServerResult['rateLimits'] }>(
        'account/rateLimits/read',
        {},
      ).catch(() => null),
    ])
    const result: CodexAppServerResult = {}
    if (acc?.account) result.account = acc.account
    if (limits?.rateLimits) result.rateLimits = limits.rateLimits
    return Object.keys(result).length > 0 ? result : null
  } catch {
    return null
  }
}

export async function probeCodexQuota(
  options?: RuntimeQuotaProbeOptions & { runtimeId?: string },
): Promise<AcpAgentQuota | null> {
  const runtimeId = options?.runtimeId ?? 'codex-acp'
  const probeEnv = buildQuotaProbeEnv({
    runtimeId,
    env: options?.env,
    home: options?.home,
    platform: options?.platform,
    proxySettings: options?.proxySettings,
  })
  const effectiveHome =
    options?.home?.trim() || probeEnv.HOME?.trim() || probeEnv.USERPROFILE?.trim() || homedir()
  const codexHome = probeEnv.CODEX_HOME?.trim() || (options?.home?.trim() ? join(effectiveHome, '.codex') : resolveCodexHome(probeEnv))
  const authPath = join(codexHome, 'auth.json')

  let accountEmail: string | undefined
  let accountPlan = 'Codex Free / Local'
  let isLoggedIn = false

  // 1. 静态本地凭据探针 (保底快速解析)
  if (existsSync(authPath)) {
    try {
      const authData = JSON.parse(readFileSync(authPath, 'utf8'))
      if (authData.OPENAI_API_KEY) {
        isLoggedIn = true
        accountPlan = 'OpenAI API Key'
      }
      if (authData.tokens?.id_token) {
        isLoggedIn = true
        const payload = decodeJwtPayload(authData.tokens.id_token)
        if (payload) {
          if (typeof payload.email === 'string') accountEmail = payload.email
          const authObj = payload['https://api.openai.com/auth'] as Record<string, unknown> | undefined
          if (authObj && typeof authObj.chatgpt_plan_type === 'string') {
            accountPlan = `ChatGPT ${authObj.chatgpt_plan_type}`
          }
        }
      } else if (authData.tokens?.access_token) {
        isLoggedIn = true
      }
    } catch {
      // ignore
    }
  }

  if (probeEnv.CODEX_API_KEY?.trim() || probeEnv.OPENAI_API_KEY?.trim()) {
    isLoggedIn = true
    accountPlan = 'API Key (Env)'
  }

  if (isThirdPartyBaseUrl(probeEnv.OPENAI_BASE_URL, OPENAI_OFFICIAL_HOSTS) && !options?.requestAgent) {
    return {
      runtimeId,
      provider: 'OpenAI / Codex',
      status: 'unavailable',
      message: '当前使用自定义 OPENAI_BASE_URL，不查询官方订阅额度',
      updatedAt: Date.now(),
    }
  }

  // 2. 原生动态 JSON-RPC 探针：若当前已直连 codex app-server，优先复用活连接（零额外子进程），否则降级按需探测
  const dynamic =
    (options?.requestAgent ? await queryLiveCodexRpc(options.requestAgent) : null) ??
    (await queryCodexAppServer(10000, {
      env: probeEnv,
      home: options?.home,
      platform: options?.platform,
      signal: options?.signal,
    }))
  if (dynamic) {
    isLoggedIn = true
    if (dynamic.account?.email) accountEmail = dynamic.account.email
    if (dynamic.account?.planType) accountPlan = `ChatGPT ${dynamic.account.planType}`
  }

  if (!isLoggedIn) {
    return {
      runtimeId,
      provider: 'OpenAI / Codex',
      status: 'unavailable',
      message: '未检测到 Codex 登录凭证，可在终端运行 codex login',
      updatedAt: Date.now(),
    }
  }

  let primaryWindow: AcpQuotaLimitWindow | undefined
  let secondaryWindow: AcpQuotaLimitWindow | undefined
  let credits: AcpAgentQuota['credits']

  if (dynamic?.rateLimits) {
    const rl = dynamic.rateLimits
    if (rl.primary) {
      const used = rl.primary.usedPercent ?? 0
      primaryWindow = {
        label: '5h limit',
        percentLeft: Math.max(0, Math.min(100, Math.round(100 - used))),
        usedPercent: used,
        windowDurationMins: rl.primary.windowDurationMins || 300,
        resetsAt: formatEpochIso(rl.primary.resetsAt),
      }
    }
    if (rl.secondary) {
      const used = rl.secondary.usedPercent ?? 0
      secondaryWindow = {
        label: 'Weekly limit',
        percentLeft: Math.max(0, Math.min(100, Math.round(100 - used))),
        usedPercent: used,
        windowDurationMins: rl.secondary.windowDurationMins || 10080,
        resetsAt: formatEpochIso(rl.secondary.resetsAt),
      }
    }
    if (rl.credits) {
      credits = {
        balance: rl.credits.balance,
        unlimited: rl.credits.unlimited,
      }
    }
  }

  const statusWindows = [primaryWindow, secondaryWindow].filter(
    (w): w is AcpQuotaLimitWindow => Boolean(w),
  )

  return {
    runtimeId,
    provider: 'OpenAI / Codex',
    account: {
      email: accountEmail,
      plan: accountPlan,
      type: dynamic?.account?.type || 'chatgpt',
    },
    primaryWindow,
    secondaryWindow,
    credits,
    status: computeQuotaWindowStatus(statusWindows, 'ok'),
    updatedAt: Date.now(),
  }
}
