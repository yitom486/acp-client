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
  accountEmail?: string
  organization?: string
}

function readDbCredentials(dbPath: string): ParsedDbCredentials {
  const db = openSqliteReadonly(dbPath)
  if (!db) {
    return { hasAnyCredential: false, hasGoCredential: false, goCredential: null }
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

    let accountEmail: string | undefined
    let organization: string | undefined
    let keyCredential: OpencodeGoCredential | null = null
    let oauthCredential: OpencodeGoCredential | null = null
    let hasAnyCredential = false

    for (const row of rows) {
      const integrationId = typeof row.integration_id === 'string' ? row.integration_id.trim() : ''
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
        if ((integrationId === 'opencode-go' || integrationId === 'opencode') && !keyCredential) {
          keyCredential = {
            source: 'sqlite-key',
            token: parsed.key.trim(),
            ...(orgId ? { workspaceId: orgId } : {}),
            ...(email ? { accountEmail: email } : {}),
            ...(orgName ? { organization: orgName } : {}),
          }
        }
      } else if (credType === 'oauth' && typeof parsed.access === 'string' && parsed.access.trim()) {
        hasAnyCredential = true
        if ((integrationId === 'opencode' || integrationId === 'opencode-go') && !oauthCredential) {
          const expiresAtMs = typeof parsed.expires === 'number' && Number.isFinite(parsed.expires) ? parsed.expires : undefined
          oauthCredential = {
            source: 'sqlite-oauth',
            token: parsed.access.trim(),
            ...(orgId ? { workspaceId: orgId } : {}),
            ...(email ? { accountEmail: email } : {}),
            ...(orgName ? { organization: orgName } : {}),
            ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
          }
        }
      } else if (typeof parsed.token === 'string' && parsed.token.trim()) {
        hasAnyCredential = true
      }
    }

    // Prefer explicit opencode-go key, then active opencode OAuth session.
    const goCredential = keyCredential ?? oauthCredential
    return {
      hasAnyCredential,
      hasGoCredential: goCredential !== null,
      goCredential,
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

function readAuthJsonGoCredential(authPath: string): {
  hasAnyCredential: boolean
  goCredential: OpencodeGoCredential | null
} {
  try {
    const raw = readFileSync(authPath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { hasAnyCredential: false, goCredential: null }
    }
    const obj = parsed as Record<string, unknown>
    const hasAnyCredential = Object.keys(obj).length > 0

    const readEntry = (key: string): OpencodeGoCredential | null => {
      const entry = obj[key]
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
      const rec = entry as Record<string, unknown>
      if (rec.type === 'api' && typeof rec.key === 'string' && rec.key.trim()) {
        return { source: 'auth-json', token: rec.key.trim() }
      }
      if (rec.type === 'oauth' && typeof rec.access === 'string' && rec.access.trim()) {
        const expiresAtMs = typeof rec.expires === 'number' && Number.isFinite(rec.expires) ? rec.expires : undefined
        return {
          source: 'auth-json',
          token: rec.access.trim(),
          ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        }
      }
      return null
    }

    const goCredential = readEntry('opencode-go') ?? readEntry('opencode')
    return { hasAnyCredential, goCredential }
  } catch {
    return { hasAnyCredential: false, goCredential: null }
  }
}

export function resolveOpencodeGoCredential(options?: OpencodeAuthProbeOptions): OpencodeGoCredential | null {
  const env = options?.env ?? process.env
  const envGoKey = env.OPENCODE_GO_API_KEY?.trim() || env.OPENCODE_API_KEY?.trim()

  for (const dbPath of resolveOpencodeDbCandidates(options)) {
    if (!existsSync(dbPath)) continue
    const dbCreds = readDbCredentials(dbPath)
    if (dbCreds.goCredential) return dbCreds.goCredential
  }

  for (const authPath of resolveOpencodeAuthCandidates(options)) {
    if (!existsSync(authPath)) continue
    const fileCreds = readAuthJsonGoCredential(authPath)
    if (fileCreds.goCredential) return fileCreds.goCredential
  }

  if (envGoKey) {
    return { source: 'env', token: envGoKey }
  }
  return null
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
    const parsed = readAuthJsonGoCredential(candidate)
    if (parsed.hasAnyCredential) authJsonHasCreds = true
    if (parsed.goCredential) authJsonHasGo = true
    break
  }

  let dbPath: string | null = null
  let hasDbFile = false
  let dbCreds: ParsedDbCredentials = { hasAnyCredential: false, hasGoCredential: false, goCredential: null }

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
