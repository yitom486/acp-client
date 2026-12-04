import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { isAbsolute, posix as pathPosix, win32 as pathWin32 } from 'node:path'

function pathJoin(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? pathWin32.join(...parts) : pathPosix.join(...parts)
}
import { connect as tlsConnect } from 'node:tls'
import type { AcpProxySettings, AcpQuotaLimitWindow, AcpQuotaStatus } from '../../../../domain/contracts'
import { buildAcpProxySpawnEnv, DEFAULT_ACP_PROXY_SETTINGS } from '../../host/acp-proxy-service'

const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024

function resolveUserHome(options?: { env?: NodeJS.ProcessEnv; home?: string; platform?: NodeJS.Platform }): string {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const fromOpt = options?.home?.trim()
  if (fromOpt) return fromOpt
  const fromEnv =
    platform === 'win32'
      ? env.USERPROFILE?.trim() || env.HOME?.trim()
      : env.HOME?.trim()
  if (fromEnv) return fromEnv
  try {
    return homedir()
  } catch {
    return ''
  }
}

export function getDefaultQuotaCliDirs(options?: {
  runtimeId?: string
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
}): string[] {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const home = resolveUserHome({ env, home: options?.home, platform })
  const dirs: string[] = []

  if (platform === 'win32') {
    const localAppData =
      env.LOCALAPPDATA?.trim() || (home ? pathJoin(platform, home, 'AppData', 'Local') : '')
    const appData = env.APPDATA?.trim() || (home ? pathJoin(platform, home, 'AppData', 'Roaming') : '')
    if (options?.runtimeId === 'opencode' && localAppData) {
      dirs.push(pathJoin(platform, localAppData, 'opencode'))
    }
    if (home) dirs.push(pathJoin(platform, home, '.local', 'bin'))
    if (localAppData) dirs.push(pathJoin(platform, localAppData, 'Programs'))
    if (appData) dirs.push(pathJoin(platform, appData, 'npm'))
    return dirs
  }

  if (home) {
    if (!options?.runtimeId || options.runtimeId === 'opencode' || options.runtimeId === 'opencode-v2') {
      dirs.push(pathJoin(platform, home, '.opencode', 'bin'))
    }
    dirs.push(pathJoin(platform, home, '.local', 'bin'))
    dirs.push(pathJoin(platform, home, '.bun', 'bin'))
  }
  dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin')
  return dirs
}

function getWindowsExecutableNames(command: string, env: NodeJS.ProcessEnv): string[] {
  if (/\.[a-z0-9]+$/i.test(command)) return [command]
  const rawPathext = env.PATHEXT ?? '.EXE;.CMD;.BAT'
  const seen = new Set<string>()
  const names: string[] = []
  for (const rawExt of ['.exe', '.cmd', '.bat', ...rawPathext.split(';')]) {
    const ext = rawExt.trim()
    if (!ext) continue
    const normalized = ext.startsWith('.') ? ext : `.${ext}`
    const lower = normalized.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    names.push(`${command}${normalized}`)
  }
  return names
}

/**
 * Pure filesystem lookup resolving a CLI executable using explicit `PATH` plus
 * standard user-space installation directories (`~/.opencode/bin`, `~/.local/bin`, etc.).
 */
export function resolveQuotaCliExecutable(
  command: string,
  options?: {
    runtimeId?: string
    env?: NodeJS.ProcessEnv
    home?: string
    platform?: NodeJS.Platform
    extraDirs?: readonly string[]
  },
): string | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const names = platform === 'win32' ? getWindowsExecutableNames(trimmed, env) : [trimmed]

  if (isAbsolute(trimmed)) {
    for (const candidate of names.length > 1 && !/\.[a-z0-9]+$/i.test(trimmed)
      ? getWindowsExecutableNames(trimmed, env)
      : [trimmed]) {
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        // Ignore unreadable entries.
      }
    }
    return null
  }

  const sep = platform === 'win32' ? ';' : ':'
  const pathRaw = env.PATH ?? env.Path ?? ''
  const searchDirs = [
    ...pathRaw
      .split(sep)
      .map((dir) => dir.trim().replace(/^"|"$/g, ''))
      .filter(Boolean),
    ...(options?.extraDirs ?? []),
    ...getDefaultQuotaCliDirs(options),
  ]
  const seenDirs = new Set<string>()
  for (const dir of searchDirs) {
    if (!dir || seenDirs.has(dir)) continue
    seenDirs.add(dir)
    for (const name of names) {
      const candidate = pathJoin(platform, dir, name)
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        // Ignore unreadable entries.
      }
    }
  }
  return null
}

/**
 * Builds an isolated child/probe environment with augmented `PATH` and optional
 * explicit proxy settings merged cleanly.
 */
export function buildQuotaProbeEnv(options?: {
  runtimeId?: string
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
  proxySettings?: Partial<AcpProxySettings>
  extraDirs?: readonly string[]
}): NodeJS.ProcessEnv {
  const platform = options?.platform ?? process.platform
  const sep = platform === 'win32' ? ';' : ':'
  const nextEnv: NodeJS.ProcessEnv = { ...(options?.env ?? process.env) }

  if (options?.proxySettings?.enabled) {
    const merged: AcpProxySettings = {
      ...DEFAULT_ACP_PROXY_SETTINGS,
      ...options.proxySettings,
      enabled: true,
    }
    const { env: proxyEnv } = buildAcpProxySpawnEnv(merged)
    Object.assign(nextEnv, proxyEnv)
  }

  const currentPath = nextEnv.PATH ?? nextEnv.Path ?? ''
  const currentEntries = currentPath
    .split(sep)
    .map((item) => item.trim())
    .filter(Boolean)
  const existingSet = new Set(
    platform === 'win32' ? currentEntries.map((entry) => entry.toLowerCase()) : currentEntries,
  )
  const appended: string[] = []
  for (const dir of [...(options?.extraDirs ?? []), ...getDefaultQuotaCliDirs(options)]) {
    if (!dir) continue
    const key = platform === 'win32' ? dir.toLowerCase() : dir
    if (existingSet.has(key)) continue
    existingSet.add(key)
    appended.push(dir)
  }

  if (appended.length > 0) {
    const combined = [...currentEntries, ...appended].join(sep)
    nextEnv.PATH = combined
    if (platform === 'win32') nextEnv.Path = combined
  }

  return nextEnv
}

function hostMatchesNoProxy(hostname: string, noProxyRaw: string | undefined): boolean {
  if (!noProxyRaw?.trim()) return false
  const host = hostname.trim().toLowerCase()
  for (const token of noProxyRaw.split(',')) {
    const entry = token.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    const cleanEntry = entry.startsWith('.') ? entry : `.${entry}`
    if (host === entry.replace(/^\./, '') || host.endsWith(cleanEntry)) {
      return true
    }
  }
  return false
}

export function resolveQuotaProxyUrl(
  env: NodeJS.ProcessEnv,
  proxySettings?: Partial<AcpProxySettings>,
  targetUrl?: string,
): string | null {
  let targetHost = ''
  if (targetUrl) {
    try {
      targetHost = new URL(targetUrl).hostname.toLowerCase()
    } catch {
      targetHost = ''
    }
  }
  if (targetHost === '127.0.0.1' || targetHost === 'localhost' || targetHost === '::1') {
    return null
  }
  if (proxySettings?.enabled) {
    const merged: AcpProxySettings = {
      ...DEFAULT_ACP_PROXY_SETTINGS,
      ...proxySettings,
      enabled: true,
    }
    return buildAcpProxySpawnEnv(merged).env.HTTPS_PROXY ?? null
  }
  if (targetHost && hostMatchesNoProxy(targetHost, env.NO_PROXY ?? env.no_proxy)) {
    return null
  }
  const candidate =
    env.HTTPS_PROXY?.trim() ||
    env.https_proxy?.trim() ||
    env.ALL_PROXY?.trim() ||
    env.all_proxy?.trim() ||
    env.HTTP_PROXY?.trim() ||
    env.http_proxy?.trim() ||
    ''
  return candidate || null
}

function normalizeHeaders(
  headers?: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {}
  if (!headers) return result
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) result[key] = value
  }
  return result
}

async function fetchViaHttpProxy(
  targetUrl: string,
  proxyUrl: string,
  init: {
    method: string
    headers: Record<string, string>
    body?: string
    timeoutMs: number
    signal?: AbortSignal
  },
): Promise<Response> {
  const target = new URL(targetUrl)
  const proxy = new URL(proxyUrl)
  const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
  const proxyPort = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80))
  const proxyAuth =
    proxy.username || proxy.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
      : null

  return await new Promise<Response>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      done(new Error(`Quota HTTP request timed out after ${init.timeoutMs}ms`))
    }, init.timeoutMs)

    const onAbort = () => {
      done(new Error('Quota HTTP request aborted'))
    }
    init.signal?.addEventListener('abort', onAbort, { once: true })

    const cleanup = () => {
      clearTimeout(timer)
      init.signal?.removeEventListener('abort', onAbort)
    }
    const done = (err?: unknown, res?: Response) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) reject(err)
      else if (res) resolve(res)
    }

    if (target.protocol !== 'https:') {
      const reqHeaders: Record<string, string> = { ...init.headers, host: target.host }
      if (proxyAuth) reqHeaders['proxy-authorization'] = proxyAuth
      const req = httpRequest(
        {
          host: proxy.hostname,
          port: proxyPort,
          method: init.method,
          path: target.toString(),
          headers: reqHeaders,
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
          res.on('end', () => {
            const headers = new Headers()
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === 'string') headers.set(k, v)
              else if (Array.isArray(v)) headers.set(k, v.join(', '))
            }
            done(undefined, new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500, headers }))
          })
          res.on('error', (err) => done(err))
        },
      )
      req.on('error', (err) => done(err))
      if (init.body) req.write(init.body)
      req.end()
      return
    }

    const connectHeaders: Record<string, string> = {
      Host: `${target.hostname}:${targetPort}`,
    }
    if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth

    const proxyRequester = proxy.protocol === 'https:' ? httpsRequest : httpRequest
    const connectReq = proxyRequester({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: connectHeaders,
    })

    connectReq.on('connect', (connectRes, socket) => {
      if (connectRes.statusCode !== 200) {
        socket.destroy()
        done(new Error(`Proxy CONNECT failed with HTTP ${connectRes.statusCode}`))
        return
      }
      const tlsSocket = tlsConnect({
        socket,
        servername: target.hostname,
      })
      tlsSocket.on('error', (err) => done(err))

      const req = httpsRequest(
        {
          host: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: init.method,
          headers: init.headers,
          createConnection: () => tlsSocket,
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
          res.on('end', () => {
            const headers = new Headers()
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === 'string') headers.set(k, v)
              else if (Array.isArray(v)) headers.set(k, v.join(', '))
            }
            done(undefined, new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500, headers }))
          })
          res.on('error', (err) => done(err))
        },
      )
      req.on('error', (err) => done(err))
      if (init.body) req.write(init.body)
      req.end()
    })
    connectReq.on('error', (err) => done(err))
    connectReq.end()
  })
}

export interface QuotaFetchOptions {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  proxySettings?: Partial<AcpProxySettings>
  fetchImpl?: typeof fetch
  /** When non-empty, validates both initial URL and redirect target hosts against this allowlist. */
  allowedHosts?: readonly string[]
  maxRedirects?: number
}

function isAllowedHost(urlString: string, allowedHosts: readonly string[]): boolean {
  try {
    const parsed = new URL(urlString)
    if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      return false
    }
    const hostname = parsed.hostname.toLowerCase()
    return allowedHosts.some((allowed) => {
      const target = allowed.toLowerCase()
      return hostname === target || hostname.endsWith(`.${target}`)
    })
  } catch {
    return false
  }
}

/**
 * Proxy- and redirect-safe HTTP helper used by quota probes.
 */
export async function quotaFetch(url: string, options: QuotaFetchOptions = {}): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 8000
  const maxRedirects = options.maxRedirects ?? 3
  const method = options.method ?? 'GET'
  const headers = normalizeHeaders(options.headers)
  let currentUrl = url

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (options.allowedHosts && options.allowedHosts.length > 0 && !isAllowedHost(currentUrl, options.allowedHosts)) {
      throw new Error(`Blocked quota request to untrusted host: ${currentUrl}`)
    }

    const proxyUrl = !options.fetchImpl
      ? resolveQuotaProxyUrl(options.env ?? process.env, options.proxySettings, currentUrl)
      : null

    let response: Response
    if (proxyUrl && (proxyUrl.startsWith('http://') || proxyUrl.startsWith('https://'))) {
      response = await fetchViaHttpProxy(currentUrl, proxyUrl, {
        method,
        headers,
        body: options.body,
        timeoutMs,
        signal: options.signal,
      })
    } else {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      const onExternalAbort = () => controller.abort()
      options.signal?.addEventListener('abort', onExternalAbort, { once: true })
      const impl = options.fetchImpl ?? fetch
      try {
        response = await impl(currentUrl, {
          method,
          headers,
          body: options.body,
          signal: controller.signal,
          redirect: 'manual',
        })
      } finally {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onExternalAbort)
      }
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) return response
      currentUrl = new URL(location, currentUrl).toString()
      continue
    }
    return response
  }

  throw new Error('Quota request exceeded redirect limit')
}

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | null {
  if (!headerValue?.trim()) return null
  const trimmed = headerValue.trim()
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : null
  }
  const timestamp = Date.parse(trimmed)
  if (!Number.isFinite(timestamp)) return null
  return Math.max(0, timestamp - nowMs)
}

export function parseCliVersion(raw: string): [number, number, number] | null {
  const match = raw.match(/(\d+)\.(\d+)\.(\d+)/)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function compareSemver(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

export function computeQuotaWindowStatus(
  windows: readonly AcpQuotaLimitWindow[],
  fallbackStatus: AcpQuotaStatus = 'ok',
): AcpQuotaStatus {
  if (windows.length === 0) return fallbackStatus
  let hasWarning = false
  for (const win of windows) {
    const left =
      typeof win.percentLeft === 'number' && Number.isFinite(win.percentLeft)
        ? win.percentLeft
        : typeof win.usedPercent === 'number' && Number.isFinite(win.usedPercent)
          ? 100 - win.usedPercent
          : 100
    if (left <= 0) return 'exhausted'
    if (left <= 20) hasWarning = true
  }
  return hasWarning ? 'warning' : 'ok'
}

/**
 * Returns true when `rawUrl` parses to a non-empty HTTP(S) URL whose host does
 * not belong to `officialHosts` (or any subdomain of them).
 */
export function isThirdPartyBaseUrl(
  rawUrl: string | undefined,
  officialHosts: readonly string[],
): boolean {
  const trimmed = rawUrl?.trim()
  if (!trimmed) return false
  try {
    const hostname = new URL(trimmed).hostname.toLowerCase()
    if (!hostname) return false
    return !officialHosts.some((official) => {
      const target = official.toLowerCase()
      return hostname === target || hostname.endsWith(`.${target}`)
    })
  } catch {
    return false
  }
}

export interface ExecCliTextOptions {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  signal?: AbortSignal
  maxBytes?: number
  cwd?: string
}

export interface ExecCliTextResult {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  aborted: boolean
  error?: unknown
}

/**
 * Spawns a short-lived read-only CLI command cleanly without a shell wrapper.
 */
export async function execCliText(
  command: string,
  args: readonly string[],
  options: ExecCliTextOptions = {},
): Promise<ExecCliTextResult> {
  const timeoutMs = options.timeoutMs ?? 20_000
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_OUTPUT_BYTES

  return await new Promise<ExecCliTextResult>((resolve) => {
    let stdout = ''
    let stderr = ''
    let totalBytes = 0
    let timedOut = false
    let aborted = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (exitCode: number | null, error?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve({ stdout, stderr, exitCode, timedOut, aborted, error })
    }

    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: options.env ?? process.env,
      cwd: options.cwd,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(command),
      windowsHide: true,
    })

    const terminate = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore ESRCH.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore ESRCH.
        }
      }, 1500)
    }

    const onAbort = () => {
      aborted = true
      terminate()
    }
    if (options.signal?.aborted) {
      aborted = true
      terminate()
    } else {
      options.signal?.addEventListener('abort', onAbort, { once: true })
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      terminate()
    }, timeoutMs)

    const appendChunk = (target: 'stdout' | 'stderr', chunk: Buffer) => {
      const remaining = maxBytes - totalBytes
      if (remaining <= 0) return
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      totalBytes += slice.length
      if (target === 'stdout') stdout += slice.toString('utf8')
      else stderr += slice.toString('utf8')
    }

    child.stdout?.on('data', (chunk: Buffer) => appendChunk('stdout', chunk))
    child.stderr?.on('data', (chunk: Buffer) => appendChunk('stderr', chunk))
    child.on('error', (error) => finish(null, error))
    child.on('close', (code) => finish(code))
  })
}
