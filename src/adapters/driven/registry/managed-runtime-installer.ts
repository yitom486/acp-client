import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import {
  parseRegistryArchiveFormat,
  resolveAcpRegistryTargetKey,
  resolveSafeArchiveMemberPath,
  selectRegistryDistribution,
  type AcpRegistryAgent,
  type AcpRegistryBinaryTarget,
} from '../../../domain/registry/acp-registry'
import type {
  InstalledManagedRuntime,
  RuntimeInstallerPort,
  RuntimeInstallOptions,
} from '../../../ports'
import { getDefaultAgentDataDir } from '../host/acp-paths'

const execFileAsync = promisify(execFile)
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/
const SHA256_HEX_RE = /^[a-f0-9]{64}$/

export type InstallerFetchLike = (
  url: string,
  init?: { signal?: AbortSignal; redirect?: 'follow' },
) => Promise<{
  ok: boolean
  status: number
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
}>

export interface NodeManagedRuntimeInstallerOptions {
  /** Base folder where managed runtimes are stored (defaults to `<agentDataDir>/agent-runtimes`). */
  rootDir?: string
  platform?: NodeJS.Platform
  arch?: string
  musl?: boolean
  fetchImpl?: InstallerFetchLike
  /** Allow custom archive extractor (useful for tests or non-standard environments). */
  extractArchive?: (input: {
    archivePath: string
    format: 'tar.gz' | 'zip'
    destDir: string
  }) => Promise<void>
}

function assertSafeSegment(value: string, label: string): string {
  const trimmed = value.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..' || !SAFE_ID_RE.test(trimmed)) {
    throw new Error(`Unsafe ${label}: ${value}`)
  }
  return trimmed
}

function isInsideDir(baseDir: string, candidatePath: string): boolean {
  const rel = relative(baseDir, candidatePath)
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep) && !rel.includes(`..${sep}`)
}

async function defaultExtractArchive(input: {
  archivePath: string
  format: 'tar.gz' | 'zip'
  destDir: string
}): Promise<void> {
  if (input.format === 'tar.gz') {
    await execFileAsync('tar', ['-xzf', input.archivePath, '-C', input.destDir], {
      timeout: 120_000,
      windowsHide: true,
    })
    return
  }
  if (process.platform === 'win32') {
    const escapedSrc = input.archivePath.replace(/'/g, "''")
    const escapedDest = input.destDir.replace(/'/g, "''")
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${escapedSrc}' -DestinationPath '${escapedDest}' -Force`,
      ],
      { timeout: 120_000, windowsHide: true },
    )
    return
  }
  await execFileAsync('unzip', ['-oq', input.archivePath, '-d', input.destDir], {
    timeout: 120_000,
    windowsHide: true,
  })
}

async function resolveExpectedSha256(
  target: AcpRegistryBinaryTarget,
  fetchImpl: InstallerFetchLike,
  signal?: AbortSignal,
): Promise<string | null> {
  if (target.sha256) return target.sha256.toLowerCase()
  try {
    const response = await fetchImpl(`${target.archive}.sha256`, {
      redirect: 'follow',
      signal,
    })
    if (!response.ok) return null
    const candidate = (await response.text()).trim().split(/\s+/)[0]?.toLowerCase()
    return candidate && SHA256_HEX_RE.test(candidate) ? candidate : null
  } catch {
    return null
  }
}

/**
 * Node.js managed runtime installer backed by the official ACP Registry.
 * Downloads official binary archives into `<rootDir>/<registryId>/<version>/`,
 * verifies SHA-256 checksums, prevents archive path traversal, and stores a
 * `current.json` pointer. Never alters user PATH or account config directories.
 */
export class NodeManagedRuntimeInstaller implements RuntimeInstallerPort {
  private readonly rootDir: string
  private readonly platform: NodeJS.Platform
  private readonly arch: string
  private readonly musl: boolean
  private readonly fetchImpl: InstallerFetchLike
  private readonly customFetch: boolean
  private readonly extractArchive: NonNullable<NodeManagedRuntimeInstallerOptions['extractArchive']>

  constructor(options: NodeManagedRuntimeInstallerOptions = {}) {
    this.rootDir = resolve(options.rootDir ?? join(getDefaultAgentDataDir(), 'agent-runtimes'))
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.musl = options.musl === true
    this.customFetch = typeof options.fetchImpl === 'function'
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.extractArchive = options.extractArchive ?? defaultExtractArchive
  }

  private agentRoot(registryId: string): string {
    return join(this.rootDir, assertSafeSegment(registryId, 'registryId'))
  }

  private pointerFile(registryId: string): string {
    return join(this.agentRoot(registryId), 'current.json')
  }

  getInstalled(registryId: string): InstalledManagedRuntime | null {
    try {
      const pointerPath = this.pointerFile(registryId)
      if (!existsSync(pointerPath)) return null
      const parsed = JSON.parse(readFileSync(pointerPath, 'utf8')) as Partial<InstalledManagedRuntime>
      if (
        typeof parsed.registryId !== 'string' ||
        typeof parsed.version !== 'string' ||
        typeof parsed.targetKey !== 'string' ||
        typeof parsed.executablePath !== 'string' ||
        typeof parsed.installDir !== 'string' ||
        !Array.isArray(parsed.args)
      ) {
        return null
      }
      if (!existsSync(parsed.executablePath)) return null
      return {
        registryId: parsed.registryId,
        version: parsed.version,
        targetKey: parsed.targetKey,
        executablePath: parsed.executablePath,
        args: parsed.args.filter((item): item is string => typeof item === 'string'),
        ...(parsed.env && typeof parsed.env === 'object' ? { env: parsed.env } : {}),
        installDir: parsed.installDir,
        installedAt: typeof parsed.installedAt === 'number' ? parsed.installedAt : 0,
      }
    } catch {
      return null
    }
  }

  listInstalled(): InstalledManagedRuntime[] {
    if (!existsSync(this.rootDir)) return []
    const out: InstalledManagedRuntime[] = []
    for (const entry of readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const installed = this.getInstalled(entry.name)
      if (installed) out.push(installed)
    }
    return out
  }

  async install(
    agent: AcpRegistryAgent,
    options?: RuntimeInstallOptions,
  ): Promise<InstalledManagedRuntime> {
    const registryId = assertSafeSegment(agent.id, 'registryId')
    const version = assertSafeSegment(agent.version, 'version')
    const targetKey = resolveAcpRegistryTargetKey(this.platform, this.arch, { musl: this.musl })
    const selected = selectRegistryDistribution(agent, targetKey)
    if (!selected || selected.kind !== 'binary') {
      throw new Error(
        `ACP Registry agent "${registryId}" has no binary distribution for target "${targetKey ?? 'unknown'}"`,
      )
    }

    const existing = !options?.force ? this.getInstalled(registryId) : null
    if (existing && existing.version === version && existing.targetKey === selected.targetKey) {
      options?.onProgress?.({ stage: 'ready' })
      return existing
    }

    const { target } = selected
    if (!this.customFetch && !target.archive.startsWith('https://')) {
      throw new Error(`Refusing non-HTTPS archive URL for "${registryId}": ${target.archive}`)
    }
    const format = parseRegistryArchiveFormat(target.archive)
    if (!format) {
      throw new Error(`Unsupported archive format for "${registryId}": ${target.archive}`)
    }
    const memberPath = resolveSafeArchiveMemberPath(target.cmd)
    if (!memberPath) {
      throw new Error(`Unsafe registry cmd path for "${registryId}": ${target.cmd}`)
    }

    const agentDir = this.agentRoot(registryId)
    await mkdir(agentDir, { recursive: true })
    const stagingDir = await mkdtemp(join(agentDir, '.staging-'))

    try {
      options?.onProgress?.({ stage: 'downloading' })
      const response = await this.fetchImpl(target.archive, {
        redirect: 'follow',
        signal: options?.signal,
      })
      if (!response.ok) {
        throw new Error(`Failed to download "${registryId}" archive (HTTP ${response.status})`)
      }
      const archiveBytes = Buffer.from(await response.arrayBuffer())
      options?.onProgress?.({ stage: 'verifying', bytes: archiveBytes.length })

      const requireSha = options?.requireSha256 !== false
      const expectedSha = await resolveExpectedSha256(target, this.fetchImpl, options?.signal)
      if (requireSha && !expectedSha) {
        throw new Error(`ACP Registry agent "${registryId}" (${version}) has no SHA-256 checksum`)
      }
      if (expectedSha) {
        const actualSha = createHash('sha256').update(archiveBytes).digest('hex')
        if (actualSha !== expectedSha) {
          throw new Error(
            `SHA-256 mismatch for "${registryId}" (${version}): expected ${expectedSha}, got ${actualSha}`,
          )
        }
      }

      const archiveFile = join(stagingDir, format === 'zip' ? 'archive.zip' : 'archive.tar.gz')
      const extractDir = join(stagingDir, 'extracted')
      await mkdir(extractDir, { recursive: true })
      await writeFile(archiveFile, archiveBytes)

      options?.onProgress?.({ stage: 'extracting' })
      await this.extractArchive({ archivePath: archiveFile, format, destDir: extractDir })

      const stagedExecutable = resolve(extractDir, ...memberPath.split('/'))
      if (!existsSync(stagedExecutable)) {
        throw new Error(
          `Extracted archive for "${registryId}" (${version}) does not contain "${memberPath}"`,
        )
      }
      const [realExtractRoot, realExecutable] = await Promise.all([
        realpath(extractDir),
        realpath(stagedExecutable),
      ])
      if (!isInsideDir(realExtractRoot, realExecutable)) {
        throw new Error(`Extracted executable escapes staging directory for "${registryId}"`)
      }
      if (this.platform !== 'win32') {
        await chmod(stagedExecutable, 0o755)
      }

      const finalDir = join(agentDir, version)
      await rm(finalDir, { recursive: true, force: true })
      await rename(extractDir, finalDir)

      const executablePath = join(finalDir, ...memberPath.split('/'))
      const record: InstalledManagedRuntime = {
        registryId,
        version,
        targetKey: selected.targetKey,
        executablePath,
        args: [...(target.args ?? [])],
        ...(target.env ? { env: { ...target.env } } : {}),
        installDir: finalDir,
        installedAt: Date.now(),
      }
      await writeFile(this.pointerFile(registryId), JSON.stringify(record, null, 2), 'utf8')
      options?.onProgress?.({ stage: 'ready' })
      return record
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  async remove(registryId: string): Promise<void> {
    await rm(this.agentRoot(registryId), { recursive: true, force: true })
  }
}
