import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const spawnSpy = vi.hoisted(() => ({
  spawnSync: vi.fn(() => {
    throw new Error('discoverLocalRuntimes must never call spawnSync')
  }),
}))

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>()
  return {
    ...actual,
    spawnSync: spawnSpy.spawnSync,
  }
})

import { emptyAcpAuthPreflight } from '../../../domain/contracts'
import {
  discoverLocalRuntime,
  discoverLocalRuntimes,
  partitionDiscoveredRuntimes,
  selectPreferredRuntime,
} from './local-runtime-discovery'

const hostPlatform = process.platform
const hostArch = process.arch
const exe = (name: string) => (hostPlatform === 'win32' ? `${name}.exe` : name)

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acp-discovery-'))
  tempDirs.push(dir)
  return dir
}

function touchFile(filePath: string, content = ''): string {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
  return filePath
}

afterEach(() => {
  spawnSpy.spawnSync.mockClear()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('local-runtime-discovery', () => {
  it('prefers codex-native when codex CLI exists and falls back to codex-acp when only bunx exists', () => {
    const root = makeTempDir()
    const binDir = join(root, 'bin')
    const codexBin = touchFile(join(binDir, exe('codex')))
    const bunxBin = touchFile(join(binDir, exe('bunx')))

    const withCodex = discoverLocalRuntimes({
      platform: hostPlatform,
      arch: hostArch,
      home: root,
      env: { PATH: binDir },
      resolvePackage: () => null,
      authOverrides: {
        'codex-native': () => ({ ...emptyAcpAuthPreflight(), looksLoggedIn: true }),
        'codex-acp': () => ({ ...emptyAcpAuthPreflight(), looksLoggedIn: true }),
      },
    })

    const codexNative = withCodex.runtimes.find((r) => r.id === 'codex-native')
    const codexAcp = withCodex.runtimes.find((r) => r.id === 'codex-acp')
    expect(codexNative).toMatchObject({
      installed: true,
      launchKind: 'native-cli',
      availability: 'ready',
      commandPath: codexBin,
    })
    expect(codexAcp).toMatchObject({
      installed: true,
      launchKind: 'bunx-bridge',
      availability: 'bridge_fallback',
      commandPath: bunxBin,
    })
    expect(selectPreferredRuntime(withCodex.runtimes, ['codex-native', 'codex-acp'])?.id).toBe('codex-native')

    // Remove codex CLI, keep only bunx -> falls back to codex-acp
    rmSync(codexBin)
    const withoutCodex = discoverLocalRuntimes({
      platform: hostPlatform,
      arch: hostArch,
      home: root,
      env: { PATH: binDir },
      resolvePackage: () => null,
    })
    expect(withoutCodex.runtimes.find((r) => r.id === 'codex-native')).toMatchObject({
      installed: false,
      availability: 'not_installed',
    })
    expect(selectPreferredRuntime(withoutCodex.runtimes, ['codex-native', 'codex-acp'])?.id).toBe('codex-acp')
    expect(spawnSpy.spawnSync).not.toHaveBeenCalled()
  })

  it('evaluates claude-sdk matrix across JS shell, local CLI, and platform binary packages', () => {
    const root = makeTempDir()
    const binDir = join(root, 'bin')
    const claudeBin = touchFile(join(binDir, exe('claude')))
    const platformPkgName = `@anthropic-ai/claude-agent-sdk-${hostPlatform}-${hostArch}/package.json`

    // 1. JS shell + local CLI (no platform binary) -> installed & ready
    const jsPlusCli = discoverLocalRuntime('claude-sdk', {
      platform: hostPlatform,
      arch: hostArch,
      home: root,
      env: { PATH: binDir },
      resolvePackage: (spec) => (spec === '@anthropic-ai/claude-agent-sdk' ? '/pkg/sdk/index.js' : null),
      authOverrides: {
        'claude-sdk': () => ({ ...emptyAcpAuthPreflight(), looksLoggedIn: true }),
      },
    })
    expect(jsPlusCli).toMatchObject({
      id: 'claude-sdk',
      launchKind: 'sdk',
      sdkInstalled: true,
      installed: true,
      availability: 'ready',
      commandPath: claudeBin,
    })

    // 2. JS shell + bundled platform binary (no local CLI) -> installed & needs_auth when logged out
    const jsPlusPlatform = discoverLocalRuntime('claude-sdk', {
      platform: hostPlatform,
      arch: hostArch,
      home: root,
      env: { PATH: '' },
      resolvePackage: (spec) => {
        if (spec === '@anthropic-ai/claude-agent-sdk') return '/pkg/sdk/index.js'
        if (spec === platformPkgName) return '/pkg/platform/package.json'
        return null
      },
      authOverrides: {
        'claude-sdk': () => emptyAcpAuthPreflight(),
      },
    })
    expect(jsPlusPlatform).toMatchObject({
      id: 'claude-sdk',
      sdkInstalled: true,
      installed: true,
      availability: 'needs_auth',
      commandPath: '/pkg/platform/package.json',
    })

    // 3. JS shell missing -> not_installed even if local CLI exists
    const noSdk = discoverLocalRuntime('claude-sdk', {
      platform: hostPlatform,
      arch: hostArch,
      home: root,
      env: { PATH: binDir },
      resolvePackage: () => null,
    })
    expect(noSdk).toMatchObject({
      sdkInstalled: false,
      installed: false,
      availability: 'not_installed',
    })

    // 4. JS shell present, neither local CLI nor platform binary -> not_installed
    const sdkOnly = discoverLocalRuntime('claude-sdk', {
      platform: hostPlatform,
      arch: hostArch,
      home: root,
      env: { PATH: '' },
      resolvePackage: (spec) => (spec === '@anthropic-ai/claude-agent-sdk' ? '/pkg/sdk/index.js' : null),
    })
    expect(sdkOnly).toMatchObject({
      sdkInstalled: true,
      installed: false,
      availability: 'not_installed',
    })
  })

  it('discovers antigravity-cli, opencode, deepseek blockers, and partitions groups', () => {
    const root = makeTempDir()
    const agyBin = touchFile(join(root, '.local', 'bin', exe('agy')))
    const opencodeBin = touchFile(
      hostPlatform === 'win32'
        ? join(root, 'Local', 'opencode', 'opencode.exe')
        : join(root, '.opencode', 'bin', 'opencode'),
    )
    const bunxBin = touchFile(join(root, '.bun', 'bin', exe('bunx')))

    const snapshot = discoverLocalRuntimes({
      platform: hostPlatform,
      arch: hostArch,
      home: root,
      env:
        hostPlatform === 'win32'
          ? { PATH: '', USERPROFILE: root, LOCALAPPDATA: join(root, 'Local') }
          : { PATH: '' },
      resolvePackage: () => null,
      authOverrides: {
        opencode: () => emptyAcpAuthPreflight(),
      },
    })

    expect(snapshot.runtimes.find((r) => r.id === 'antigravity-cli')).toMatchObject({
      installed: true,
      launchKind: 'acp-cli',
      availability: 'ready',
      commandPath: agyBin,
    })
    expect(snapshot.runtimes.find((r) => r.id === 'opencode')).toMatchObject({
      installed: true,
      launchKind: 'acp-cli',
      availability: 'needs_auth',
      commandPath: opencodeBin,
    })
    expect(snapshot.runtimes.find((r) => r.id === 'codex-acp')).toMatchObject({
      installed: true,
      commandPath: bunxBin,
      availability: 'bridge_fallback',
    })
    expect(snapshot.runtimes.find((r) => r.id === 'deepseek')).toMatchObject({
      availability: 'blocked',
      blocker: expect.stringContaining('DEEPSEEK_API_KEY'),
    })

    const { available, more } = partitionDiscoveredRuntimes(snapshot.runtimes)
    expect(available.map((r) => r.id)).toEqual(expect.arrayContaining(['antigravity-cli', 'opencode']))
    expect(more.map((r) => r.id)).toEqual(expect.arrayContaining(['codex-acp', 'deepseek', 'claude-sdk']))
    expect(spawnSpy.spawnSync).not.toHaveBeenCalled()
  })
})
