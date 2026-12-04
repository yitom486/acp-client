import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { antigravityCliRuntimePlugin, resolveAntigravityCliCommand } from './index'

describe('antigravityCliRuntimePlugin（官方 agy acp 插件）', () => {
  it('暴露完整契约（tryDirectSessionFirst、orderAuthMethods、canSkipInteractiveAuth、probeQuota）', async () => {
    expect(antigravityCliRuntimePlugin.id).toBe('antigravity-cli')
    expect(antigravityCliRuntimePlugin.auth?.tryDirectSessionFirst).toBe(true)
    const methods = [{ id: 'oauth-personal' }]
    expect(antigravityCliRuntimePlugin.auth?.orderAuthMethods?.(methods)).toBe(methods)
    expect(antigravityCliRuntimePlugin.auth?.canSkipInteractiveAuth?.('oauth-personal')).toBe(false)
    expect(typeof antigravityCliRuntimePlugin.quota?.probeQuota).toBe('function')
    expect(
      await antigravityCliRuntimePlugin.quota!.probeQuota({
        env: { PATH: '', AGY_PATH: '/nonexistent-acp-test/agy' },
        home: '/nonexistent-acp-test-home',
      }),
    ).toBeNull()
  })

  it('resolveAntigravityCliCommand 探测 PATH 与标准安装目录，缺失时返回 null', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-cli-resolve-'))
    try {
      const pathDir = join(root, 'path-bin')
      mkdirSync(pathDir, { recursive: true })
      writeFileSync(join(pathDir, 'agy'), '#!/bin/sh\n')

      expect(
        resolveAntigravityCliCommand({ platform: 'linux', env: { PATH: pathDir }, home: root }),
      ).toEqual({ command: 'agy', args: ['acp'] })

      const homeLocalDir = join(root, '.local', 'bin')
      mkdirSync(homeLocalDir, { recursive: true })
      const homeBin = join(homeLocalDir, 'agy')
      writeFileSync(homeBin, '#!/bin/sh\n')

      expect(
        resolveAntigravityCliCommand({ platform: 'linux', env: { PATH: '' }, home: root }),
      ).toEqual({ command: homeBin, args: ['acp'] })

      expect(
        resolveAntigravityCliCommand({
          platform: 'linux',
          env: { PATH: '' },
          home: join(root, 'empty-home'),
        }),
      ).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('Windows 探测优先命中 %LOCALAPPDATA%\\agy\\bin\\agy.exe，并兼容旧目录与缺失返回 null', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-cli-win-resolve-'))
    try {
      const localAppData = join(root, 'AppData', 'Local')
      const userProfile = root
      const officialBin = join(localAppData, 'agy', 'bin', 'agy.exe')
      const legacyBin = join(localAppData, 'antigravity', 'agy.exe')
      const profileBin = join(userProfile, '.local', 'bin', 'agy.exe')

      mkdirSync(join(localAppData, 'antigravity'), { recursive: true })
      writeFileSync(legacyBin, '')
      expect(
        resolveAntigravityCliCommand({
          platform: 'win32',
          env: { PATH: '', LOCALAPPDATA: localAppData, USERPROFILE: userProfile },
          home: root,
        }),
      ).toEqual({ command: legacyBin, args: ['acp'] })

      mkdirSync(join(localAppData, 'agy', 'bin'), { recursive: true })
      writeFileSync(officialBin, '')
      expect(
        resolveAntigravityCliCommand({
          platform: 'win32',
          env: { PATH: '', LOCALAPPDATA: localAppData, USERPROFILE: userProfile },
          home: root,
        }),
      ).toEqual({ command: officialBin, args: ['acp'] })

      rmSync(officialBin)
      rmSync(legacyBin)
      mkdirSync(join(userProfile, '.local', 'bin'), { recursive: true })
      writeFileSync(profileBin, '')
      expect(
        resolveAntigravityCliCommand({
          platform: 'win32',
          env: { PATH: '', LOCALAPPDATA: localAppData, USERPROFILE: userProfile },
          home: root,
        }),
      ).toEqual({ command: profileBin, args: ['acp'] })

      rmSync(profileBin)
      expect(
        resolveAntigravityCliCommand({
          platform: 'win32',
          env: { PATH: '', LOCALAPPDATA: localAppData, USERPROFILE: userProfile },
          home: root,
        }),
      ).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
