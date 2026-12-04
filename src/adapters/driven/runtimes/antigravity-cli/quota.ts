import type { AcpAgentQuota, AcpQuotaLimitWindow } from '../../../../domain/contracts'
import type { RuntimeQuotaProbeOptions } from '../../../../ports'
import {
  buildQuotaProbeEnv,
  compareSemver,
  computeQuotaWindowStatus,
  execCliText,
  parseCliVersion,
  resolveQuotaCliExecutable,
} from '../_shared/quota-http'

const MIN_AGY_USAGE_VERSION: readonly [number, number, number] = [1, 1, 11]

/**
 * Safety latch keyed by executable path: if an `agy -p /usage` invocation ever
 * consumes turns or creates a conversation ID (older/changed CLI treating it as
 * an LLM prompt), permanently refuse auto-invoking that binary for quota checks.
 */
const unsafeAgyExecutables = new Set<string>()
const cachedAgyVersions = new Map<string, readonly [number, number, number] | null>()

export function clearAntigravityQuotaCaches(): void {
  unsafeAgyExecutables.clear()
  cachedAgyVersions.clear()
}

interface RawAgyBucket {
  id?: unknown
  name?: unknown
  window?: unknown
  remaining_fraction?: unknown
  reset_time?: unknown
}

interface RawAgyGroup {
  name?: unknown
  buckets?: unknown
}

interface RawAgyUsageJson {
  conversation_id?: unknown
  status?: unknown
  response?: unknown
  num_turns?: unknown
  usage?: {
    total_tokens?: unknown
  } | null
  command?: {
    name?: unknown
    data?: {
      groups?: unknown
    } | null
  } | null
}

function normalizeWindowInfo(
  windowRaw: string,
  bucketName: string,
): { label: string; windowDurationMins?: number } {
  const win = windowRaw.trim().toLowerCase()
  if (win === '5h' || /five\s*hour/i.test(bucketName)) {
    return { label: '5h limit', windowDurationMins: 300 }
  }
  if (win === 'weekly' || /week/i.test(bucketName)) {
    return { label: 'Weekly limit', windowDurationMins: 10_080 }
  }
  if (win === 'monthly' || /month/i.test(bucketName)) {
    return { label: 'Monthly limit', windowDurationMins: 43_200 }
  }
  return { label: bucketName.trim() || windowRaw.trim() || 'Limit' }
}

function normalizeResetIso(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  return new Date(ms).toISOString()
}

function buildQuotaFromOrderedWindows(
  windows: AcpQuotaLimitWindow[],
  runtimeId: string,
  updatedAt: number,
): AcpAgentQuota | null {
  if (windows.length === 0) return null
  const primaryWindow = windows[0]
  const secondaryWindow = windows[1]
  const extraWindows = windows.slice(2)
  return {
    runtimeId,
    provider: 'Antigravity',
    primaryWindow,
    ...(secondaryWindow ? { secondaryWindow } : {}),
    ...(extraWindows.length > 0 ? { extraWindows } : {}),
    status: computeQuotaWindowStatus(windows),
    updatedAt,
  }
}

function parseAgyTsvFallback(
  text: string,
  runtimeId: string,
  updatedAt: number,
): AcpAgentQuota | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const windows: AcpQuotaLimitWindow[] = []
  for (const line of lines) {
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const [groupRaw, windowRaw, pctRaw, resetRaw] = parts
    const match = pctRaw.match(/(\d+(?:\.\d+)?)\s*%/)
    if (!match) continue
    const percentLeft = Math.max(0, Math.min(100, Math.round(Number(match[1]))))
    const usedPercent = Math.max(0, 100 - percentLeft)
    const winInfo = normalizeWindowInfo('', windowRaw)
    const group = groupRaw.trim() || undefined
    const resetsAt = normalizeResetIso(resetRaw)
    windows.push({
      label: winInfo.label,
      ...(group ? { group } : {}),
      percentLeft,
      usedPercent,
      ...(winInfo.windowDurationMins ? { windowDurationMins: winInfo.windowDurationMins } : {}),
      ...(resetsAt ? { resetsAt } : {}),
    })
  }
  windows.sort((a, b) => (a.windowDurationMins ?? 99_999) - (b.windowDurationMins ?? 99_999))
  return buildQuotaFromOrderedWindows(windows, runtimeId, updatedAt)
}

export function parseAntigravityUsageJson(
  payload: unknown,
  options: { runtimeId: string; updatedAt: number; executableKey?: string },
): { quota: AcpAgentQuota | null; unsafePromptExecution: boolean; needsSignIn: boolean } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { quota: null, unsafePromptExecution: false, needsSignIn: false }
  }
  const obj = payload as RawAgyUsageJson
  const conversationId = typeof obj.conversation_id === 'string' ? obj.conversation_id.trim() : ''
  const numTurns = typeof obj.num_turns === 'number' ? obj.num_turns : 0
  if (numTurns > 0 || conversationId.length > 0) {
    if (options.executableKey) unsafeAgyExecutables.add(options.executableKey)
    return { quota: null, unsafePromptExecution: true, needsSignIn: false }
  }

  const responseText = typeof obj.response === 'string' ? obj.response : ''
  if (/sign in|not logged in|authenticate|auth login|interactive/i.test(responseText) && obj.status !== 'SUCCESS') {
    return { quota: null, unsafePromptExecution: false, needsSignIn: true }
  }

  const commandName = typeof obj.command?.name === 'string' ? obj.command.name : ''
  const groupsRaw = commandName === 'usage' ? obj.command?.data?.groups : undefined
  const windows: AcpQuotaLimitWindow[] = []

  if (Array.isArray(groupsRaw)) {
    for (const rawGroup of groupsRaw as RawAgyGroup[]) {
      if (!rawGroup || typeof rawGroup !== 'object') continue
      const groupName = typeof rawGroup.name === 'string' && rawGroup.name.trim() ? rawGroup.name.trim() : undefined
      const buckets = Array.isArray(rawGroup.buckets) ? (rawGroup.buckets as RawAgyBucket[]) : []
      const groupWindows: AcpQuotaLimitWindow[] = []
      for (const bucket of buckets) {
        if (!bucket || typeof bucket !== 'object') continue
        const frac =
          typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)
            ? Math.max(0, Math.min(1, bucket.remaining_fraction))
            : null
        if (frac === null) continue
        const percentLeft = Math.round(frac * 100)
        const usedPercent = Math.max(0, Math.min(100, 100 - percentLeft))
        const winRaw = typeof bucket.window === 'string' ? bucket.window : ''
        const bucketName = typeof bucket.name === 'string' ? bucket.name : ''
        const winInfo = normalizeWindowInfo(winRaw, bucketName)
        const resetsAt = normalizeResetIso(bucket.reset_time)
        groupWindows.push({
          label: winInfo.label,
          ...(groupName ? { group: groupName } : {}),
          percentLeft,
          usedPercent,
          ...(winInfo.windowDurationMins ? { windowDurationMins: winInfo.windowDurationMins } : {}),
          ...(resetsAt ? { resetsAt } : {}),
        })
      }
      // Keep short window (5h) ahead of weekly inside each pool group.
      groupWindows.sort((a, b) => (a.windowDurationMins ?? 99_999) - (b.windowDurationMins ?? 99_999))
      windows.push(...groupWindows)
    }
  }

  if (windows.length === 0) {
    const tsv = responseText ? parseAgyTsvFallback(responseText, options.runtimeId, options.updatedAt) : null
    return { quota: tsv, unsafePromptExecution: false, needsSignIn: false }
  }

  return {
    quota: buildQuotaFromOrderedWindows(windows, options.runtimeId, options.updatedAt),
    unsafePromptExecution: false,
    needsSignIn: false,
  }
}

function tryExtractJsonObject(rawOut: string): unknown | null {
  try {
    return JSON.parse(rawOut) as unknown
  } catch {
    for (const line of rawOut.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) continue
      try {
        return JSON.parse(trimmed) as unknown
      } catch {
        // Keep scanning lines.
      }
    }
    return null
  }
}

export interface AntigravityQuotaInternalOptions extends RuntimeQuotaProbeOptions {
  execCli?: typeof execCliText
}

/**
 * Probes Antigravity CLI (`agy`) quota safely via `agy -p /usage --output-format json --print-timeout 20s`.
 *
 * Safeguards:
 * - Returns `null` when `agy` is not installed.
 * - Requires `agy --version >= 1.1.11` so `/usage` runs locally without consuming model turns.
 * - Always sets `AGY_CLI_DISABLE_AUTO_UPDATE=true`.
 * - Latches off permanently if `num_turns > 0 || conversation_id` is ever observed.
 */
export async function probeAntigravityCliQuota(
  options?: AntigravityQuotaInternalOptions,
): Promise<AcpAgentQuota | null> {
  const runtimeId = options?.runtimeId ?? 'antigravity-cli'
  const updatedAt = Date.now()
  const probeEnv: NodeJS.ProcessEnv = {
    ...buildQuotaProbeEnv({
      runtimeId,
      env: options?.env,
      home: options?.home,
      platform: options?.platform,
      proxySettings: options?.proxySettings,
    }),
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  }

  const commandName = probeEnv.AGY_PATH?.trim() || 'agy'
  const executable = resolveQuotaCliExecutable(commandName, {
    runtimeId,
    env: probeEnv,
    home: options?.home,
    platform: options?.platform,
  })
  if (!executable) return null

  if (unsafeAgyExecutables.has(executable)) {
    return {
      runtimeId,
      provider: 'Antigravity',
      status: 'unavailable',
      message: '已触发安全保护，停止自动调用 agy /usage',
      updatedAt,
    }
  }

  const runner = options?.execCli ?? execCliText

  const useCache = !options?.execCli && !options?.force
  let version = useCache ? cachedAgyVersions.get(executable) : undefined
  if (version === undefined) {
    const verRes = await runner(executable, ['--version'], {
      env: probeEnv,
      timeoutMs: 5000,
      signal: options?.signal,
    })
    version = verRes.exitCode === 0 ? parseCliVersion(`${verRes.stdout}\n${verRes.stderr}`) : null
    if (useCache && verRes.exitCode === 0) {
      cachedAgyVersions.set(executable, version)
    }
  }

  if (!version || compareSemver(version, MIN_AGY_USAGE_VERSION) < 0) {
    return {
      runtimeId,
      provider: 'Antigravity',
      status: 'unavailable',
      message: '需 Antigravity CLI >= 1.1.11 才能本地读取额度',
      updatedAt,
    }
  }

  const res = await runner(
    executable,
    ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s'],
    {
      env: probeEnv,
      timeoutMs: 22_000,
      signal: options?.signal,
    },
  )

  if (res.aborted || res.timedOut || res.error) {
    return {
      runtimeId,
      provider: 'Antigravity',
      status: 'unavailable',
      message: res.timedOut ? 'Antigravity 额度查询超时' : 'Antigravity 额度暂不可用',
      updatedAt,
    }
  }

  const combined = `${res.stdout}\n${res.stderr}`
  if (/sign in|not logged in|please login|agy auth/i.test(combined) && res.exitCode !== 0) {
    return {
      runtimeId,
      provider: 'Antigravity',
      status: 'unauthorized',
      message: '未登录 Antigravity CLI，请先在终端完成登录',
      updatedAt,
    }
  }

  const rawOut = res.stdout.trim()
  if (!rawOut) return null

  const parsedJson = tryExtractJsonObject(rawOut)
  if (parsedJson !== null) {
    const parsed = parseAntigravityUsageJson(parsedJson, {
      runtimeId,
      updatedAt,
      executableKey: executable,
    })
    if (parsed.needsSignIn) {
      return {
        runtimeId,
        provider: 'Antigravity',
        status: 'unauthorized',
        message: '未登录 Antigravity CLI，请先在终端完成登录',
        updatedAt,
      }
    }
    if (parsed.unsafePromptExecution) {
      return {
        runtimeId,
        provider: 'Antigravity',
        status: 'unavailable',
        message: '已触发安全保护，停止自动调用 agy /usage',
        updatedAt,
      }
    }
    if (parsed.quota) return parsed.quota
  }

  return parseAgyTsvFallback(rawOut, runtimeId, updatedAt)
}
