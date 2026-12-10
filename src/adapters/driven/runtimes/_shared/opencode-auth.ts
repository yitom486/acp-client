import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export interface OpencodeAuthProbe {
  looksLoggedIn: boolean
  hasHomeDir: boolean
  hasAuthFile: boolean
  hasDbFile: boolean
  authPath: string | null
  dbPath: string | null
  hasApiKeyEnv: boolean
  homeDir: string
  hasGoCredential: boolean
  accountEmail?: string
  organization?: string
}

export interface OpencodeGoCredential {
  source: 'sqlite-oauth' | 'sqlite-key' | 'auth-json' | 'env'
  token: string
  workspaceId?: string
  accountEmail?: string
  organization?: string
  expiresAtMs?: number
}

export interface OpencodeAuthProbeOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
}

export type OpencodePathOverrides = OpencodeAuthProbeOptions

const OPENCODE_API_KEY_ENV_NAMES = [
  'OPENCODE_API_KEY',
  'OPENCODE_GO_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'DEEPSEEK_API_KEY',
] as const

interface SqliteDbHandle {
  prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] }
  close: () => void
}

const NODE_SQLITE_SPEC = 'node:' + 'sqlite'

function openSqliteReadonly(dbPath: string): SqliteDbHandle | null {
  try {
    const req = createRequire(import.meta.url)
    const mod = req(NODE_SQLITE_SPEC) as {
      DatabaseSync?: new (path: string, opts: { readOnly?: boolean }) => SqliteDbHandle
    }
    if (typeof mod?.DatabaseSync !== 'function') return null
    return new mod.DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return null
  }
}

export function resolveOpencodeDataDirs(options?: OpencodeAuthProbeOptions): string[] {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const home =
    options?.home?.trim() ||
    (platform === 'win32'
      ? env.USERPROFILE?.trim() || env.HOME?.trim() || homedir()
      : env.HOME?.trim() || homedir())

  const dirs: string[] = []
  const xdg = env.XDG_DATA_HOME?.trim()
  if (xdg) dirs.push(join(xdg, 'opencode'))

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim()
    const userProfile = env.USERPROFILE?.trim() || home
    if (localAppData) dirs.push(join(localAppData, 'opencode'))
    if (userProfile) dirs.push(join(userProfile, '.local', 'share', 'opencode'))
  } else if (platform === 'darwin') {
    dirs.push(join(home, '.local', 'share', 'opencode'))
    dirs.push(join(home, 'Library', 'Application Support', 'opencode'))
  } else {
    dirs.push(join(home, '.local', 'share', 'opencode'))
  }

  return Array.from(new Set(dirs))
}

export function resolveOpencodeAuthCandidates(options?: OpencodeAuthProbeOptions): string[] {
  return resolveOpencodeDataDirs(options).map((dir) => join(dir, 'auth.json'))
}

export function resolveOpencodeAuthFile(options?: OpencodeAuthProbeOptions): string {
  return resolveOpencodeAuthCandidates(options)[0] ?? join(homedir(), '.local', 'share', 'opencode', 'auth.json')
}

export function isValidOpencodeAuthFile(authFile: string): boolean {
  try {
    if (!authFile || !existsSync(authFile)) return false
    const raw = readFileSync(authFile, 'utf8').trim()
    if (!raw) return false
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    return Object.keys(parsed).length > 0
  } catch {
    return false
  }
}

export function resolveOpencodeDbCandidates(options?: OpencodeAuthProbeOptions): string[] {
  return resolveOpencodeDataDirs(options).map((dir) => join(dir, 'opencode.db'))
}

interface ParsedDbCredentials {
  hasAnyCredential: boolean
  hasGoCredential: boolean
  goCredential: OpencodeGoCredential | null
  goCredentials: OpencodeGoCredential[]
  accountEmail?: string
  organization?: string
}

function isCredentialExpired(expiresAtMs: number | undefined, nowMs: number): boolean {
  return typeof expiresAtMs === 'number' && expiresAtMs > 0 && expiresAtMs <= nowMs
}

function deduplicateCredentials(credentials: readonly OpencodeGoCredential[]): OpencodeGoCredential[] {
  const seen = new Set<string>()
  const unique: OpencodeGoCredential[] = []
  for (const cred of credentials) {
    const key = `${cred.token}\0${cred.workspaceId ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(cred)
  }
  return unique
}

function readDbCredentials(dbPath: string): ParsedDbCredentials {
  const db = openSqliteReadonly(dbPath)
  if (!db) {
    return { hasAnyCredential: false, hasGoCredential: false, goCredential: null, goCredentials: [] }
  }
  try {
    let rows: Array<{ integration_id?: unknown; active?: unknown; value?: unknown }> = []
    try {
      rows = db
        .prepare('SELECT integration_id, active, value FROM credential ORDER BY active DESC, time_updated DESC')
        .all() as Array<{ integration_id?: unknown; active?: unknown; value?: unknown }>
    } catch {
      rows = []
    }

    const nowMs = Date.now()
    let accountEmail: string | undefined
    let organization: string | undefined
    const activeValidOauth: OpencodeGoCredential[] = []
    const activeGoKeys: OpencodeGoCredential[] = []
    const activeOpencodeKeys: OpencodeGoCredential[] = []
    const activeExpiredOauth: OpencodeGoCredential[] = []
    const inactiveCreds: OpencodeGoCredential[] = []
    let hasAnyCredential = false

    for (const row of rows) {
      const integrationId = typeof row.integration_id === 'string' ? row.integration_id.trim() : ''
      const isActive = row.active === 1 || row.active === true
      const rawValue = typeof row.value === 'string' ? row.value : ''
      if (!rawValue) continue
      let parsed: Record<string, unknown> | null = null
      try {
        const candidate = JSON.parse(rawValue)
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          parsed = candidate as Record<string, unknown>
        }
      } catch {
        parsed = null
      }
      if (!parsed) continue

      const credType = typeof parsed.type === 'string' ? parsed.type : ''
      const metadata =
        parsed.metadata && typeof parsed.metadata === 'object' && !Array.isArray(parsed.metadata)
          ? (parsed.metadata as Record<string, unknown>)
          : null
      const email = typeof metadata?.email === 'string' && metadata.email.trim() ? metadata.email.trim() : undefined
      const orgName =
        typeof metadata?.orgName === 'string' && metadata.orgName.trim() ? metadata.orgName.trim() : undefined
      const orgId = typeof metadata?.orgID === 'string' && metadata.orgID.trim() ? metadata.orgID.trim() : undefined

      if (!accountEmail && email) accountEmail = email
      if (!organization && orgName) organization = orgName

      if (credType === 'key' && typeof parsed.key === 'string' && parsed.key.trim()) {
        hasAnyCredential = true
        if (integrationId === 'opencode-go' || integrationId === 'opencode') {
          const cred: OpencodeGoCredential = {
            source: 'sqlite-key',
            token: parsed.key.trim(),
            ...(orgId ? { workspaceId: orgId } : {}),
            ...(email ? { accountEmail: email } : {}),
            ...(orgName ? { organization: orgName } : {}),
          }
          if (!isActive) inactiveCreds.push(cred)
          else if (integrationId === 'opencode-go') activeGoKeys.push(cred)
          else activeOpencodeKeys.push(cred)
        }
      } else if (credType === 'oauth' && typeof parsed.access === 'string' && parsed.access.trim()) {
        hasAnyCredential = true
        if (integrationId === 'opencode' || integrationId === 'opencode-go') {
          const expiresAtMs = typeof parsed.expires === 'number' && Number.isFinite(parsed.expires) ? parsed.expires : undefined
          const cred: OpencodeGoCredential = {
            source: 'sqlite-oauth',
            token: parsed.access.trim(),
            ...(orgId ? { workspaceId: orgId } : {}),
            ...(email ? { accountEmail: email } : {}),
            ...(orgName ? { organization: orgName } : {}),
            ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
          }
          if (!isActive) inactiveCreds.push(cred)
          else if (isCredentialExpired(expiresAtMs, nowMs)) activeExpiredOauth.push(cred)
          else activeValidOauth.push(cred)
        }
      } else if (typeof parsed.token === 'string' && parsed.token.trim()) {
        hasAnyCredential = true
      }
    }

    // Prefer active OpenCode Console OAuth session (verified with /zen/go/v1/usage),
    // then active API keys, then expired/inactive credentials as fallback candidates.
    const goCredentials = deduplicateCredentials([
      ...activeValidOauth,
      ...activeGoKeys,
      ...activeOpencodeKeys,
      ...activeExpiredOauth,
      ...inactiveCreds,
    ])
    const goCredential = goCredentials[0] ?? null
    return {
      hasAnyCredential,
      hasGoCredential: goCredential !== null,
      goCredential,
      goCredentials,
      accountEmail,
      organization,
    }
  } finally {
    try {
      db.close()
    } catch {
      // Ignore close failures on read-only DB.
    }
  }
}

function readAuthJsonGoCredentials(authPath: string): {
  hasAnyCredential: boolean
  goCredential: OpencodeGoCredential | null
  goCredentials: OpencodeGoCredential[]
} {
  try {
    const raw = readFileSync(authPath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { hasAnyCredential: false, goCredential: null, goCredentials: [] }
    }
    const obj = parsed as Record<string, unknown>
    const hasAnyCredential = Object.keys(obj).length > 0

    const readEntry = (key: string): { cred: OpencodeGoCredential; isOauth: boolean } | null => {
      const entry = obj[key]
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
      const rec = entry as Record<string, unknown>
      if (rec.type === 'api' && typeof rec.key === 'string' && rec.key.trim()) {
        return { cred: { source: 'auth-json', token: rec.key.trim() }, isOauth: false }
      }
      if (rec.type === 'oauth' && typeof rec.access === 'string' && rec.access.trim()) {
        const expiresAtMs = typeof rec.expires === 'number' && Number.isFinite(rec.expires) ? rec.expires : undefined
        return {
          cred: {
            source: 'auth-json',
            token: rec.access.trim(),
            ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
          },
          isOauth: true,
        }
      }
      return null
    }

    const nowMs = Date.now()
    const rawEntries = [readEntry('opencode'), readEntry('opencode-go')].filter(
      (entry): entry is { cred: OpencodeGoCredential; isOauth: boolean } => entry !== null,
    )
    const oauthValid = rawEntries.filter((e) => e.isOauth && !isCredentialExpired(e.cred.expiresAtMs, nowMs)).map((e) => e.cred)
    const apiKeys = rawEntries.filter((e) => !e.isOauth).map((e) => e.cred)
    const oauthExpired = rawEntries.filter((e) => e.isOauth && isCredentialExpired(e.cred.expiresAtMs, nowMs)).map((e) => e.cred)
    const goCredentials = deduplicateCredentials([...oauthValid, ...apiKeys, ...oauthExpired])
    return { hasAnyCredential, goCredential: goCredentials[0] ?? null, goCredentials }
  } catch {
    return { hasAnyCredential: false, goCredential: null, goCredentials: [] }
  }
}

export function resolveOpencodeGoCredentials(options?: OpencodeAuthProbeOptions): OpencodeGoCredential[] {
  const env = options?.env ?? process.env
  const candidates: OpencodeGoCredential[] = []

  for (const dbPath of resolveOpencodeDbCandidates(options)) {
    if (!existsSync(dbPath)) continue
    const dbCreds = readDbCredentials(dbPath)
    candidates.push(...dbCreds.goCredentials)
  }

  for (const authPath of resolveOpencodeAuthCandidates(options)) {
    if (!existsSync(authPath)) continue
    const fileCreds = readAuthJsonGoCredentials(authPath)
    candidates.push(...fileCreds.goCredentials)
  }

  const envGoKey = env.OPENCODE_GO_API_KEY?.trim()
  if (envGoKey) candidates.push({ source: 'env', token: envGoKey })
  const envOpencodeKey = env.OPENCODE_API_KEY?.trim()
  if (envOpencodeKey) candidates.push({ source: 'env', token: envOpencodeKey })

  return deduplicateCredentials(candidates)
}

export function resolveOpencodeGoCredential(options?: OpencodeAuthProbeOptions): OpencodeGoCredential | null {
  return resolveOpencodeGoCredentials(options)[0] ?? null
}

export function probeOpencodeAuth(options?: OpencodeAuthProbeOptions): OpencodeAuthProbe {
  const env = options?.env ?? process.env
  const authCandidates = resolveOpencodeAuthCandidates(options)
  const dbCandidates = resolveOpencodeDbCandidates(options)

  let authPath: string | null = null
  let hasAuthFile = false
  let authJsonHasCreds = false
  let authJsonHasGo = false

  for (const candidate of authCandidates) {
    if (!existsSync(candidate)) continue
    authPath = candidate
    hasAuthFile = true
    const parsed = readAuthJsonGoCredentials(candidate)
    if (parsed.hasAnyCredential) authJsonHasCreds = true
    if (parsed.goCredential) authJsonHasGo = true
    break
  }

  let dbPath: string | null = null
  let hasDbFile = false
  let dbCreds: ParsedDbCredentials = { hasAnyCredential: false, hasGoCredential: false, goCredential: null, goCredentials: [] }

  for (const candidate of dbCandidates) {
    if (!existsSync(candidate)) continue
    dbPath = candidate
    hasDbFile = true
    dbCreds = readDbCredentials(candidate)
    break
  }

  const hasApiKeyEnv = OPENCODE_API_KEY_ENV_NAMES.some((name) => Boolean(env[name]?.trim()))
  const envHasGo = Boolean(env.OPENCODE_GO_API_KEY?.trim() || env.OPENCODE_API_KEY?.trim())
  const homeDir = authPath
    ? dirname(authPath)
    : dbPath
      ? dirname(dbPath)
      : dirname(authCandidates[0] ?? 'auth.json')

  return {
    looksLoggedIn: dbCreds.hasAnyCredential || authJsonHasCreds || hasApiKeyEnv,
    hasHomeDir: existsSync(homeDir),
    hasAuthFile,
    hasDbFile,
    authPath,
    dbPath,
    hasApiKeyEnv,
    homeDir,
    hasGoCredential: dbCreds.hasGoCredential || authJsonHasGo || envHasGo,
    ...(dbCreds.accountEmail ? { accountEmail: dbCreds.accountEmail } : {}),
    ...(dbCreds.organization ? { organization: dbCreds.organization } : {}),
  }
}
