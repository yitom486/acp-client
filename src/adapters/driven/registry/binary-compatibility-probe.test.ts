import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { BinaryCompatibilityProbe } from './binary-compatibility-probe'

describe('BinaryCompatibilityProbe (size:mtime fingerprinted compatibility cache)', () => {
  it('caches ready/incompatible results until binary fingerprint changes on disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-probe-test-'))
    const binaryPath = join(dir, 'agy')
    try {
      writeFileSync(binaryPath, 'binary-v1')
      let now = 1_000_000
      let version = '1.5.5'

      const executor = vi.fn(async () => ({
        answered: true,
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version },
          agentCapabilities: { loadSession: true },
        },
      }))

      const probe = new BinaryCompatibilityProbe({
        retryAfterMs: 60_000,
        now: () => now,
        executor,
      })

      const first = await probe.probe({
        binaryPath,
        args: ['acp'],
        validateInitialize: (init) =>
          init.agentInfo?.name === 'Antigravity ACP Server' ? null : 'unexpected server',
      })
      expect(first.status).toBe('ready')
      expect(first.agentVersion).toBe('1.5.5')
      expect(executor).toHaveBeenCalledTimes(1)

      // Even well past retryAfterMs, compat 'ready' stays cached while binary fingerprint matches.
      now += 10 * 60_000
      const cached = await probe.probe({ binaryPath, args: ['acp'] })
      expect(cached.status).toBe('ready')
      expect(executor).toHaveBeenCalledTimes(1)

      // Upgrading binary changes size:mtime fingerprint -> invalidates cache automatically.
      writeFileSync(binaryPath, 'binary-v1.6.0-upgraded')
      version = '1.6.0'
      const upgraded = await probe.probe({ binaryPath, args: ['acp'] })
      expect(upgraded.status).toBe('ready')
      expect(upgraded.agentVersion).toBe('1.6.0')
      expect(executor).toHaveBeenCalledTimes(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('classifies auth errors as signed_out, incompatible assertions as incompatible, and supports forget()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-probe-states-'))
    const binaryPath = join(dir, 'agent-bin')
    try {
      writeFileSync(binaryPath, 'bin-content')
      let now = 2_000_000
      let signedIn = false

      const executor = vi.fn(async () => {
        if (!signedIn) {
          return {
            answered: true,
            error: Object.assign(new Error('Authentication required'), { code: -32000 }),
          }
        }
        return {
          answered: true,
          initialize: { protocolVersion: 1, agentInfo: { name: 'Other', version: '0.1.0' } },
        }
      })

      const probe = new BinaryCompatibilityProbe({
        retryAfterMs: 60_000,
        now: () => now,
        executor,
      })

      // Missing file returns unanswered without invoking executor.
      const missing = await probe.probe({ binaryPath: join(dir, 'nope'), args: ['acp'] })
      expect(missing.status).toBe('unanswered')
      expect(executor).toHaveBeenCalledTimes(0)

      const signedOut = await probe.probe({ binaryPath, args: ['acp'], checkSessions: true })
      expect(signedOut.status).toBe('signed_out')
      expect(executor).toHaveBeenCalledTimes(1)

      // After login, forget() forces an immediate re-probe.
      signedIn = true
      probe.forget(binaryPath)
      const incompatible = await probe.probe({
        binaryPath,
        args: ['acp'],
        checkSessions: true,
        validateInitialize: (init) =>
          init.agentInfo?.name === 'Expected' ? null : 'wrong agent name',
      })
      expect(incompatible.status).toBe('incompatible')
      expect(incompatible.reason).toBe('wrong agent name')
      expect(executor).toHaveBeenCalledTimes(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
