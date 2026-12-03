import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  OFFICIAL_ACP_REGISTRY_URL,
  parseAcpRegistryDocument,
  type AcpRegistryAgent,
} from '../../../domain/registry/acp-registry'
import type { AcpRegistryCatalogPort, AcpRegistryLookupOptions } from '../../../ports'

export const DEFAULT_ACP_REGISTRY_TTL_MS = 60 * 60 * 1000

export type RegistryFetchLike = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{
  ok: boolean
  status: number
  json(): Promise<unknown>
  text?(): Promise<string>
}>

export interface HttpAcpRegistryCatalogOptions {
  registryUrl?: string
  /** Cache lifetime in milliseconds (default 1 hour). */
  ttlMs?: number
  /** Optional local JSON file path used to persist the last known registry snapshot. */
  cacheFilePath?: string
  fetchImpl?: RegistryFetchLike
  now?: () => number
}

interface CacheSnapshot {
  fetchedAt: number
  byId: Map<string, AcpRegistryAgent>
  list: AcpRegistryAgent[]
}

/**
 * Official ACP Registry HTTP catalog client with in-memory TTL caching,
 * optional disk snapshot persistence, and graceful fallback on network failure.
 */
export class HttpAcpRegistryCatalog implements AcpRegistryCatalogPort {
  private readonly registryUrl: string
  private readonly ttlMs: number
  private readonly cacheFilePath?: string
  private readonly fetchImpl: RegistryFetchLike
  private readonly now: () => number

  private snapshot: CacheSnapshot | null = null
  private inflight: Promise<CacheSnapshot> | null = null

  constructor(options: HttpAcpRegistryCatalogOptions = {}) {
    this.registryUrl = options.registryUrl?.trim() || OFFICIAL_ACP_REGISTRY_URL
    this.ttlMs =
      typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
        ? options.ttlMs
        : DEFAULT_ACP_REGISTRY_TTL_MS
    this.cacheFilePath = options.cacheFilePath
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.now = options.now ?? (() => Date.now())
    this.hydrateFromDisk()
  }

  private hydrateFromDisk(): void {
    if (!this.cacheFilePath || !existsSync(this.cacheFilePath)) return
    try {
      const raw = JSON.parse(readFileSync(this.cacheFilePath, 'utf8')) as {
        fetchedAt?: unknown
        document?: unknown
      }
      const doc = parseAcpRegistryDocument(raw.document ?? raw)
      const fetchedAt = typeof raw.fetchedAt === 'number' && Number.isFinite(raw.fetchedAt) ? raw.fetchedAt : 0
      this.snapshot = {
        fetchedAt,
        list: doc.agents,
        byId: new Map(doc.agents.map((agent) => [agent.id, agent])),
      }
    } catch {
      // Ignore corrupt disk cache and fetch fresh on demand.
    }
  }

  private persistToDisk(fetchedAt: number, document: unknown): void {
    if (!this.cacheFilePath) return
    try {
      mkdirSync(dirname(this.cacheFilePath), { recursive: true })
      writeFileSync(
        this.cacheFilePath,
        JSON.stringify({ fetchedAt, document }, null, 2),
        'utf8',
      )
    } catch {
      // Disk cache persistence is best-effort.
    }
  }

  private isFresh(snapshot: CacheSnapshot): boolean {
    if (this.ttlMs === 0) return false
    return this.now() - snapshot.fetchedAt < this.ttlMs
  }

  private async refresh(signal?: AbortSignal): Promise<CacheSnapshot> {
    if (this.inflight) return this.inflight
    const task = (async (): Promise<CacheSnapshot> => {
      const response = await this.fetchImpl(this.registryUrl, { signal })
      if (!response.ok) {
        throw new Error(`ACP Registry lookup failed (HTTP ${response.status})`)
      }
      const rawDocument = await response.json()
      const parsed = parseAcpRegistryDocument(rawDocument)
      const fetchedAt = this.now()
      const next: CacheSnapshot = {
        fetchedAt,
        list: parsed.agents,
        byId: new Map(parsed.agents.map((agent) => [agent.id, agent])),
      }
      this.snapshot = next
      this.persistToDisk(fetchedAt, rawDocument)
      return next
    })()

    this.inflight = task
    try {
      return await task
    } finally {
      if (this.inflight === task) this.inflight = null
    }
  }

  private async ensureSnapshot(options?: AcpRegistryLookupOptions): Promise<CacheSnapshot> {
    if (!options?.forceRefresh && this.snapshot && this.isFresh(this.snapshot)) {
      return this.snapshot
    }
    try {
      return await this.refresh(options?.signal)
    } catch (error) {
      if (this.snapshot) return this.snapshot
      throw error
    }
  }

  async listAgents(options?: AcpRegistryLookupOptions): Promise<AcpRegistryAgent[]> {
    const snap = await this.ensureSnapshot(options)
    return [...snap.list]
  }

  async getAgent(id: string, options?: AcpRegistryLookupOptions): Promise<AcpRegistryAgent | null> {
    const snap = await this.ensureSnapshot(options)
    return snap.byId.get(id.trim()) ?? null
  }

  getCachedAgent(id: string): AcpRegistryAgent | null | undefined {
    if (!this.snapshot) return undefined
    return this.snapshot.byId.get(id.trim()) ?? null
  }
}
