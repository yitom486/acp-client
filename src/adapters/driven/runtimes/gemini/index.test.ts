import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { geminiRuntimePlugin, probeGeminiAuth, resolveGeminiHome } from './index'

const envSnapshot = {
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
  GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
}

afterEach(() => {
  for (const [k, v] of Object.entries(envSnapshot)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

describe('geminiRuntimePlugin', () => {
  it('declares manifest, experimental tier, and nested-home sessionConfigLayout', () => {
    expect(geminiRuntimePlugin.id).toBe('gemini')
    expect(geminiRuntimePlugin.manifest.supportTier).toBe('experimental')
    expect(geminiRuntimePlugin.manifest.args).toEqual(['--acp'])
    expect(geminiRuntimePlugin.resources?.sessionConfigLayout?.kind).toBe('nested-home')
    expect(
      geminiRuntimePlugin.resources?.sessionConfigLayout?.buildEnv({
        homeDir: '/tmp/gemini-iso',
        configDir: '/tmp/gemini-iso/.gemini',
        dataDir: '/tmp/data',
        cacheDir: '/tmp/cache',
        stateDir: '/tmp/state',
        skillsDir: '/tmp/gemini-iso/.gemini/skills',
      }),
    ).toEqual({ GEMINI_CLI_HOME: '/tmp/gemini-iso' })
  })

  it('resolves ~/.gemini home and detects GEMINI_API_KEY / GOOGLE_API_KEY / ADC env', () => {
    expect(resolveGeminiHome()).toMatch(/[\\/]\.gemini$/)

    delete process.env.GEMINI_API_KEY
    delete process.env.GOOGLE_API_KEY
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS

    process.env.GEMINI_API_KEY = 'test-gemini-key'
    expect(probeGeminiAuth()).toMatchObject({
      hasApiKeyEnv: true,
      looksLoggedIn: true,
    })

    delete process.env.GEMINI_API_KEY
    process.env.GOOGLE_APPLICATION_CREDENTIALS = join('/tmp', 'adc.json')
    expect(probeGeminiAuth()).toMatchObject({
      hasAuthFile: true,
      looksLoggedIn: true,
    })
  })
})
