import { realpathSync } from 'node:fs'
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { HostFsPort } from '../../../ports'

export const ACP_FS_MAX_READ_BYTES = 2 * 1024 * 1024

function normalizeForBoundaryCheck(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

function isWithinBoundary(target: string, root: string): boolean {
  const normRoot = normalizeForBoundaryCheck(root)
  const normTarget = normalizeForBoundaryCheck(target)
  const rootWithSep = normRoot.endsWith(sep) ? normRoot : normRoot + sep
  return normTarget === normRoot || normTarget.startsWith(rootWithSep)
}

export function assertPathInsideWorkspace(filePath: string, workspaceRoot: string): string {
  const root = resolve(workspaceRoot)
  const target = resolve(filePath)
  if (!isWithinBoundary(target, root)) {
    throw new Error(`路径不在工作区内: ${filePath}`)
  }
  return target
}

export function assertRealPathInsideWorkspaceSync(filePath: string, workspaceRoot: string): string {
  const target = assertPathInsideWorkspace(filePath, workspaceRoot)
  const realRoot = realpathSync(resolve(workspaceRoot))
  const realTarget = realpathSync(target)
  if (!isWithinBoundary(realTarget, realRoot)) {
    throw new Error(`路径超出工作区边界（符号链接或重定向）: ${filePath}`)
  }
  return realTarget
}

export async function assertRealPathInsideWorkspace(
  filePath: string,
  workspaceRoot: string,
  options?: { mustExist?: boolean },
): Promise<string> {
  const target = assertPathInsideWorkspace(filePath, workspaceRoot)
  const realRoot = await realpath(resolve(workspaceRoot))

  if (options?.mustExist !== false) {
    const realTarget = await realpath(target)
    if (!isWithinBoundary(realTarget, realRoot)) {
      throw new Error(`路径超出工作区边界（符号链接或重定向）: ${filePath}`)
    }
    return realTarget
  }

  let existingStat: Awaited<ReturnType<typeof lstat>> | null = null
  try {
    existingStat = await lstat(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  if (existingStat) {
    let realTarget: string
    try {
      realTarget = await realpath(target)
    } catch (error) {
      if (existingStat.isSymbolicLink() && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`拒绝写入悬空符号链接: ${filePath}`)
      }
      throw error
    }
    if (!isWithinBoundary(realTarget, realRoot)) {
      throw new Error(`路径超出工作区边界（符号链接或重定向）: ${filePath}`)
    }
    return realTarget
  }

  const missingSegments: string[] = []
  let cursor = target
  while (true) {
    let st: Awaited<ReturnType<typeof lstat>> | null = null
    try {
      st = await lstat(cursor)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (st) {
      let realAncestor: string
      try {
        realAncestor = await realpath(cursor)
      } catch (error) {
        if (st.isSymbolicLink() && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error(`拒绝写入悬空符号链接: ${filePath}`)
        }
        throw error
      }
      if (!isWithinBoundary(realAncestor, realRoot)) {
        throw new Error(`路径超出工作区边界（符号链接或重定向）: ${filePath}`)
      }
      const finalTarget = join(realAncestor, ...missingSegments.reverse())
      if (!isWithinBoundary(finalTarget, realRoot)) {
        throw new Error(`路径超出工作区边界（符号链接或重定向）: ${filePath}`)
      }
      return finalTarget
    }
    const parent = dirname(cursor)
    if (parent === cursor) {
      throw new Error(`工作区祖先目录不存在: ${filePath}`)
    }
    missingSegments.push(basename(cursor))
    cursor = parent
  }
}

function isBlockedFileExtension(filePath: string, blockedExtensions?: ReadonlySet<string>): boolean {
  if (!blockedExtensions || blockedExtensions.size === 0) return false
  const ext = extname(filePath).toLowerCase()
  if (ext && blockedExtensions.has(ext)) return true
  if (!ext) {
    const base = basename(filePath).toLowerCase()
    if (base.startsWith('.') && blockedExtensions.has(base)) return true
  }
  return false
}

export async function acpReadTextFile(params: {
  path: string
  workspaceRoot: string
  line?: number
  limit?: number
  maxReadBytes?: number
  blockedExtensions?: ReadonlySet<string>
}): Promise<{ content: string }> {
  if (isBlockedFileExtension(params.path, params.blockedExtensions)) {
    throw new Error(`拒绝按文本读取受限扩展名文件：${params.path}`)
  }
  const realAbs = await assertRealPathInsideWorkspace(params.path, params.workspaceRoot, { mustExist: true })
  if (isBlockedFileExtension(realAbs, params.blockedExtensions)) {
    throw new Error(`拒绝按文本读取受限扩展名文件：${params.path}`)
  }

  const maxBytes =
    typeof params.maxReadBytes === 'number' && params.maxReadBytes > 0
      ? Math.max(1, Math.floor(params.maxReadBytes))
      : ACP_FS_MAX_READ_BYTES

  const fh = await open(realAbs, 'r')
  let combined: Buffer
  let totalRead = 0
  try {
    const st = await fh.stat()
    if (!st.isFile()) {
      throw new Error(`目标不是普通文件: ${params.path}`)
    }
    const chunkSize = Math.min(64 * 1024, maxBytes + 1)
    const chunks: Buffer[] = []
    while (totalRead <= maxBytes) {
      const toRead = Math.min(chunkSize, maxBytes + 1 - totalRead)
      const buf = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await fh.read(buf, 0, toRead, null)
      if (bytesRead === 0) break
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead))
      totalRead += bytesRead
    }
    combined = Buffer.concat(chunks, totalRead)
  } finally {
    await fh.close()
  }

  const truncated = combined.byteLength > maxBytes
  const slice = truncated ? combined.subarray(0, maxBytes) : combined
  const decoder = new StringDecoder('utf8')
  let content = decoder.write(slice)
  if (truncated) {
    content += '\n\n…[截断：文件过大]…'
  } else {
    content += decoder.end()
  }

  if (typeof params.line === 'number' && params.line > 0) {
    const lines = content.split('\n')
    const start = params.line - 1
    const limit = typeof params.limit === 'number' && params.limit > 0 ? params.limit : lines.length
    content = lines.slice(start, start + limit).join('\n')
  }

  return { content }
}

export async function acpWriteTextFile(params: {
  path: string
  content: string
  workspaceRoot: string
}): Promise<Record<string, never>> {
  const realAbs = await assertRealPathInsideWorkspace(params.path, params.workspaceRoot, { mustExist: false })
  await mkdir(dirname(realAbs), { recursive: true })
  await writeFile(realAbs, params.content, 'utf-8')
  return {}
}

export function createNodeHostFs(): HostFsPort {
  return {
    readTextFile: acpReadTextFile,
    writeTextFile: acpWriteTextFile,
  }
}
