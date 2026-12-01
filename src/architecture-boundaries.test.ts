import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC_ROOT = resolve(__dirname)

function walkProductionTs(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      out.push(...walkProductionTs(full))
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.spec.ts')) {
      out.push(full)
    }
  }
  return out
}

const REGEX_PREFIX_CHARS = new Set([
  '=', '(', '[', ',', ':', ';', '!', '?', '&', '|', '^', '~', '+', '-', '*', '/', '%', '{', '}',
])
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'export', 'default',
])

function canPrecedeRegex(out: string[]): boolean {
  let j = out.length - 1
  while (j >= 0 && /\s/.test(out[j]!)) j -= 1
  if (j < 0) return true
  const ch = out[j]!
  if (REGEX_PREFIX_CHARS.has(ch)) return true
  if (ch === '>' && j > 0 && out[j - 1] === '=') return true
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let start = j
    while (start > 0 && /[A-Za-z0-9_$]/.test(out[start - 1]!)) start -= 1
    const word = out.slice(start, j + 1).join('')
    return REGEX_PREFIX_KEYWORDS.has(word)
  }
  return false
}

function stripCommentsPreservingStrings(source: string): string {
  const out: string[] = []
  let i = 0
  const n = source.length

  const scanQuoted = (quote: string) => {
    out.push(quote)
    i += 1
    while (i < n) {
      const ch = source[i]!
      out.push(ch)
      i += 1
      if (ch === '\\' && i < n) {
        out.push(source[i]!)
        i += 1
        continue
      }
      if (ch === quote) break
    }
  }

  const scanRegex = () => {
    out.push('/')
    i += 1
    let inClass = false
    while (i < n) {
      const ch = source[i]!
      out.push(ch)
      i += 1
      if (ch === '\\' && i < n) {
        out.push(source[i]!)
        i += 1
        continue
      }
      if (ch === '[') inClass = true
      else if (ch === ']') inClass = false
      else if (ch === '/' && !inClass) break
      else if (ch === '\n' || ch === '\r') break
    }
  }

  const scanTemplate = () => {
    out.push('`')
    i += 1
    while (i < n) {
      const ch = source[i]!
      if (ch === '\\' && i + 1 < n) {
        out.push(ch, source[i + 1]!)
        i += 2
        continue
      }
      if (ch === '`') {
        out.push('`')
        i += 1
        return
      }
      if (ch === '$' && source[i + 1] === '{') {
        out.push('${')
        i += 2
        scanCodeUntilCloseBrace()
        continue
      }
      out.push(ch)
      i += 1
    }
  }

  const scanCodeUntilCloseBrace = () => {
    let braceDepth = 1
    while (i < n && braceDepth > 0) {
      const ch = source[i]!
      if (ch === '{') {
        braceDepth += 1
        out.push(ch)
        i += 1
        continue
      }
      if (ch === '}') {
        braceDepth -= 1
        out.push(ch)
        i += 1
        continue
      }
      scanNextToken()
    }
  }

  const scanNextToken = () => {
    const ch = source[i]!
    if (ch === '/' && source[i + 1] === '/') {
      i += 2
      while (i < n && source[i] !== '\n') i += 1
      return
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i += 1
      if (i < n) i += 2
      out.push(' ')
      return
    }
    if (ch === "'" || ch === '"') {
      scanQuoted(ch)
      return
    }
    if (ch === '`') {
      scanTemplate()
      return
    }
    if (ch === '/' && canPrecedeRegex(out)) {
      scanRegex()
      return
    }
    out.push(ch)
    i += 1
  }

  while (i < n) scanNextToken()
  return out.join('')
}

const IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g

const DYNAMIC_IMPORT_RE =
  /\bimport\s*\(\s*('[^'\r\n]+'|"[^"\r\n]+"|\x60(?:(?!\$\{)[^\x60\r\n])+\x60)\s*(?=[,)])/g

function extractSpecifiers(source: string): string[] {
  const cleaned = stripCommentsPreservingStrings(source)
  const specifiers: string[] = []
  for (const match of cleaned.matchAll(IMPORT_RE)) {
    const spec = match[1] ?? match[2]
    if (spec) specifiers.push(spec)
  }
  for (const match of cleaned.matchAll(DYNAMIC_IMPORT_RE)) {
    specifiers.push(match[1].slice(1, -1))
  }
  return specifiers
}

function toPosix(pathValue: string): string {
  return pathValue.split(sep).join('/')
}

function resolveLayerPath(fromFile: string, specifier: string): string {
  if (!specifier.startsWith('.')) return specifier
  const resolved = resolve(dirname(fromFile), specifier)
  return toPosix(relative(SRC_ROOT, resolved))
}

const FORBIDDEN_CORE_EXTERNALS = [
  /^node:/,
  /^(?:fs|path|os|crypto|child_process|net|http|https|stream|readline|util|url)$/,
  /^@agentclientprotocol\/sdk/,
]

function isUnderLayer(target: string, layer: string): boolean {
  return target === layer || target.startsWith(`${layer}/`)
}

describe('Hexagonal architecture dependency boundaries', () => {
  const prodFiles = walkProductionTs(SRC_ROOT)

  it('finds literal dynamic imports alongside static imports', () => {
    const source = [
      "import type { AcpRuntimeInfo } from '../domain/contracts'",
      "await import('node:fs')",
      'await import (\n  "../adapters/driven/transport/sdk-client",\n)',
      'await import(`./local-module`)',
      'await import(`./${runtime}`)',
    ].join('\n')
    expect(extractSpecifiers(source)).toEqual([
      '../domain/contracts',
      'node:fs',
      '../adapters/driven/transport/sdk-client',
      './local-module',
    ])
  })

  it('ignores commented-out imports while preserving imports split by inline comments', () => {
    const source = [
      "// import { readFile } from 'node:fs'",
      "/* import { spawn } from 'node:child_process' */",
      "import /* inline */ { ok } from './contracts'",
      "const url = 'http://example.com /* not a comment */'",
      'const re = /foo\\/\\*bar/',
      "const s = `// ${'ok'}`",
    ].join('\n')
    expect(extractSpecifiers(source)).toEqual(['./contracts'])
  })

  it('src/index.ts (Core API entrypoint) never imports src/adapters/driven/** directly', () => {
    const indexFile = join(SRC_ROOT, 'index.ts')
    const violations: string[] = []
    for (const spec of extractSpecifiers(readFileSync(indexFile, 'utf8'))) {
      const target = resolveLayerPath(indexFile, spec)
      if (target.startsWith('adapters/driven/')) {
        violations.push(`index.ts -> ${target}`)
      }
    }
    expect(violations).toEqual([])
  })

  it('src/domain/** is pure: zero Node IO, zero ACP SDK, zero outer layers', () => {
    const violations: string[] = []
    for (const file of prodFiles) {
      const rel = toPosix(relative(SRC_ROOT, file))
      if (!rel.startsWith('domain/')) continue
      for (const spec of extractSpecifiers(readFileSync(file, 'utf8'))) {
        const target = resolveLayerPath(file, spec)
        if (FORBIDDEN_CORE_EXTERNALS.some((re) => re.test(spec))) {
          violations.push(`${rel} -> ${spec}`)
        } else if (!isUnderLayer(target, 'domain')) {
          violations.push(`${rel} -> ${target}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('src/ports/** depends only on domain/ and ports/ (zero Node IO, zero ACP SDK)', () => {
    const violations: string[] = []
    for (const file of prodFiles) {
      const rel = toPosix(relative(SRC_ROOT, file))
      if (!rel.startsWith('ports/')) continue
      for (const spec of extractSpecifiers(readFileSync(file, 'utf8'))) {
        const target = resolveLayerPath(file, spec)
        if (FORBIDDEN_CORE_EXTERNALS.some((re) => re.test(spec))) {
          violations.push(`${rel} -> ${spec}`)
        } else if (!isUnderLayer(target, 'domain') && !isUnderLayer(target, 'ports')) {
          violations.push(`${rel} -> ${target}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('src/application/** depends only on domain/, ports/, and application/ (zero Node IO, zero adapters/SDK)', () => {
    const violations: string[] = []
    for (const file of prodFiles) {
      const rel = toPosix(relative(SRC_ROOT, file))
      if (!rel.startsWith('application/')) continue
      for (const spec of extractSpecifiers(readFileSync(file, 'utf8'))) {
        const target = resolveLayerPath(file, spec)
        if (FORBIDDEN_CORE_EXTERNALS.some((re) => re.test(spec))) {
          violations.push(`${rel} -> ${spec}`)
        } else if (
          !isUnderLayer(target, 'domain') &&
          !isUnderLayer(target, 'ports') &&
          !isUnderLayer(target, 'application')
        ) {
          violations.push(`${rel} -> ${target}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('src/adapters/driving/** never imports src/adapters/driven/** directly', () => {
    const violations: string[] = []
    for (const file of prodFiles) {
      const rel = toPosix(relative(SRC_ROOT, file))
      if (!rel.startsWith('adapters/driving/')) continue
      for (const spec of extractSpecifiers(readFileSync(file, 'utf8'))) {
        const target = resolveLayerPath(file, spec)
        if (target.startsWith('adapters/driven/')) {
          violations.push(`${rel} -> ${target}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('runtime plugins under src/adapters/driven/runtimes/<id>/ do not cross-import sibling runtimes', () => {
    const violations: string[] = []
    for (const file of prodFiles) {
      const rel = toPosix(relative(SRC_ROOT, file))
      const match = rel.match(/^adapters\/driven\/runtimes\/([^/]+)\//)
      if (!match) continue
      const owner = match[1]
      if (owner === '_shared') continue
      for (const spec of extractSpecifiers(readFileSync(file, 'utf8'))) {
        const target = resolveLayerPath(file, spec)
        const targetMatch = target.match(/^adapters\/driven\/runtimes\/([^/]+)(?:\/|$)/)
        if (!targetMatch) continue
        const targetPlugin = targetMatch[1]
        if (targetPlugin !== owner && targetPlugin !== '_shared') {
          violations.push(`${rel} -> ${target}`)
        }
      }
    }
    expect(violations).toEqual([])
  })
})
