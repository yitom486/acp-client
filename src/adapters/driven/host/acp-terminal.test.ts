import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AcpTerminalManager } from './acp-terminal'

const tempRoots: string[] = []
const managers: AcpTerminalManager[] = []

afterEach(async () => {
  while (managers.length > 0) {
    managers.pop()?.releaseAll()
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createWorkspaceSandbox() {
  const root = await mkdtemp(join(tmpdir(), 'acp-term-sec-'))
  tempRoots.push(root)
  const workspace = join(root, 'workspace')
  const outside = join(root, 'outside')
  await mkdir(workspace, { recursive: true })
  await mkdir(outside, { recursive: true })
  return { root, workspace, outside }
}

describe('AcpTerminalManager security & env isolation', () => {
  it('rejects cwd outside workspace and symlink/junction cwd escaping workspace', async () => {
    const { workspace, outside } = await createWorkspaceSandbox()
    const linkOut = join(workspace, 'escape-dir')
    await symlink(outside, linkOut, process.platform === 'win32' ? 'junction' : 'dir')

    const manager = new AcpTerminalManager()
    managers.push(manager)

    expect(() =>
      manager.create({
        sessionId: 's1',
        command: process.execPath,
        args: ['-e', '0'],
        cwd: outside,
        workspaceRoot: workspace,
      }),
    ).toThrow(/工作区/)

    expect(() =>
      manager.create({
        sessionId: 's1',
        command: process.execPath,
        args: ['-e', '0'],
        cwd: linkOut,
        workspaceRoot: workspace,
      }),
    ).toThrow(/符号链接|重定向/)
  })

  it('strips blockedEnvKeys from child terminal process environment', async () => {
    const { workspace } = await createWorkspaceSandbox()
    process.env.ACP_TEST_SECRET = 'super-secret-token'
    process.env.ACP_TEST_PUBLIC = 'visible-value'

    try {
      const manager = new AcpTerminalManager({
        env: { blockedEnvKeys: ['ACP_TEST_SECRET'] },
      })
      managers.push(manager)

      const { terminalId } = manager.create({
        sessionId: 's1',
        command: process.execPath,
        args: [
          '-e',
          'process.stdout.write(JSON.stringify({ secret: process.env.ACP_TEST_SECRET ?? null, pub: process.env.ACP_TEST_PUBLIC ?? null }))',
        ],
        workspaceRoot: workspace,
      })

      const exit = await manager.waitForExit(terminalId)
      expect(exit.exitCode).toBe(0)
      const parsed = JSON.parse(manager.getOutput(terminalId).output)
      expect(parsed).toEqual({ secret: null, pub: 'visible-value' })
    } finally {
      delete process.env.ACP_TEST_SECRET
      delete process.env.ACP_TEST_PUBLIC
    }
  })

  it('supports minimal env policy with allowedEnvKeys and explicit params.env overrides', async () => {
    const { workspace } = await createWorkspaceSandbox()
    process.env.ACP_TEST_DROP = 'should-drop'
    process.env.ACP_TEST_KEEP = 'should-keep'

    try {
      const manager = new AcpTerminalManager({
        env: {
          policy: 'minimal',
          allowedEnvKeys: ['ACP_TEST_KEEP'],
        },
      })
      managers.push(manager)

      const { terminalId } = manager.create({
        sessionId: 's1',
        command: process.execPath,
        args: [
          '-e',
          'process.stdout.write(JSON.stringify({ drop: process.env.ACP_TEST_DROP ?? null, keep: process.env.ACP_TEST_KEEP ?? null, extra: process.env.ACP_TEST_EXTRA ?? null }))',
        ],
        env: [{ name: 'ACP_TEST_EXTRA', value: 'explicit-extra' }],
        workspaceRoot: workspace,
      })

      const exit = await manager.waitForExit(terminalId)
      expect(exit.exitCode).toBe(0)
      const parsed = JSON.parse(manager.getOutput(terminalId).output)
      expect(parsed).toEqual({
        drop: null,
        keep: 'should-keep',
        extra: 'explicit-extra',
      })
    } finally {
      delete process.env.ACP_TEST_DROP
      delete process.env.ACP_TEST_KEEP
    }
  })
})
