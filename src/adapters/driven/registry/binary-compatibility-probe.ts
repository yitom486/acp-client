import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  RuntimeCompatibilityProbeInput,
  RuntimeCompatibilityProbePort,
  RuntimeCompatibilityProbeResult,
} from '../../../ports'
import { connectSdkClient, sdkRequest } from '../transport/sdk-client'

const DEFAULT_PROBE_TIMEOUT_MS = process.platform === 'win32' ? 15_000 : 5_000
const DEFAULT_TRANSIENT_RETRY_MS = 5 * 60_000
const ACP_AUTH_REQUIRED_CODE = -32000

export interface BinaryProbeExecutionOutcome {
  answered: boolean
  initialize?: {
    protocolVersion?: number
    agentInfo?: { name?: string; version?: string }
    agentCapabilities?: Record<string, unknown>
  }
  error?: unknown
}

export type BinaryProbeExecutor = (input: {
  binaryPath: string
  args: readonly string[]
  cwd: string
  env?: Record<string, string | undefined>
  checkSessions: boolean
  timeoutMs: number
}) => Promise<BinaryProbeExecutionOutcome>

export interface BinaryCompatibilityProbeOptions {
  /** Retry interval for transient states (`signed_out`, `unanswered`, or session checks). Default 5 min. */
  retryAfterMs?: number
  /** Custom clock (useful for tests). */
  now?: () => number
  /** Custom probe executor (defaults to real stdio ACP `initialize` + optional `session/list`). */
  executor?: BinaryProbeExecutor
}

async function defaultAcpBinaryProbeExecutor(input: {
  binaryPath: string
  args: readonly string[]
  cwd: string
  env?: Record<string, string | undefined>
  checkSessions: boolean
  timeoutMs: number
}): Promise<BinaryProbeExecutionOutcome> {
  const child = spawn(input.binaryPath, [...input.args], {
    cwd: input.cwd,
    env: { ...process.env, ...(input.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams

  const { connection, streamHandle } = connectSdkClient(child, () => {}, 'compat-probe', {
    name: 'acp-client-probe',
  })

  let answered = false
  try {
    const init = await sdkRequest<
      {
        protocolVersion?: number
        agentInfo?: { name?: string; version?: string }
        agentCapabilities?: Record<string, unknown>
      },
      Record<string, unknown>
    >(
      connection.agent,
      'initialize',
      { protocolVersion: 1, clientCapabilities: {} },
      input.timeoutMs,
    )
    answered = true

    if (input.checkSessions) {
      await sdkRequest(connection.agent, 'session/list', { cwd: input.cwd }, input.timeoutMs)
    }

    return { answered: true, initialize: init }
  } catch (error) {
    return { answered, error }
  } finally {
    try {
      streamHandle.dispose()
      connection.close()
    } catch {
      // Ignore close races during probe teardown.
    }
    try {
      child.stdin.end()
    } catch {
      // Ignore broken stdin pipe.
    }
    try {
      if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
        process.kill(-child.pid, 'SIGTERM')
      }
      if (!child.killed) child.kill()
    } catch {
      // Process already exited.
    }
  }
}

function errorCodeOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'number' ? code : undefined
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error ?? 'Probe failed')
}

interface CacheEntry {
  fingerprint: string
  retryAt?: number
  promise: Promise<RuntimeCompatibilityProbeResult>
}

/**
 * Fingerprinted (`size:mtimeMs`) compatibility probe cache for ACP binaries.
 * - `ready` (when not checking login/sessions) and `incompatible` stay cached until the binary changes on disk.
 * - `signed_out` and `unanswered` automatically retry after `retryAfterMs` or `forget()`.
 * - Runs inside a disposable temp directory so user workspaces and histories are never mutated.
 */
export class BinaryCompatibilityProbe implements RuntimeCompatibilityProbePort {
  private readonly retryAfterMs: number
  private readonly now: () => number
  private readonly executor: BinaryProbeExecutor
  private readonly cache = new Map<string, CacheEntry>()

  constructor(options: BinaryCompatibilityProbeOptions = {}) {
    this.retryAfterMs =
      typeof options.retryAfterMs === 'number' &&
      Number.isFinite(options.retryAfterMs) &&
      options.retryAfterMs >= 0
        ? options.retryAfterMs
        : DEFAULT_TRANSIENT_RETRY_MS
    this.now = options.now ?? (() => Date.now())
    this.executor = options.executor ?? defaultAcpBinaryProbeExecutor
  }

  private cacheKey(input: RuntimeCompatibilityProbeInput): string {
    const mode = input.checkSessions ? 'sessions' : 'compat'
    const scope = input.scopeKey ?? ''
    const argsKey = input.args.join('\0')
    return `${mode}\u0000${input.binaryPath}\u0000${argsKey}\u0000${scope}`
  }

  async probe(input: RuntimeCompatibilityProbeInput): Promise<RuntimeCompatibilityProbeResult> {
    const stats = await stat(input.binaryPath).catch(() => null)
    if (!stats?.isFile()) {
      return {
        status: 'unanswered',
        binaryPath: input.binaryPath,
        fingerprint: '',
        checkedAt: this.now(),
        reason: 'Binary file does not exist',
      }
    }

    const fingerprint = `${stats.size}:${stats.mtimeMs}`
    const key = this.cacheKey(input)
    const cached = this.cache.get(key)
    if (
      cached &&
      cached.fingerprint === fingerprint &&
      (cached.retryAt === undefined || this.now() < cached.retryAt)
    ) {
      return cached.promise
    }

    const entry: CacheEntry = {
      fingerprint,
      retryAt: this.now() + this.retryAfterMs,
      promise: this.runProbe(input, fingerprint),
    }

    entry.promise = entry.promise.then((result) => {
      if (
        (result.status === 'ready' && !input.checkSessions) ||
        result.status === 'incompatible'
      ) {
        // Binary compatibility does not change until the binary's size:mtime fingerprint changes.
        entry.retryAt = undefined
      }
      return result
    })

    this.cache.set(key, entry)
    return entry.promise
  }

  private async runProbe(
    input: RuntimeCompatibilityProbeInput,
    fingerprint: string,
  ): Promise<RuntimeCompatibilityProbeResult> {
    const disposableDir = await mkdtemp(join(tmpdir(), 'acp-compat-probe-'))
    const checkedAt = this.now()
    try {
      const outcome = await this.executor({
        binaryPath: input.binaryPath,
        args: input.args,
        cwd: disposableDir,
        env: input.env,
        checkSessions: input.checkSessions === true,
        timeoutMs: input.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      })

      if (outcome.error !== undefined) {
        const code = errorCodeOf(outcome.error)
        const message = errorMessageOf(outcome.error)
        if (code === ACP_AUTH_REQUIRED_CODE || /\bauthentication required\b/i.test(message)) {
          return {
            status: 'signed_out',
            binaryPath: input.binaryPath,
            fingerprint,
            checkedAt,
            reason: message,
          }
        }
        return {
          status: outcome.answered ? 'unanswered' : 'unanswered',
          binaryPath: input.binaryPath,
          fingerprint,
          checkedAt,
          reason: message,
        }
      }

      const init = outcome.initialize
      if (!init) {
        return {
          status: 'unanswered',
          binaryPath: input.binaryPath,
          fingerprint,
          checkedAt,
          reason: 'Agent did not return an initialize response',
        }
      }

      const incompatibilityReason = input.validateInitialize?.(init)
      if (incompatibilityReason) {
        return {
          status: 'incompatible',
          binaryPath: input.binaryPath,
          fingerprint,
          agentName: init.agentInfo?.name,
          agentVersion: init.agentInfo?.version,
          protocolVersion: init.protocolVersion,
          capabilities: init.agentCapabilities,
          checkedAt,
          reason: incompatibilityReason,
        }
      }

      return {
        status: 'ready',
        binaryPath: input.binaryPath,
        fingerprint,
        agentName: init.agentInfo?.name,
        agentVersion: init.agentInfo?.version,
        protocolVersion: init.protocolVersion,
        capabilities: init.agentCapabilities,
        checkedAt,
      }
    } finally {
      await rm(disposableDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  forget(binaryPath?: string): void {
    if (!binaryPath) {
      this.cache.clear()
      return
    }
    for (const key of [...this.cache.keys()]) {
      if (key.includes(`\u0000${binaryPath}\u0000`)) {
        this.cache.delete(key)
      }
    }
  }
}
