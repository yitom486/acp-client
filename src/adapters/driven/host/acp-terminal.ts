import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { assertRealPathInsideWorkspaceSync } from './acp-fs'
import { appendTerminalOutput } from '../../../domain/transport/terminal-output-buffer'
import type {
  CreateHostTerminalParams,
  HostTerminalEnvOptions,
  HostTerminalExitStatus,
  HostTerminalOutputSnapshot,
  HostTerminalPort,
} from '../../../ports'

export const ACP_TERMINAL_DEFAULT_OUTPUT_BYTE_LIMIT = 1_048_576

const MINIMAL_TERMINAL_ENV_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMP',
  'TEMP',
  'TMPDIR',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'SHELL',
  'USER',
  'LOGNAME',
])

export interface AcpTerminalManagerOptions {
  defaultOutputByteLimit?: number
  env?: HostTerminalEnvOptions
  onActivity?: (sessionId: string) => void
}

export interface AcpTerminalExitStatus {
  exitCode: number | null
  signal: string | null
}

export interface AcpTerminalOutputSnapshot {
  output: string
  truncated: boolean
  exitStatus?: AcpTerminalExitStatus
}

export interface CreateAcpTerminalParams {
  sessionId: string
  command: string
  args?: string[]
  env?: Array<{ name: string; value: string }>
  cwd?: string
  outputByteLimit?: number
  workspaceRoot: string
}

interface TerminalRecord {
  id: string
  sessionId: string
  child: ChildProcess
  output: string
  truncated: boolean
  outputByteLimit: number
  exitCode: number | null
  signal: string | null
  exited: boolean
  waiters: Array<(status: AcpTerminalExitStatus) => void>
}

function resolveCwd(cwd: string | undefined, workspaceRoot: string): string {
  if (!cwd?.trim()) return assertRealPathInsideWorkspaceSync(workspaceRoot, workspaceRoot)
  return assertRealPathInsideWorkspaceSync(cwd, workspaceRoot)
}

function buildKeySet(keys: readonly string[] | undefined, caseInsensitive: boolean): Set<string> {
  const set = new Set<string>()
  if (!keys) return set
  for (const key of keys) {
    const trimmed = key.trim()
    if (!trimmed) continue
    set.add(caseInsensitive ? trimmed.toUpperCase() : trimmed)
  }
  return set
}

function buildEnv(
  extra: Array<{ name: string; value: string }> | undefined,
  envOptions?: HostTerminalEnvOptions,
): NodeJS.ProcessEnv {
  const caseInsensitive = process.platform === 'win32'
  const normalizeKey = (key: string) => (caseInsensitive ? key.toUpperCase() : key)
  const blocked = buildKeySet(envOptions?.blockedEnvKeys, caseInsensitive)
  const allowed = buildKeySet(envOptions?.allowedEnvKeys, caseInsensitive)
  const minimal = envOptions?.policy === 'minimal'

  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    const norm = normalizeKey(key)
    if (blocked.has(norm)) continue
    if (minimal && !MINIMAL_TERMINAL_ENV_KEYS.has(norm) && !allowed.has(norm)) continue
    if (envOptions?.envFilter && !envOptions.envFilter(key, value)) continue
    env[key] = value
  }

  if (!extra) return env
  for (const row of extra) {
    if (!row.name) continue
    env[row.name] = row.value
  }
  return env
}

/** ACP Client 侧无头终端：spawn 命令，供 Agent 轮询 output / wait / kill / release */
export class AcpTerminalManager {
  private terminals = new Map<string, TerminalRecord>()
  private readonly defaultOutputByteLimit: number
  private readonly envOptions?: HostTerminalEnvOptions
  private readonly onActivity?: (sessionId: string) => void

  constructor(options?: AcpTerminalManagerOptions) {
    this.defaultOutputByteLimit =
      typeof options?.defaultOutputByteLimit === 'number' && options.defaultOutputByteLimit > 0
        ? options.defaultOutputByteLimit
        : ACP_TERMINAL_DEFAULT_OUTPUT_BYTE_LIMIT
    this.envOptions = options?.env
    this.onActivity = options?.onActivity
  }

  create(params: CreateAcpTerminalParams): { terminalId: string } {
    const command = params.command?.trim()
    if (!command) throw new Error('terminal/create 需要 command')

    const cwd = resolveCwd(params.cwd, params.workspaceRoot)
    const outputByteLimit =
      typeof params.outputByteLimit === 'number' && params.outputByteLimit > 0
        ? params.outputByteLimit
        : this.defaultOutputByteLimit

    const child = spawn(command, params.args ?? [], {
      cwd,
      env: buildEnv(params.env, this.envOptions),
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const id = `term_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const record: TerminalRecord = {
      id,
      sessionId: params.sessionId,
      child,
      output: '',
      truncated: false,
      outputByteLimit,
      exitCode: null,
      signal: null,
      exited: false,
      waiters: [],
    }

    const onChunk = (buf: Buffer) => {
      const chunk = buf.toString('utf8')
      const next = appendTerminalOutput(record.output, chunk, record.outputByteLimit)
      record.output = next.output
      if (next.truncated) record.truncated = true
      this.onActivity?.(record.sessionId)
    }

    child.stdout?.on('data', onChunk)
    child.stderr?.on('data', onChunk)

    child.on('error', (error) => {
      const msg = `\n[spawn error] ${error.message}\n`
      const next = appendTerminalOutput(record.output, msg, record.outputByteLimit)
      record.output = next.output
      if (next.truncated) record.truncated = true
      this.markExited(record, null, null)
    })

    child.on('close', (code, signal) => {
      this.markExited(record, code, signal)
    })

    this.terminals.set(id, record)
    this.onActivity?.(record.sessionId)
    return { terminalId: id }
  }

  getOutput(terminalId: string): AcpTerminalOutputSnapshot {
    const record = this.require(terminalId)
    this.onActivity?.(record.sessionId)
    const snapshot: AcpTerminalOutputSnapshot = {
      output: record.output,
      truncated: record.truncated,
    }
    if (record.exited) {
      snapshot.exitStatus = {
        exitCode: record.exitCode,
        signal: record.signal,
      }
    }
    return snapshot
  }

  waitForExit(terminalId: string): Promise<AcpTerminalExitStatus> {
    const record = this.require(terminalId)
    this.onActivity?.(record.sessionId)
    if (record.exited) {
      return Promise.resolve({ exitCode: record.exitCode, signal: record.signal })
    }
    return new Promise((resolve) => {
      record.waiters.push(resolve)
    })
  }

  kill(terminalId: string): Record<string, never> {
    const record = this.require(terminalId)
    this.onActivity?.(record.sessionId)
    if (!record.exited) {
      this.forceKill(record.child)
    }
    return {}
  }

  release(terminalId: string): Record<string, never> {
    const record = this.terminals.get(terminalId)
    if (!record) return {}
    this.onActivity?.(record.sessionId)
    if (!record.exited) {
      this.forceKill(record.child)
    }
    this.terminals.delete(terminalId)
    return {}
  }

  releaseAll(): void {
    for (const id of this.terminals.keys()) this.release(id)
  }

  releaseSession(sessionId: string): void {
    for (const record of this.terminals.values()) {
      if (record.sessionId === sessionId) this.release(record.id)
    }
  }

  private forceKill(child: ChildProcess): void {
    const pid = child.pid
    if (!pid) return
    if (process.platform === 'win32') {
      try {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        })
      } catch {
        try {
          child.kill()
        } catch {
          // ignore
        }
      }
      return
    }
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
  }

  private require(terminalId: string): TerminalRecord {
    const record = this.terminals.get(terminalId)
    if (!record) throw new Error(`未知 terminalId: ${terminalId}`)
    return record
  }

  private markExited(
    record: TerminalRecord,
    code: number | null,
    signal: NodeJS.Signals | string | null,
  ): void {
    if (record.exited) return
    record.exited = true
    record.exitCode = code
    record.signal = signal
    this.onActivity?.(record.sessionId)
    const status = { exitCode: code, signal }
    for (const waiter of record.waiters) waiter(status)
    record.waiters = []
  }
}
