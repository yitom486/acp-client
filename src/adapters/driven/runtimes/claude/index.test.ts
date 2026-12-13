import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  claudeResourceSessionMeta,
  claudeRuntimePlugin,
  probeClaudeAuth,
  resolveClaudeHome,
} from './index'

const tempDirs: string[] = []
const envSnapshot = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
  for (const [k, v] of Object.entries(envSnapshot)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

describe('claudeRuntimePlugin', () => {
  it('declares manifest, supportTier, verifiedVersions, and sessionConfigLayout', () => {
    expect(claudeRuntimePlugin.id).toBe('claude')
    expect(claudeRuntimePlugin.manifest.supportTier).toBe('tier2-contract')
    expect(claudeRuntimePlugin.manifest.verifiedVersions).toEqual(['0.117.1', '0.91.0'])
    expect(claudeRuntimePlugin.resources?.supportedBridgeVersions).toEqual(['0.117.1', '0.91.0'])
    expect(claudeRuntimePlugin.resources?.sessionConfigLayout?.kind).toBe('simple-config')
    expect(
      claudeRuntimePlugin.resources?.sessionConfigLayout?.buildEnv({
        homeDir: '/tmp/home',
        configDir: '/tmp/cfg',
        dataDir: '/tmp/data',
        cacheDir: '/tmp/cache',
        stateDir: '/tmp/state',
        skillsDir: '/tmp/cfg/skills',
      }),
    ).toEqual({ CLAUDE_CONFIG_DIR: '/tmp/cfg' })
  })

  it('resolves CLAUDE_CONFIG_DIR and detects credentials/API key auth', () => {
    const configDir = makeTempDir('acp-claude-cfg-')
    process.env.CLAUDE_CONFIG_DIR = configDir
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN

    expect(resolveClaudeHome()).toBe(configDir)

    writeFileSync(join(configDir, '.credentials.json'), '{"accessToken":"tok"}', 'utf8')
    const withFile = probeClaudeAuth()
    expect(withFile.homeDir).toBe(configDir)
    expect(withFile.hasHomeDir).toBe(true)
    expect(withFile.hasAuthFile).toBe(true)
    expect(withFile.looksLoggedIn).toBe(true)

    rmSync(join(configDir, '.credentials.json'))
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    const withEnv = probeClaudeAuth()
    expect(withEnv.hasApiKeyEnv).toBe(true)
    expect(withEnv.looksLoggedIn).toBe(true)
  })

  it('builds native claudeResourceSessionMeta only when AGENTS.md is non-empty', () => {
    const emptyDir = makeTempDir('acp-claude-empty-')
    expect(claudeResourceSessionMeta(emptyDir)).toBeUndefined()

    const rulesDir = makeTempDir('acp-claude-rules-')
    writeFileSync(join(rulesDir, 'AGENTS.md'), 'Always write concise tests.', 'utf8')
    expect(claudeResourceSessionMeta(rulesDir)).toEqual({
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: 'Always write concise tests.',
      },
      claudeCode: {
        options: {
          plugins: [{ type: 'local', path: rulesDir }],
        },
      },
    })
  })
})
