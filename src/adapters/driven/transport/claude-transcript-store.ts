import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'

export interface ClaudeDiskSessionSummary {
  sessionId: string
  cwd: string
  title: string | null
  updatedAt: string | null
}

export interface ClaudeTranscriptReplayItem {
  role: 'user' | 'agent'
  text: string
}

export interface ClaudeTranscriptLookupOptions {
  cwd: string
  claudeConfigDir?: string
  env?: NodeJS.ProcessEnv
  home?: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** Claude Code encodes a project directory path by replacing non-alphanumeric chars with `-`. */
export function encodeClaudeProjectDir(cwd: string): string {
  return resolve(cwd).replace(/[^A-Za-z0-9-]/g, '-')
}

export function resolveClaudeProjectsRoot(options?: {
  claudeConfigDir?: string
  env?: NodeJS.ProcessEnv
  home?: string
}): string {
  const env = options?.env ?? process.env
  const configDir = options?.claudeConfigDir?.trim() || env.CLAUDE_CONFIG_DIR?.trim()
  if (configDir) return join(configDir, 'projects')
  const home = options?.home ?? homedir()
  return join(home, '.claude', 'projects')
}

function isSafeSessionId(sessionId: string): boolean {
  if (!sessionId || sessionId.length > 200) return false
  if (sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('..')) return false
  return basename(sessionId) === sessionId
}

function extractMessageText(message: Record<string, unknown> | undefined): string {
  if (!message) return ''
  if (typeof message.content === 'string') return message.content.trim()
  if (!Array.isArray(message.content)) return ''
  const parts: string[] = []
  for (const block of message.content) {
    const rec = asRecord(block)
    if (rec?.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
      parts.push(rec.text.trim())
    }
  }
  return parts.join('\n')
}

function extractFirstTitleFromJsonl(filePath: string): { title: string | null; cwd?: string } {
  try {
    const raw = readFileSync(filePath, 'utf8')
    let title: string | null = null
    let cwd: string | undefined
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let parsed: Record<string, unknown> | undefined
      try {
        parsed = asRecord(JSON.parse(trimmed))
      } catch {
        continue
      }
      if (!parsed) continue
      if (!cwd && typeof parsed.cwd === 'string' && parsed.cwd.trim()) {
        cwd = parsed.cwd.trim()
      }
      if (parsed.type === 'summary' && typeof parsed.summary === 'string' && parsed.summary.trim()) {
        title = parsed.summary.trim().slice(0, 120)
      }
      if (!title && parsed.type === 'user') {
        const text = extractMessageText(asRecord(parsed.message))
        if (text) title = text.split('\n')[0]!.slice(0, 120)
      }
      if (title && cwd) break
    }
    return { title, cwd }
  } catch {
    return { title: null }
  }
}

export function resolveClaudeTranscriptFilePath(
  sessionId: string,
  options: ClaudeTranscriptLookupOptions,
): string | null {
  if (!isSafeSessionId(sessionId)) return null
  const projectsRoot = resolveClaudeProjectsRoot(options)
  const projectDir = join(projectsRoot, encodeClaudeProjectDir(options.cwd))
  const candidate = resolve(projectDir, `${sessionId}.jsonl`)
  const expectedPrefix = `${resolve(projectDir)}${sep}`
  if (!candidate.startsWith(expectedPrefix)) return null
  if (existsSync(candidate)) return candidate
  return null
}

/** List persisted Claude Code CLI JSONL sessions for the given workspace cwd (newest first). */
export function listClaudeDiskSessions(
  options: ClaudeTranscriptLookupOptions & { limit?: number },
): ClaudeDiskSessionSummary[] {
  const projectsRoot = resolveClaudeProjectsRoot(options)
  const projectDir = join(projectsRoot, encodeClaudeProjectDir(options.cwd))
  if (!existsSync(projectDir)) return []

  let entries: string[]
  try {
    entries = readdirSync(projectDir).filter((name) => name.endsWith('.jsonl'))
  } catch {
    return []
  }

  const rows: Array<ClaudeDiskSessionSummary & { mtimeMs: number }> = []
  for (const name of entries) {
    const sessionId = name.slice(0, -'.jsonl'.length)
    if (!isSafeSessionId(sessionId)) continue
    const fullPath = join(projectDir, name)
    let mtimeMs = 0
    try {
      const st = statSync(fullPath)
      if (!st.isFile() || st.size === 0) continue
      mtimeMs = st.mtimeMs
    } catch {
      continue
    }
    const { title, cwd } = extractFirstTitleFromJsonl(fullPath)
    rows.push({
      sessionId,
      cwd: cwd ?? options.cwd,
      title,
      updatedAt: mtimeMs > 0 ? new Date(mtimeMs).toISOString() : null,
      mtimeMs,
    })
  }

  rows.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const limit = typeof options.limit === 'number' && options.limit > 0 ? Math.floor(options.limit) : 100
  return rows.slice(0, limit).map(({ mtimeMs: _m, ...summary }) => summary)
}

/** Read user & assistant text turns from a Claude Code JSONL transcript for `session/load` replay. */
export function readClaudeTranscriptMessages(
  sessionId: string,
  options: ClaudeTranscriptLookupOptions,
): ClaudeTranscriptReplayItem[] {
  const filePath = resolveClaudeTranscriptFilePath(sessionId, options)
  if (!filePath) return []
  try {
    const raw = readFileSync(filePath, 'utf8')
    const out: ClaudeTranscriptReplayItem[] = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let parsed: Record<string, unknown> | undefined
      try {
        parsed = asRecord(JSON.parse(trimmed))
      } catch {
        continue
      }
      if (!parsed || parsed.isMeta === true) continue
      if (parsed.type === 'user') {
        const text = extractMessageText(asRecord(parsed.message))
        if (text) out.push({ role: 'user', text })
      } else if (parsed.type === 'assistant') {
        const text = extractMessageText(asRecord(parsed.message))
        if (text) out.push({ role: 'agent', text })
      }
    }
    return out
  } catch {
    return []
  }
}

/** Delete a persisted Claude Code JSONL transcript safely within the workspace's project directory. */
export function deleteClaudeDiskSession(
  sessionId: string,
  options: ClaudeTranscriptLookupOptions,
): boolean {
  const filePath = resolveClaudeTranscriptFilePath(sessionId, options)
  if (!filePath) return false
  try {
    unlinkSync(filePath)
    return true
  } catch {
    return false
  }
}
