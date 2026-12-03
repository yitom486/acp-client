import { describe, expect, it } from 'vitest'
import {
  ANTIGRAVITY_DEFAULT_ISOLATED_APP_DATA_DIR,
  antigravityModelVariantFamilies,
  buildAntigravityLaunchArgs,
  createAntigravityCliPlugin,
  parseAntigravityLevelModelId,
  stripAntigravityHomeArgs,
} from './index'

describe('antigravity-cli model variant families', () => {
  const rawModels = [
    { id: 'gemini-3.1-pro:low', label: 'Gemini 3.1 Pro (Low)', description: 'Fast reasoning' },
    { id: 'gemini-3.1-pro:medium', label: 'Gemini 3.1 Pro (Medium)' },
    { id: 'gemini-3.1-pro:high', label: 'Gemini 3.1 Pro (High)' },
    { id: 'claude-sonnet:high', label: 'Claude Sonnet (High)' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  ]

  it('parses colon and dash effort suffixes', () => {
    expect(parseAntigravityLevelModelId('gemini-3.1-pro:high')).toEqual({
      family: 'gemini-3.1-pro',
      separator: ':',
      level: 'high',
    })
    expect(parseAntigravityLevelModelId('gemini-3.1-pro-low')).toEqual({
      family: 'gemini-3.1-pro',
      separator: '-',
      level: 'low',
    })
    expect(parseAntigravityLevelModelId('gemini-2.5-flash')).toBeNull()
  })

  it('collapses multi-variant colon families while keeping singletons intact', () => {
    expect(antigravityModelVariantFamilies.collapseChoices(rawModels)).toEqual([
      { id: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro', description: 'Fast reasoning' },
      { id: 'claude-sonnet:high', label: 'Claude Sonnet (High)' },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
    ])

    expect(antigravityModelVariantFamilies.efforts('gemini-3.1-pro', rawModels)).toEqual({
      efforts: [
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ],
    })
    expect(antigravityModelVariantFamilies.efforts('claude-sonnet', rawModels)).toBeUndefined()
  })

  it('splits current variant and resolves family+effort back to raw model IDs', () => {
    expect(
      antigravityModelVariantFamilies.splitCurrent('gemini-3.1-pro:medium', rawModels),
    ).toEqual({ model: 'gemini-3.1-pro', effort: 'medium' })
    expect(
      antigravityModelVariantFamilies.splitCurrent('claude-sonnet:high', rawModels),
    ).toBeNull()

    expect(
      antigravityModelVariantFamilies.resolveModelId('gemini-3.1-pro', 'high', rawModels),
    ).toBe('gemini-3.1-pro:high')
    // Preserves active variant effort when re-selecting the same family with undefined effort.
    expect(
      antigravityModelVariantFamilies.resolveModelId(
        'gemini-3.1-pro',
        undefined,
        rawModels,
        'gemini-3.1-pro:medium',
      ),
    ).toBe('gemini-3.1-pro:medium')
    expect(
      antigravityModelVariantFamilies.resolveModelId('gemini-3.1-pro', 'max', rawModels),
    ).toBeNull()
  })
})

describe('antigravity-cli isolated home support', () => {
  it('strips conflicting Go-style home flags while preserving args after terminator', () => {
    expect(
      stripAntigravityHomeArgs([
        '--verbose',
        '--gemini-dir',
        '/old/home',
        '-app_data_dir=legacy',
        '--gemini_dir=/other',
        '--',
        '--gemini-dir',
        '/positional',
      ]),
    ).toEqual(['--verbose', '--', '--gemini-dir', '/positional'])
  })

  it('builds isolated launch args and constructs an isolated plugin preserving dialect and env', () => {
    expect(
      buildAntigravityLaunchArgs({
        extraArgs: ['--gemini-dir', '/stale', '--log-level', 'debug', '--', 'tail'],
        isolatedHome: { geminiDir: '/data/antigravity-chat' },
      }),
    ).toEqual([
      'acp',
      '--log-level',
      'debug',
      '--gemini-dir',
      '/data/antigravity-chat',
      '--app-data-dir',
      ANTIGRAVITY_DEFAULT_ISOLATED_APP_DATA_DIR,
      '--',
      'tail',
    ])

    const isolated = createAntigravityCliPlugin({
      id: 'antigravity-api-key',
      name: 'Antigravity (API Key)',
      isolatedHome: { geminiDir: '/data/agy-isolated', appDataDir: 'custom-app' },
      env: { GEMINI_API_KEY: 'test-key' },
    })

    expect(isolated.id).toBe('antigravity-api-key')
    expect(isolated.manifest.args).toEqual([
      'acp',
      '--gemini-dir',
      '/data/agy-isolated',
      '--app-data-dir',
      'custom-app',
    ])
    expect(isolated.dialect?.modelVariantFamilies).toBe(antigravityModelVariantFamilies)
    expect(isolated.spawn?.getSpawnEnv?.()).toMatchObject({
      env: {
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        GEMINI_API_KEY: 'test-key',
      },
    })
  })
})
