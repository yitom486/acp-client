export const OFFICIAL_ACP_REGISTRY_URL =
  'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'

export interface AcpRegistryBinaryTarget {
  archive: string
  cmd: string
  args?: string[]
  env?: Record<string, string>
  sha256?: string
}

export interface AcpRegistryPackageTarget {
  package: string
  args?: string[]
  env?: Record<string, string>
}

export interface AcpRegistryDistribution {
  binary?: Record<string, AcpRegistryBinaryTarget>
  npx?: AcpRegistryPackageTarget
  uvx?: AcpRegistryPackageTarget
}

export interface AcpRegistryAgent {
  id: string
  name: string
  version: string
  description?: string
  repository?: string
  website?: string
  icon?: string
  license?: string
  distribution: AcpRegistryDistribution
}

export interface AcpRegistryCatalogDocument {
  version: string
  agents: AcpRegistryAgent[]
}

export type SelectedRegistryDistribution =
  | { kind: 'binary'; targetKey: string; target: AcpRegistryBinaryTarget }
  | { kind: 'npx'; target: AcpRegistryPackageTarget }
  | { kind: 'uvx'; target: AcpRegistryPackageTarget }

const SHA256_RE = /^[a-fA-F0-9]{64}$/
const VERSION_RE = /^\d[0-9A-Za-z.+-]*$/

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parseStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((item): item is string => typeof item === 'string')
  return out.length === value.length ? out : undefined
}

function parseStringRecord(value: unknown): Record<string, string> | undefined {
  const rec = asRecord(value)
  if (!rec) return undefined
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(rec)) {
    if (typeof val === 'string') out[key] = val
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\/\S+$/i.test(value)
}

function parseBinaryTarget(raw: unknown): AcpRegistryBinaryTarget | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const archive = asNonEmptyString(rec.archive)
  const cmd = asNonEmptyString(rec.cmd)
  if (!archive || !cmd || !isHttpUrl(archive)) return null
  const shaRaw = asNonEmptyString(rec.sha256)
  if (shaRaw !== undefined && !SHA256_RE.test(shaRaw)) return null
  const args = parseStringArray(rec.args)
  const env = parseStringRecord(rec.env)
  return {
    archive,
    cmd,
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
    ...(shaRaw ? { sha256: shaRaw.toLowerCase() } : {}),
  }
}

function parsePackageTarget(raw: unknown): AcpRegistryPackageTarget | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const pkg = asNonEmptyString(rec.package)
  if (!pkg) return null
  const args = parseStringArray(rec.args)
  const env = parseStringRecord(rec.env)
  return {
    package: pkg,
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
  }
}

function parseRegistryAgent(raw: unknown): AcpRegistryAgent | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const id = asNonEmptyString(rec.id)
  const version = asNonEmptyString(rec.version)
  const distRec = asRecord(rec.distribution)
  if (!id || !version || !VERSION_RE.test(version) || !distRec) return null

  const distribution: AcpRegistryDistribution = {}
  const binaryRec = asRecord(distRec.binary)
  if (binaryRec) {
    const binaries: Record<string, AcpRegistryBinaryTarget> = {}
    for (const [targetKey, targetRaw] of Object.entries(binaryRec)) {
      const parsed = parseBinaryTarget(targetRaw)
      if (parsed) binaries[targetKey] = parsed
    }
    if (Object.keys(binaries).length > 0) distribution.binary = binaries
  }
  const npx = parsePackageTarget(distRec.npx)
  if (npx) distribution.npx = npx
  const uvx = parsePackageTarget(distRec.uvx)
  if (uvx) distribution.uvx = uvx

  if (!distribution.binary && !distribution.npx && !distribution.uvx) return null

  const name = asNonEmptyString(rec.name) ?? id
  const description = asNonEmptyString(rec.description)
  const repository = asNonEmptyString(rec.repository)
  const website = asNonEmptyString(rec.website)
  const icon = asNonEmptyString(rec.icon)
  const license = asNonEmptyString(rec.license)

  return {
    id,
    name,
    version,
    ...(description ? { description } : {}),
    ...(repository ? { repository } : {}),
    ...(website ? { website } : {}),
    ...(icon ? { icon } : {}),
    ...(license ? { license } : {}),
    distribution,
  }
}

/**
 * Parse an official ACP Registry document resiliently: each agent entry is
 * validated independently so a single malformed listing never hides the rest.
 */
export function parseAcpRegistryDocument(raw: unknown): AcpRegistryCatalogDocument {
  const rec = asRecord(raw)
  if (!rec || !Array.isArray(rec.agents)) {
    throw new Error('Invalid ACP Registry document: missing agents array')
  }
  const version = asNonEmptyString(rec.version) ?? '1.0.0'
  const agents: AcpRegistryAgent[] = []
  const seen = new Set<string>()
  for (const item of rec.agents) {
    const parsed = parseRegistryAgent(item)
    if (!parsed || seen.has(parsed.id)) continue
    seen.add(parsed.id)
    agents.push(parsed)
  }
  return { version, agents }
}

/**
 * Map runtime OS + architecture into the official ACP Registry target key,
 * e.g. `darwin-aarch64`, `linux-x86_64`, `linux-x86_64-musl`, `windows-x86_64`.
 */
export function resolveAcpRegistryTargetKey(
  platform: string,
  arch: string,
  options?: { musl?: boolean },
): string | null {
  const cpu = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : null
  const os =
    platform === 'darwin'
      ? 'darwin'
      : platform === 'linux'
        ? 'linux'
        : platform === 'win32'
          ? 'windows'
          : null
  if (!cpu || !os) return null
  return `${os}-${cpu}${os === 'linux' && options?.musl ? '-musl' : ''}`
}

/**
 * Validate a registry `cmd` relative path inside an extracted archive.
 * Returns normalized posix path segments joined by `/`, or null if unsafe.
 */
export function resolveSafeArchiveMemberPath(cmd: string): string | null {
  const trimmed = cmd.trim()
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('\\')) return null
  const stripped = trimmed.replace(/^\.[\\/]/, '')
  const segments = stripped.split(/[\\/]/)
  if (segments.length === 0) return null
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes(':') || seg.includes('\0')) {
      return null
    }
  }
  return segments.join('/')
}

/** Determine archive format from a download URL pathname. */
export function parseRegistryArchiveFormat(url: string): 'tar.gz' | 'zip' | null {
  const clean = url.split(/[?#]/)[0] ?? ''
  if (clean.endsWith('.tar.gz') || clean.endsWith('.tgz')) return 'tar.gz'
  if (clean.endsWith('.zip')) return 'zip'
  return null
}

/**
 * Select the best distribution entry for the current platform:
 * prefers native `binary` (trying musl fallback if applicable), then `npx`, then `uvx`.
 */
export function selectRegistryDistribution(
  agent: AcpRegistryAgent,
  targetKey: string | null,
): SelectedRegistryDistribution | null {
  const binaries = agent.distribution.binary
  if (binaries && targetKey) {
    const direct = binaries[targetKey]
    if (direct) return { kind: 'binary', targetKey, target: direct }
    if (targetKey.endsWith('-musl')) {
      const glibcKey = targetKey.slice(0, -'-musl'.length)
      const fallback = binaries[glibcKey]
      if (fallback) return { kind: 'binary', targetKey: glibcKey, target: fallback }
    }
  }
  if (agent.distribution.npx) {
    return { kind: 'npx', target: agent.distribution.npx }
  }
  if (agent.distribution.uvx) {
    return { kind: 'uvx', target: agent.distribution.uvx }
  }
  return null
}
