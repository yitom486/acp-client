import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AcpRegistryAgent } from '../../../domain/registry/acp-registry'
import { createBuiltinRuntimeRegistry } from '../runtimes/registry'
import { HttpAcpRegistryCatalog } from './acp-registry-catalog'
import { NodeManagedRuntimeInstaller } from './managed-runtime-installer'
import {
  createPluginFromRegistryAgent,
  registerRegistryAgents,
  resolveLocalOrManagedCommand,
} from './registry-plugin-factory'

describe('ACP Registry catalog, managed installer, and host-first plugin factory', () => {
  it('caches registry responses with TTL, persists disk snapshot, and falls back when offline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-registry-catalog-'))
    const cacheFile = join(dir, 'registry-cache.json')
    try {
      let currentTime = 1_000_000
      let shouldFail = false
      const fetchImpl = vi.fn(async () => {
        if (shouldFail) {
          return { ok: false, status: 503, json: async () => ({}) }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            version: '1.0.0',
            agents: [
              {
                id: 'kimi-code',
                name: 'Kimi Code',
                version: '1.2.0',
                distribution: {
                  npx: { package: 'kimi-acp@1.2.0', args: ['--acp'] },
                },
              },
            ],
          }),
        }
      })

      const catalog = new HttpAcpRegistryCatalog({
        ttlMs: 60_000,
        cacheFilePath: cacheFile,
        fetchImpl,
        now: () => currentTime,
      })

      expect(catalog.getCachedAgent('kimi-code')).toBeUndefined()
      const first = await catalog.listAgents()
      expect(first.map((a) => a.id)).toEqual(['kimi-code'])
      expect(fetchImpl).toHaveBeenCalledTimes(1)

      // Within TTL: served from cache without hitting network.
      currentTime += 10_000
      expect((await catalog.getAgent('kimi-code'))?.version).toBe('1.2.0')
      expect(fetchImpl).toHaveBeenCalledTimes(1)

      // Past TTL + network outage: falls back to last known snapshot.
      currentTime += 120_000
      shouldFail = true
      expect((await catalog.getAgent('kimi-code'))?.name).toBe('Kimi Code')
      expect(fetchImpl).toHaveBeenCalledTimes(2)

      // New process hydrates last known snapshot from disk even while offline.
      const coldCatalog = new HttpAcpRegistryCatalog({
        ttlMs: 60_000,
        cacheFilePath: cacheFile,
        fetchImpl,
        now: () => currentTime,
      })
      expect(coldCatalog.getCachedAgent('kimi-code')?.version).toBe('1.2.0')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('installs verified binary archives, rejects tampered checksums/symlinks, and prefers host PATH', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-managed-installer-'))
    try {
      const archiveBytes = Buffer.from('fake-tar-gz-payload')
      const validSha = createHash('sha256').update(archiveBytes).digest('hex')
      const agent: AcpRegistryAgent = {
        id: 'opencode',
        name: 'OpenCode',
        version: '2.4.3',
        distribution: {
          binary: {
            'linux-x86_64': {
              archive: 'https://example.com/opencode-linux-x64.tar.gz',
              cmd: './opencode',
              args: ['acp'],
              sha256: validSha,
            },
          },
        },
      }

      const fetchImpl = vi.fn(async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          archiveBytes.buffer.slice(archiveBytes.byteOffset, archiveBytes.byteOffset + archiveBytes.byteLength),
        text: async () => '',
      }))

      const installer = new NodeManagedRuntimeInstaller({
        rootDir: join(dir, 'runtimes'),
        platform: 'linux',
        arch: 'x64',
        fetchImpl,
        extractArchive: async ({ destDir }) => {
          writeFileSync(join(destDir, 'opencode'), '#!/bin/sh\necho ok\n')
        },
      })

      const installed = await installer.install(agent)
      expect(installed.version).toBe('2.4.3')
      expect(existsSync(installed.executablePath)).toBe(true)
      expect(installer.getInstalled('opencode')?.executablePath).toBe(installed.executablePath)

      // Re-installing same version hits local cache without downloading again.
      await installer.install(agent)
      expect(fetchImpl).toHaveBeenCalledTimes(1)

      // Host-first resolution: missing PATH -> falls back to managed copy.
      expect(
        resolveLocalOrManagedCommand({
          localCommands: ['opencode'],
          args: ['acp'],
          registryId: 'opencode',
          installer,
          platform: 'linux',
          env: { PATH: '' },
        }),
      ).toEqual({
        command: installed.executablePath,
        args: ['acp'],
        source: 'managed',
      })

      // Host-first resolution: once user installs opencode on PATH, host binary always wins.
      const hostBinDir = join(dir, 'host-bin')
      mkdirSync(hostBinDir, { recursive: true })
      writeFileSync(join(hostBinDir, 'opencode'), '#!/bin/sh\necho host\n')
      expect(
        resolveLocalOrManagedCommand({
          localCommands: ['opencode'],
          args: ['acp'],
          registryId: 'opencode',
          installer,
          platform: 'linux',
          env: { PATH: hostBinDir },
        }),
      ).toEqual({
        command: 'opencode',
        args: ['acp'],
        source: 'local',
      })

      // Tampered SHA-256 is rejected.
      await expect(
        installer.install({
          ...agent,
          id: 'tampered',
          distribution: {
            binary: {
              'linux-x86_64': {
                ...agent.distribution.binary!['linux-x86_64']!,
                sha256: 'f'.repeat(64),
              },
            },
          },
        }),
      ).rejects.toThrow(/SHA-256 mismatch/)

      // Symlink escaping extract directory is rejected.
      const outsideFile = join(dir, 'outside-secret')
      writeFileSync(outsideFile, 'secret')
      const escapeInstaller = new NodeManagedRuntimeInstaller({
        rootDir: join(dir, 'runtimes-escape'),
        platform: 'linux',
        arch: 'x64',
        fetchImpl,
        extractArchive: async ({ destDir }) => {
          symlinkSync(outsideFile, join(destDir, 'opencode'))
        },
      })
      await expect(escapeInstaller.install(agent)).rejects.toThrow(/escapes staging directory/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('registers official Registry agents without overwriting curated built-in plugins', () => {
    const registry = createBuiltinRuntimeRegistry()
    const originalOpencode = registry.get('opencode')

    const agents: AcpRegistryAgent[] = [
      {
        id: 'opencode',
        name: 'OpenCode Registry',
        version: '2.4.3',
        distribution: {
          binary: {
            'linux-x86_64': { archive: 'https://example.com/opencode.tar.gz', cmd: './opencode', args: ['acp'] },
          },
        },
      },
      {
        id: 'goose',
        name: 'Goose',
        version: '1.5.0',
        distribution: {
          npx: { package: 'goose-acp@1.5.0', args: ['--acp'], env: { GOOSE_MODE: 'acp' } },
        },
      },
    ]

    const result = registerRegistryAgents(registry, agents, {
      platform: 'linux',
      arch: 'x64',
      npxCommand: 'bunx',
    })

    expect(result.skipped).toContain('opencode')
    expect(result.registered).toContain('goose')
    // Existing curated built-in plugin remains untouched.
    expect(registry.get('opencode')).toBe(originalOpencode)

    const goose = registry.get('goose')
    expect(goose?.manifest.command).toBe('bunx')
    expect(goose?.manifest.args).toEqual(['-y', 'goose-acp@1.5.0', '--acp'])
    expect(goose?.spawn?.getSpawnEnv?.()).toEqual({ env: { GOOSE_MODE: 'acp' }, envRemove: [] })

    const uvxPlugin = createPluginFromRegistryAgent(
      {
        id: 'fast-agent',
        name: 'fast-agent',
        version: '0.10.66',
        distribution: {
          uvx: { package: 'fast-agent-acp==0.10.66', args: ['-x'] },
        },
      },
      { platform: 'linux', arch: 'x64' },
    )
    expect(uvxPlugin?.manifest.command).toBe('uvx')
    expect(uvxPlugin?.manifest.args).toEqual(['fast-agent-acp==0.10.66', '-x'])
  })
})
