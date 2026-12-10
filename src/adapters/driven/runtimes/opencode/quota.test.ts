import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { probeRuntimeQuota } from '../../registry/runtime-quota'
import { parseOpencodeGoUsageResponse, probeOpencodeQuota } from './quota'

const NODE_SQLITE_SPEC = 'node:' + 'sqlite'
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function canOpenNodeSqlite(): boolean {
  try {
    const mod = createRequire(import.meta.url)(NODE_SQLITE_SPEC) as { DatabaseSync?: unknown }
    return typeof mod?.DatabaseSync === 'function'
  } catch {
    return false
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('opencode quota probe (OpenCode 2.x SQLite + Go Usage API)', () => {
  it('parses rolling/weekly/monthly usage into primary/secondary/extraWindows', () => {
    const quota = parseOpencodeGoUsageResponse(
      {
        usage: {
          rolling: { status: 'ok', percent: 8, resetsAt: '2026-12-04T04:58:27.000Z' },
          weekly: { status: 'ok', percent: 64, resetsAt: '2026-12-07T00:00:00.000Z' },
          monthly: { status: 'ok', percent: 66, resetsAt: '2026-12-08T12:51:49.000Z' },
        },
      },
      {
        runtimeId: 'opencode',
        updatedAt: 1700000000000,
        credential: {
          source: 'sqlite-oauth',
          accountEmail: 'user@example.com',
          organization: 'Default',
        },
      },
    )

    expect(quota).not.toBeNull()
    expect(quota?.status).toBe('ok')
    expect(quota?.provider).toBe('OpenCode Go')
    expect(quota?.account?.email).toBe('user@example.com')
    expect(quota?.account?.name).toBe('Default')
    expect(quota?.primaryWindow?.percentLeft).toBe(92)
    expect(quota?.primaryWindow?.windowDurationMins).toBe(300)
    expect(quota?.secondaryWindow?.percentLeft).toBe(36)
    expect(quota?.secondaryWindow?.windowDurationMins).toBe(10_080)
    expect(quota?.extraWindows).toHaveLength(1)
    expect(quota?.extraWindows?.[0].label).toBe('Monthly limit')
    expect(quota?.extraWindows?.[0].percentLeft).toBe(34)
    expect(quota?.extraWindows?.[0].windowDurationMins).toBe(43_200)
  })

  it.skipIf(!canOpenNodeSqlite())(
    'reads OpenCode 2.x SQLite credential and sends workspace header to Go API',
    async () => {
      const xdg = makeTempDir('opencode-sqlite-')
      const dataDir = join(xdg, 'opencode')
      mkdirSync(dataDir, { recursive: true })
      const dbPath = join(dataDir, 'opencode.db')

      const { DatabaseSync } = createRequire(import.meta.url)(NODE_SQLITE_SPEC) as {
        DatabaseSync: new (path: string) => { exec: (sql: string) => void; close: () => void }
      }
      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE credential (
          id TEXT PRIMARY KEY,
          integration_id TEXT,
          label TEXT NOT NULL,
          value TEXT NOT NULL,
          active INTEGER,
          time_updated INTEGER NOT NULL
        );
      `)
      const credValue = JSON.stringify({
        type: 'oauth',
        access: 'oc_access_test_token',
        expires: Date.now() + 3_600_000,
        metadata: {
          email: 'sqlite@example.com',
          orgName: 'Team Workspace',
          orgID: 'wrk_test_123',
        },
      }).replace(/'/g, "''")
      db.exec(
        `INSERT INTO credential (id, integration_id, label, value, active, time_updated)
         VALUES ('cred_1', 'opencode', 'Default', '${credValue}', 1, 100);`,
      )
      db.close()

      let capturedAuth = ''
      let capturedWorkspace = ''
      const fetchImpl: typeof fetch = async (_url, init) => {
        const headers = new Headers(init?.headers)
        capturedAuth = headers.get('authorization') ?? ''
        capturedWorkspace = headers.get('x-opencode-workspace') ?? ''
        return new Response(
          JSON.stringify({
            usage: {
              rolling: { status: 'ok', percent: 25, resetsAt: '2026-12-04T10:00:00.000Z' },
              weekly: { status: 'warning', percent: 85, resetsAt: '2026-12-07T00:00:00.000Z' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      const quota = await probeOpencodeQuota({
        runtimeId: 'opencode-v2',
        platform: 'linux',
        env: { XDG_DATA_HOME: xdg },
        home: makeTempDir('opencode-home-empty-'),
        fetchImpl,
      })

      expect(capturedAuth).toBe('Bearer oc_access_test_token')
      expect(capturedWorkspace).toBe('wrk_test_123')
      expect(quota?.runtimeId).toBe('opencode-v2')
      expect(quota?.status).toBe('warning')
      expect(quota?.primaryWindow?.percentLeft).toBe(75)
      expect(quota?.secondaryWindow?.percentLeft).toBe(15)
    },
  )

  it('supports 1.x auth.json and returns unauthorized on HTTP 401 or unavailable when empty', async () => {
    const xdg = makeTempDir('opencode-authjson-')
    const dataDir = join(xdg, 'opencode')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(
      join(dataDir, 'auth.json'),
      JSON.stringify({ 'opencode-go': { type: 'api', key: 'go-key-123' } }),
      'utf8',
    )

    const unauthorized = await probeOpencodeQuota({
      runtimeId: 'opencode',
      platform: 'linux',
      env: { XDG_DATA_HOME: xdg },
      home: makeTempDir('opencode-home-empty2-'),
      fetchImpl: async () => new Response(null, { status: 401 }),
    })
    expect(unauthorized?.status).toBe('unauthorized')

    const emptyXdg = makeTempDir('opencode-empty-xdg-')
    const emptyHome = makeTempDir('opencode-empty-home-')
    const unavailable = await probeRuntimeQuota('opencode', {
      platform: 'linux',
      env: { XDG_DATA_HOME: emptyXdg, PATH: '' },
      home: emptyHome,
    })
    expect(unavailable?.status).toBe('unavailable')
  })

  it.skipIf(!canOpenNodeSqlite())(
    'prefers active OAuth over stored Go API key and falls back across candidates on HTTP 401',
    async () => {
      const xdg = makeTempDir('opencode-multi-cred-')
      const dataDir = join(xdg, 'opencode')
      mkdirSync(dataDir, { recursive: true })
      const dbPath = join(dataDir, 'opencode.db')

      const { DatabaseSync } = createRequire(import.meta.url)(NODE_SQLITE_SPEC) as {
        DatabaseSync: new (path: string) => { exec: (sql: string) => void; close: () => void }
      }
      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE credential (
          id TEXT PRIMARY KEY,
          integration_id TEXT,
          label TEXT NOT NULL,
          value TEXT NOT NULL,
          active INTEGER,
          time_updated INTEGER NOT NULL
        );
      `)
      const apiKeyValue = JSON.stringify({
        type: 'key',
        key: 'sk-go-key-only',
      }).replace(/'/g, "''")
      const oauthValue = JSON.stringify({
        type: 'oauth',
        access: 'oc_console_oauth_token',
        expires: Date.now() + 3_600_000,
        metadata: {
          email: 'win@example.com',
          orgName: 'Default',
          orgID: 'wrk_win_1',
        },
      }).replace(/'/g, "''")
      db.exec(
        `INSERT INTO credential (id, integration_id, label, value, active, time_updated)
         VALUES
           ('cred_key', 'opencode-go', 'API key', '${apiKeyValue}', 1, 200),
           ('cred_oauth', 'opencode', 'Default', '${oauthValue}', 1, 100);`,
      )
      db.close()

      // Case 1: active OAuth is tried first and succeeds immediately without failing on Go API key
      const seenAuth1: string[] = []
      const quota1 = await probeOpencodeQuota({
        runtimeId: 'opencode',
        platform: 'linux',
        env: { XDG_DATA_HOME: xdg },
        home: makeTempDir('opencode-home-empty3-'),
        fetchImpl: async (_url, init) => {
          const auth = new Headers(init?.headers).get('authorization') ?? ''
          seenAuth1.push(auth)
          if (auth === 'Bearer oc_console_oauth_token') {
            return new Response(
              JSON.stringify({
                usage: {
                  rolling: { status: 'ok', percent: 10, resetsAt: '2026-12-10T20:00:00.000Z' },
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          }
          return new Response(null, { status: 401 })
        },
      })
      expect(seenAuth1).toEqual(['Bearer oc_console_oauth_token'])
      expect(quota1?.status).toBe('ok')
      expect(quota1?.primaryWindow?.percentLeft).toBe(90)

      // Case 2: if OAuth returns 401, automatically falls back to stored API key candidate
      const seenAuth2: string[] = []
      const quota2 = await probeOpencodeQuota({
        runtimeId: 'opencode',
        platform: 'linux',
        env: { XDG_DATA_HOME: xdg },
        home: makeTempDir('opencode-home-empty4-'),
        fetchImpl: async (_url, init) => {
          const auth = new Headers(init?.headers).get('authorization') ?? ''
          seenAuth2.push(auth)
          if (auth === 'Bearer sk-go-key-only') {
            return new Response(
              JSON.stringify({
                usage: {
                  rolling: { status: 'ok', percent: 35, resetsAt: '2026-12-10T20:00:00.000Z' },
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          }
          return new Response(null, { status: 401 })
        },
      })
      expect(seenAuth2).toEqual(['Bearer oc_console_oauth_token', 'Bearer sk-go-key-only'])
      expect(quota2?.status).toBe('ok')
      expect(quota2?.primaryWindow?.percentLeft).toBe(65)
    },
  )
})
