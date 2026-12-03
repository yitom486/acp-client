import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  clearClaudeCliFlagCache,
  createClaudeNativePlugin,
  probeClaudeCliFlags,
} from '../runtimes/claude/claude-native'
import { probeCodexQuota } from '../runtimes/codex/quota'
import {
  deleteClaudeDiskSession,
  encodeClaudeProjectDir,
  listClaudeDiskSessions,
  readClaudeTranscriptMessages,
} from './claude-transcript-store'

describe('Codex live RPC quota reuse & Claude disk transcripts / CLI flag probe', () => {
  it('reuses live codex-native requestAgent for account/rateLimits/read without spawning a new process', async () => {
    const requestAgent = vi.fn(async (method: string) => {
      if (method === 'account/read') {
        return { account: { email: 'dev@example.com', planType: 'pro', type: 'chatgpt' } }
      }
      if (method === 'account/rateLimits/read') {
        return {
          rateLimits: {
            primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1700000000 },
            secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1700500000 },
            credits: { unlimited: false, balance: '12.50' },
          },
        }
      }
      return null
    })

    const quota = await probeCodexQuota({
      runtimeId: 'codex-native',
      requestAgent: requestAgent as <T = unknown>(method: string, params?: unknown) => Promise<T>,
    })

    expect(requestAgent).toHaveBeenCalledWith('account/read', { refreshToken: false })
    expect(requestAgent).toHaveBeenCalledWith('account/rateLimits/read', {})
    expect(quota).toMatchObject({
      runtimeId: 'codex-native',
      status: 'ok',
      account: { email: 'dev@example.com', plan: 'ChatGPT pro' },
      primaryWindow: { label: '5h limit', percentLeft: 75, usedPercent: 25 },
      secondaryWindow: { label: 'Weekly limit', percentLeft: 60, usedPercent: 40 },
      credits: { unlimited: false, balance: '12.50' },
    })
  })

  it('lists, replays, and safely deletes Claude Code disk transcripts while blocking path traversal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-claude-transcripts-'))
    const workspace = join(dir, 'repo')
    const configDir = join(dir, 'claude-config')
    const projectDir = join(configDir, 'projects', encodeClaudeProjectDir(workspace))
    mkdirSync(workspace, { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    const sessionId = 'sess-abc-123'
    const jsonl = [
      JSON.stringify({
        type: 'user',
        cwd: workspace,
        message: { role: 'user', content: [{ type: 'text', text: 'Refactor auth middleware' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done refactoring auth.' }] },
      }),
    ].join('\n')
    writeFileSync(join(projectDir, `${sessionId}.jsonl`), jsonl, 'utf8')

    try {
      const listed = listClaudeDiskSessions({ cwd: workspace, claudeConfigDir: configDir })
      expect(listed).toHaveLength(1)
      expect(listed[0]).toMatchObject({
        sessionId,
        cwd: workspace,
        title: 'Refactor auth middleware',
      })

      const messages = readClaudeTranscriptMessages(sessionId, {
        cwd: workspace,
        claudeConfigDir: configDir,
      })
      expect(messages).toEqual([
        { role: 'user', text: 'Refactor auth middleware' },
        { role: 'agent', text: 'Done refactoring auth.' },
      ])

      // Path traversal must be rejected.
      expect(
        deleteClaudeDiskSession('../evil', { cwd: workspace, claudeConfigDir: configDir }),
      ).toBe(false)
      expect(
        deleteClaudeDiskSession(sessionId, { cwd: workspace, claudeConfigDir: configDir }),
      ).toBe(true)
      expect(listClaudeDiskSessions({ cwd: workspace, claudeConfigDir: configDir })).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('probes claude --help flags by binary fingerprint and appends --resume/--fork-session in createClaudeNativePlugin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-claude-flags-'))
    const isWindows = process.platform === 'win32'
    const oldClaude = isWindows ? 'claude-old.cmd' : 'claude-old'
    const help = 'Usage: claude --output-format --input-format --verbose'
    const script = isWindows ? `@echo off\r\necho ${help}\r\n` : `#!/bin/sh\nprintf '%s\\n' '${help}'\n`
    const path = [dir, process.env.PATH ?? process.env.Path].filter(Boolean).join(delimiter)
    clearClaudeCliFlagCache()

    try {
      writeFileSync(join(dir, oldClaude), script, { mode: 0o755 })
      const flags = probeClaudeCliFlags(oldClaude, { env: { ...process.env, PATH: path } })
      expect(flags).toEqual(['--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose'])
      expect(flags).not.toContain('--include-partial-messages')
      expect(flags).not.toContain('--permission-prompt-tool')

      const resumePlugin = createClaudeNativePlugin({
        resumeSessionId: 'sess-99',
        forkSession: true,
      })
      expect(resumePlugin.manifest.args).toContain('--resume')
      expect(resumePlugin.manifest.args).toContain('sess-99')
      expect(resumePlugin.manifest.args).toContain('--fork-session')
    } finally {
      clearClaudeCliFlagCache()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
