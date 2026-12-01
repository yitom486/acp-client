import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { copilotRuntimePlugin, probeCopilotAuth, resolveCopilotHome } from './index'

const tempDirs: string[] = []
const envSnapshot = {
  COPILOT_HOME: process.env.COPILOT_HOME,
  COPILOT_GITHUB_TOKEN: process.env.COPILOT_GITHUB_TOKEN,
  GH_TOKEN: process.env.GH_TOKEN,
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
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

describe('copilotRuntimePlugin', () => {
  it('declares manifest, experimental tier, and isolated sessionConfigLayout', () => {
    expect(copilotRuntimePlugin.id).toBe('copilot')
    expect(copilotRuntimePlugin.manifest.supportTier).toBe('experimental')
    expect(copilotRuntimePlugin.manifest.args).toEqual(['--acp', '--stdio'])
    expect(
      copilotRuntimePlugin.resources?.sessionConfigLayout?.buildEnv({
        homeDir: '/tmp/home',
        configDir: '/tmp/cfg',
        dataDir: '/tmp/data',
        cacheDir: '/tmp/cache',
        stateDir: '/tmp/state',
        skillsDir: '/tmp/cfg/skills',
      }),
    ).toEqual({
      COPILOT_HOME: '/tmp/cfg',
      COPILOT_CUSTOM_INSTRUCTIONS_DIRS: '/tmp/cfg',
      COPILOT_SKILLS_DIRS: '/tmp/cfg/skills',
    })
  })

  it('resolves COPILOT_HOME and probes loggedInUsers config and GitHub token env', () => {
    const home = makeTempDir('acp-copilot-home-')
    process.env.COPILOT_HOME = home
    delete process.env.COPILOT_GITHUB_TOKEN
    delete process.env.GH_TOKEN
    delete process.env.GITHUB_TOKEN

    expect(resolveCopilotHome()).toBe(home)
    expect(probeCopilotAuth()).toMatchObject({
      homeDir: home,
      hasHomeDir: true,
      hasAuthFile: false,
      hasApiKeyEnv: false,
      looksLoggedIn: false,
    })

    writeFileSync(join(home, 'config.json'), JSON.stringify({ loggedInUsers: [{ login: 'octocat' }] }), 'utf8')
    expect(probeCopilotAuth()).toMatchObject({
      hasAuthFile: true,
      looksLoggedIn: true,
    })

    writeFileSync(join(home, 'config.json'), JSON.stringify({ loggedInUsers: [] }), 'utf8')
    expect(probeCopilotAuth().looksLoggedIn).toBe(false)

    process.env.GH_TOKEN = 'ghp_test_token'
    expect(probeCopilotAuth()).toMatchObject({
      hasApiKeyEnv: true,
      looksLoggedIn: true,
    })
  })
})
