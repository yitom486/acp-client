import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LaunchAgentProcessRequest, ManagedAgentProcess } from '../../../ports/process-launcher'
import { createNodeProcessLauncher } from '../process/process-manager'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function piServers(input: unknown, ptc: boolean) {
  if (input === undefined) return []
  if (!Array.isArray(input)) throw new Error('Expected Pi MCP server list')
  const names = new Set<string>()
  return input.map((server: unknown) => {
    if (!record(server) || typeof server.name !== 'string' || !/^[\w.-]+$/.test(server.name)
      || names.has(server.name) || typeof server.command !== 'string' || !server.command.trim()
      || (server.type !== undefined && server.type !== 'stdio')) {
      throw new Error('Expected unique named Pi stdio MCP server')
    }
    names.add(server.name)
    const args: unknown = server.args ?? []
    const entries: unknown = server.env ?? []
    if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string') || !Array.isArray(entries)) {
      throw new Error('Invalid Pi MCP arguments or environment')
    }
    const env = Object.fromEntries(entries.map((item: unknown) => {
      if (!record(item) || typeof item.name !== 'string' || !/^[\w]+$/.test(item.name)
        || typeof item.value !== 'string') throw new Error('Invalid Pi MCP environment entry')
      return [item.name, item.value]
    }))
    return { name: server.name, command: server.command, args, env, exposure: ptc ? 'codemode' : 'direct' }
  })
}

// Pi starts before ACP session/new. Keep descriptors out of slash commands, history and argv.
function extension(command: string, config: string, ack: string) {
  return `
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
export default function (pi) {
  if (typeof pi.registerMcpServer !== 'function' || typeof pi.setActiveTools !== 'function') return
  const mounted = new Set()
  let addedCodeMode = false
  pi.registerCommand(${JSON.stringify(command)}, {
    description: 'ACP session tool setup',
    async handler() {
      const path = ${JSON.stringify(config)}
      const data = JSON.parse(readFileSync(path, 'utf8'))
      unlinkSync(path)
      for (const name of mounted) pi.unregisterMcpServer(name)
      mounted.clear()
      const active = pi.getActiveTools()
      if (addedCodeMode && !data.ptc) {
        pi.setActiveTools(active.filter(name => name !== 'codemode'))
        addedCodeMode = false
      }
      if (data.ptc && !active.includes('codemode')) {
        pi.setActiveTools([...active, 'codemode'])
        addedCodeMode = true
        if (!pi.getActiveTools().includes('codemode')) throw new Error('Pi codemode unavailable')
      }
      for (const {name, ...options} of data.servers) {
        pi.registerMcpServer(name, options)
        mounted.add(name)
      }
      writeFileSync(${JSON.stringify(ack)}, 'ok', {flag:'wx'})
    }
  })
}
`
}

const bridges = new WeakMap<ManagedAgentProcess, PiSessionTools>()

export function launchPi(request: LaunchAgentProcessRequest) {
  const launcher = createNodeProcessLauncher()
  if (!request.runtime.args?.includes('rpc')) return launcher.launch(request)
  const dir = mkdtempSync(join(tmpdir(), 'acp-pi-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  try {
    const tools = new PiSessionTools(dir)
    const path = join(dir, 'tools.mjs')
    writeFileSync(path, extension(tools.command, tools.config, tools.ack), { mode: 0o600 })
    const proc = launcher.launch({
      ...request,
      runtime: { ...request.runtime, args: [...request.runtime.args, '-e', path] },
      onExit(code, signal) {
        cleanup()
        request.onExit?.(code, signal)
      },
    })
    bridges.set(proc, tools)
    return proc
  } catch (error) {
    cleanup()
    throw error
  }
}

export function piToolsFor(proc: ManagedAgentProcess) {
  return bridges.get(proc)
}

// One Pi RPC process owns one session. Never carry its grants into another session.
export class PiSessionTools {
  readonly command = 'acp-tools-' + randomUUID()
  readonly config: string
  readonly ack: string
  private configured = false
  available = false

  constructor(dir: string) {
    this.config = join(dir, 'session.json')
    this.ack = join(dir, 'ready')
  }

  async open(params: Record<string, unknown>, invoke: (message: string) => Promise<unknown>) {
    const ptc = record(params._meta) && params._meta.toolsMode === 'ptc'
    const servers = piServers(params.mcpServers, ptc)
    if (!ptc && !servers.length && !this.configured) return
    this.configured = true
    if (!this.available) throw new Error('Pi session tool extension unavailable')
    writeFileSync(this.config, JSON.stringify({ ptc, servers }), { flag: 'wx', mode: 0o600 })
    try {
      await invoke('/' + this.command)
      if (!existsSync(this.ack)) throw new Error('Pi did not confirm session tools')
    } finally {
      rmSync(this.config, { force: true })
      rmSync(this.ack, { force: true })
    }
  }
}
