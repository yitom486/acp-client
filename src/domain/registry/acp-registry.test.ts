import { describe, expect, it } from 'vitest'
import {
  parseAcpRegistryDocument,
  parseRegistryArchiveFormat,
  resolveAcpRegistryTargetKey,
  resolveSafeArchiveMemberPath,
  selectRegistryDistribution,
} from './acp-registry'

describe('domain/registry/acp-registry', () => {
  it('parses valid entries resiliently while skipping malformed agents', () => {
    const doc = parseAcpRegistryDocument({
      version: '1.0.0',
      agents: [
        {
          id: 'opencode',
          name: 'OpenCode',
          version: '2.4.3',
          distribution: {
            binary: {
              'linux-x86_64': {
                archive: 'https://example.com/opencode.tar.gz',
                cmd: './opencode',
                args: ['acp'],
                sha256: 'a'.repeat(64),
              },
            },
          },
        },
        // Malformed: invalid sha256 & no fallback distribution -> skipped silently
        {
          id: 'broken-agent',
          version: '1.0.0',
          distribution: {
            binary: {
              'linux-x86_64': {
                archive: 'https://example.com/broken.tar.gz',
                cmd: './broken',
                sha256: 'not-a-sha',
              },
            },
          },
        },
        {
          id: 'fast-agent',
          name: 'Fast Agent',
          version: '0.10.66',
          distribution: {
            uvx: { package: 'fast-agent-acp==0.10.66', args: ['-x'], env: { MODE: 'acp' } },
          },
        },
      ],
    })

    expect(doc.agents.map((a) => a.id)).toEqual(['opencode', 'fast-agent'])
    expect(doc.agents[0]?.distribution.binary?.['linux-x86_64']?.sha256).toBe('a'.repeat(64))
  })

  it('maps OS + arch to registry targets and validates archive cmd paths safely', () => {
    expect(resolveAcpRegistryTargetKey('darwin', 'arm64')).toBe('darwin-aarch64')
    expect(resolveAcpRegistryTargetKey('linux', 'x64')).toBe('linux-x86_64')
    expect(resolveAcpRegistryTargetKey('linux', 'x64', { musl: true })).toBe('linux-x86_64-musl')
    expect(resolveAcpRegistryTargetKey('win32', 'x64')).toBe('windows-x86_64')
    expect(resolveAcpRegistryTargetKey('freebsd', 'x64')).toBeNull()

    expect(resolveSafeArchiveMemberPath('./dist-package/cursor-agent')).toBe('dist-package/cursor-agent')
    expect(resolveSafeArchiveMemberPath('../escape')).toBeNull()
    expect(resolveSafeArchiveMemberPath('/etc/passwd')).toBeNull()
    expect(resolveSafeArchiveMemberPath('C:\\Windows\\cmd.exe')).toBeNull()

    expect(parseRegistryArchiveFormat('https://example.com/app.tar.gz?sig=1')).toBe('tar.gz')
    expect(parseRegistryArchiveFormat('https://example.com/app.zip')).toBe('zip')
    expect(parseRegistryArchiveFormat('https://example.com/app.dmg')).toBeNull()
  })

  it('prefers binary over npx/uvx and falls back from musl target to glibc binary', () => {
    const doc = parseAcpRegistryDocument({
      version: '1.0.0',
      agents: [
        {
          id: 'hybrid',
          name: 'Hybrid',
          version: '1.0.0',
          distribution: {
            binary: {
              'linux-x86_64': { archive: 'https://example.com/h.tar.gz', cmd: './hybrid', args: ['acp'] },
            },
            npx: { package: 'hybrid-acp@1.0.0', args: ['--acp'] },
          },
        },
      ],
    })
    const agent = doc.agents[0]!
    expect(selectRegistryDistribution(agent, 'linux-x86_64-musl')).toMatchObject({
      kind: 'binary',
      targetKey: 'linux-x86_64',
    })
    expect(selectRegistryDistribution(agent, 'darwin-aarch64')).toMatchObject({
      kind: 'npx',
      target: { package: 'hybrid-acp@1.0.0' },
    })
  })
})
