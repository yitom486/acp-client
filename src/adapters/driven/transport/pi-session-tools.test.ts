import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PiSessionTools, piServers } from './pi-session-tools'

const server = { name: 'ds', command: 'dawnsight', args: ['--dawnsight-mcp'], env: [{ name: 'MEDIA', value: 'private' }] }
const dirs: string[] = []

function bridge() {
  const dir = mkdtempSync(join(tmpdir(), 'acp-pi-test-'))
  dirs.push(dir)
  const tools = new PiSessionTools(dir)
  tools.available = true
  return tools
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Pi session tools', () => {
  it('maps ACP descriptors and distinguishes native and code mode', () => {
    expect(piServers([server], true)).toEqual([{ ...server, env: { MEDIA: 'private' }, exposure: 'codemode' }])
    expect(piServers([server], false)[0].exposure).toBe('direct')
    expect(() => piServers([server, server], true)).toThrow()
    expect(() => piServers([{ ...server, type: 'http' }], true)).toThrow()
    expect(() => piServers([{ ...server, env: [null] }], true)).toThrow()
  })

  it('keeps parallel grants separate, clears tools on switch and removes transient files', async () => {
    const clients = [bridge(), bridge()]
    expect(clients[0].command).not.toBe(clients[1].command)
    await Promise.all(clients.map(async (tools, i) => {
      const name = 'server' + i
      await tools.open({ _meta: { toolsMode: 'ptc' }, mcpServers: [{ ...server, name }] }, async message => {
        expect(message).toBe('/' + tools.command)
        expect(message).not.toContain('private')
        expect(JSON.parse(readFileSync(tools.config, 'utf8'))).toMatchObject({ ptc: true, servers: [{ name }] })
        writeFileSync(tools.ack, 'ok')
      })
      expect(existsSync(tools.config)).toBe(false)
      expect(existsSync(tools.ack)).toBe(false)
      await tools.open({}, async () => {
        expect(JSON.parse(readFileSync(tools.config, 'utf8'))).toEqual({ ptc: false, servers: [] })
        writeFileSync(tools.ack, 'ok')
      })
    }))
  })

  it('requires acknowledgement and cleans up even after errors', async () => {
    const tools = bridge()
    await expect(tools.open({ mcpServers: [server] }, async () => {})).rejects.toThrow('confirm')
    expect(existsSync(tools.config)).toBe(false)
    tools.available = false
    await expect(tools.open({ mcpServers: [server] }, async () => {})).rejects.toThrow('unavailable')
  })
})
