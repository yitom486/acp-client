import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  acpReadTextFile,
  acpWriteTextFile,
  assertPathInsideWorkspace,
  assertRealPathInsideWorkspace,
} from './acp-fs'

const tempRoots: string[] = []

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createSandbox(): Promise<{ root: string; workspace: string; outside: string }> {
  const root = await mkdtemp(join(tmpdir(), 'acp-fs-sec-'))
  tempRoots.push(root)
  const workspace = join(root, 'workspace')
  const outside = join(root, 'outside')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(workspace, { recursive: true })
  await mkdir(outside, { recursive: true })
  return { root, workspace, outside }
}

async function tryFileSymlink(target: string, linkPath: string): Promise<boolean> {
  try {
    await symlink(target, linkPath, 'file')
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform === 'win32' && code === 'EPERM') return false
    throw error
  }
}

describe('assertPathInsideWorkspace', () => {
  it('allows paths under workspace', () => {
    const root = process.platform === 'win32' ? 'D:\\book' : '/tmp/book'
    const child = process.platform === 'win32' ? 'D:\\book\\a.md' : '/tmp/book/a.md'
    expect(assertPathInsideWorkspace(child, root)).toContain('a.md')
  })

  it('rejects paths outside workspace', () => {
    const root = process.platform === 'win32' ? 'D:\\book' : '/tmp/book'
    const outside = process.platform === 'win32' ? 'D:\\other\\x.md' : '/tmp/other/x.md'
    expect(() => assertPathInsideWorkspace(outside, root)).toThrow(/工作区/)
  })
})

describe('acp-fs security boundaries & bounded reads', () => {
  it('reads and writes normal files inside workspace', async () => {
    const { workspace } = await createSandbox()
    const nested = join(workspace, 'docs', 'hello.txt')
    await acpWriteTextFile({ path: nested, content: 'line1\nline2\nline3', workspaceRoot: workspace })
    const res = await acpReadTextFile({ path: nested, workspaceRoot: workspace, line: 2, limit: 1 })
    expect(res.content).toBe('line2')
  })

  it('blocks symlinked directory read and write escaping workspace', async () => {
    const { workspace, outside } = await createSandbox()
    const secretFile = join(outside, 'secret.txt')
    await writeFile(secretFile, 'top-secret', 'utf8')

    const dirLink = join(workspace, 'link-out')
    await symlink(outside, dirLink, process.platform === 'win32' ? 'junction' : 'dir')

    await expect(
      acpReadTextFile({ path: join(dirLink, 'secret.txt'), workspaceRoot: workspace }),
    ).rejects.toThrow(/符号链接|重定向/)

    await expect(
      acpWriteTextFile({ path: join(dirLink, 'evil.txt'), content: 'pwned', workspaceRoot: workspace }),
    ).rejects.toThrow(/符号链接|重定向/)

    await expect(
      acpWriteTextFile({
        path: join(dirLink, 'sub', 'evil.txt'),
        content: 'pwned',
        workspaceRoot: workspace,
      }),
    ).rejects.toThrow(/符号链接|重定向/)

    expect(await readFile(secretFile, 'utf8')).toBe('top-secret')
  })

  it('blocks symlinked file read/write and extension-blocking bypasses when file symlinks are supported', async () => {
    const { workspace, outside } = await createSandbox()
    const outsideTxt = join(outside, 'secret.txt')
    await writeFile(outsideTxt, 'outside-content', 'utf8')

    const insideEnv = join(workspace, '.env')
    await writeFile(insideEnv, 'API_KEY=123', 'utf8')
    const insidePem = join(workspace, 'private.pem')
    await writeFile(insidePem, 'PRIVATE KEY', 'utf8')

    const linkOutFile = join(workspace, 'escape.txt')
    if (await tryFileSymlink(outsideTxt, linkOutFile)) {
      await expect(
        acpReadTextFile({ path: linkOutFile, workspaceRoot: workspace }),
      ).rejects.toThrow(/符号链接|重定向/)

      await expect(
        acpWriteTextFile({ path: linkOutFile, content: 'mutated', workspaceRoot: workspace }),
      ).rejects.toThrow(/符号链接|重定向/)
      expect(await readFile(outsideTxt, 'utf8')).toBe('outside-content')
    }

    const maskedEnvLink = join(workspace, 'readme.txt')
    if (await tryFileSymlink(insideEnv, maskedEnvLink)) {
      await expect(
        acpReadTextFile({
          path: maskedEnvLink,
          workspaceRoot: workspace,
          blockedExtensions: new Set(['.env']),
        }),
      ).rejects.toThrow(/受限扩展名/)
    }

    const maskedPemLink = join(workspace, 'notes.txt')
    if (await tryFileSymlink(insidePem, maskedPemLink)) {
      await expect(
        acpReadTextFile({
          path: maskedPemLink,
          workspaceRoot: workspace,
          blockedExtensions: new Set(['.pem']),
        }),
      ).rejects.toThrow(/受限扩展名/)
    }
  })

  it('blocks dangling symlink writes', async () => {
    const { workspace, outside } = await createSandbox()
    const dangling = join(workspace, 'dangling.txt')
    const missingOutside = join(outside, 'created-via-dangling.txt')
    if (!(await tryFileSymlink(missingOutside, dangling))) return

    await expect(
      acpWriteTextFile({ path: dangling, content: 'pwned', workspaceRoot: workspace }),
    ).rejects.toThrow(/悬空符号链接|符号链接/)
    await expect(readFile(missingOutside, 'utf8')).rejects.toThrow()
  })

  it('allows symlinks that remain inside the workspace', async () => {
    const { workspace } = await createSandbox()
    const targetDir = join(workspace, 'real')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(targetDir, { recursive: true })
    await writeFile(join(targetDir, 'ok.txt'), 'safe', 'utf8')

    const linkDir = join(workspace, 'alias')
    await symlink(targetDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

    const resolved = await assertRealPathInsideWorkspace(join(linkDir, 'ok.txt'), workspace)
    expect(resolved).toContain('ok.txt')
    expect((await acpReadTextFile({ path: join(linkDir, 'ok.txt'), workspaceRoot: workspace })).content).toBe('safe')
  })

  it('bounds memory/read bytes on large files without corrupting UTF-8 boundaries', async () => {
    const { workspace } = await createSandbox()
    const largeFile = join(workspace, 'large.txt')
    // Each Chinese char is 3 bytes in UTF-8; 1024 is not divisible by 3 (1024 % 3 === 1),
    // ensuring the cap cuts directly inside a multi-byte UTF-8 character.
    const unit = '中文测试文本' // 6 chars = 18 bytes
    const payload = unit.repeat(30_000) // ~540 KB
    await writeFile(largeFile, payload, 'utf8')

    const res = await acpReadTextFile({
      path: largeFile,
      workspaceRoot: workspace,
      maxReadBytes: 1024,
    })

    expect(res.content).toContain('…[截断：文件过大]…')
    expect(res.content).not.toContain('\uFFFD')
    const head = res.content.split('\n\n…[截断：文件过大]…')[0] ?? ''
    expect(Buffer.byteLength(head, 'utf8')).toBeLessThanOrEqual(1024)
    expect(Buffer.byteLength(head, 'utf8')).toBeGreaterThan(1000)
  })
})
