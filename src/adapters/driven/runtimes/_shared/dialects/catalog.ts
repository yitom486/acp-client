import type { AcpAgentCapabilities } from '../../../../../domain/session/session-capabilities'
import { classifyOpencodeError, opencodeDialect } from '../opencode-dialect'
import type {
  RuntimeDialectCapability,
  RuntimeErrorClassification,
  RuntimeErrorContext,
} from '../../../../../ports'
import {
  classifyDevinError,
  classifyDshError,
  classifyGrokError,
  devinDialect,
  dshDialect,
  grokDialect,
  hermesDialect,
  kimiDialect,
  qwenCodeDialect,
} from './interactive-dialects'
import {
  auggieDialect,
  classifyGooseError,
  classifyPiFamilyAuthError,
  clineDialect,
  codebuddyDialect,
  droidDialect,
  gooseDialect,
  kiroDialect,
  ompDialect,
} from './shell-tool-dialects'

export interface RegistryDialectBundle {
  readonly dialect?: RuntimeDialectCapability
  readonly spawnEnv?: Readonly<Record<string, string>>
  readonly classifyError?: (
    error: unknown,
    context: RuntimeErrorContext,
  ) => RuntimeErrorClassification | undefined
  readonly capabilities?: Partial<AcpAgentCapabilities>
}

const AUGGIE_BUNDLE: RegistryDialectBundle = {
  dialect: auggieDialect,
  classifyError: classifyPiFamilyAuthError,
}

const CLINE_BUNDLE: RegistryDialectBundle = {
  dialect: clineDialect,
  capabilities: { imagePrompts: false },
}

const CODEBUDDY_BUNDLE: RegistryDialectBundle = {
  dialect: codebuddyDialect,
}

const DEVIN_BUNDLE: RegistryDialectBundle = {
  dialect: devinDialect,
  classifyError: classifyDevinError,
}

const DROID_BUNDLE: RegistryDialectBundle = {
  dialect: droidDialect,
}

const DSH_BUNDLE: RegistryDialectBundle = {
  dialect: dshDialect,
  classifyError: classifyDshError,
}

const GOOSE_BUNDLE: RegistryDialectBundle = {
  dialect: gooseDialect,
  classifyError: classifyGooseError,
}

const GROK_BUNDLE: RegistryDialectBundle = {
  dialect: grokDialect,
  classifyError: classifyGrokError,
}

const HERMES_BUNDLE: RegistryDialectBundle = {
  dialect: hermesDialect,
  capabilities: { compaction: true },
}

const KIMI_BUNDLE: RegistryDialectBundle = {
  dialect: kimiDialect,
}

const KIRO_BUNDLE: RegistryDialectBundle = {
  dialect: kiroDialect,
}

const OMP_BUNDLE: RegistryDialectBundle = {
  dialect: ompDialect,
  classifyError: classifyPiFamilyAuthError,
  capabilities: { compaction: true },
}

const QWEN_CODE_BUNDLE: RegistryDialectBundle = {
  dialect: qwenCodeDialect,
  capabilities: { compaction: true },
}

const KILO_BUNDLE: RegistryDialectBundle = {
  dialect: opencodeDialect,
  classifyError: classifyOpencodeError,
  capabilities: { compaction: true },
  spawnEnv: { KILO_ENABLE_QUESTION_TOOL: 'false' },
}

const MIMO_BUNDLE: RegistryDialectBundle = {
  dialect: opencodeDialect,
  classifyError: classifyOpencodeError,
  capabilities: { compaction: true },
  spawnEnv: { MIMOCODE_ENABLE_QUESTION_TOOL: 'false' },
}

/**
 * Curated ACP dialect & error-classifier catalog keyed by official ACP Registry agent IDs
 * and common aliases. Automatically attached by `createPluginFromRegistryAgent`.
 */
export const BUILTIN_REGISTRY_DIALECTS: Readonly<Record<string, RegistryDialectBundle>> = {
  auggie: AUGGIE_BUNDLE,
  'auggie-cli': AUGGIE_BUNDLE,
  cline: CLINE_BUNDLE,
  codebuddy: CODEBUDDY_BUNDLE,
  'codebuddy-code': CODEBUDDY_BUNDLE,
  devin: DEVIN_BUNDLE,
  'devin-cli': DEVIN_BUNDLE,
  droid: DROID_BUNDLE,
  'factory-droid': DROID_BUNDLE,
  dsh: DSH_BUNDLE,
  goose: GOOSE_BUNDLE,
  grok: GROK_BUNDLE,
  'grok-cli': GROK_BUNDLE,
  hermes: HERMES_BUNDLE,
  kilo: KILO_BUNDLE,
  'kilo-code': KILO_BUNDLE,
  kimi: KIMI_BUNDLE,
  'kimi-cli': KIMI_BUNDLE,
  kiro: KIRO_BUNDLE,
  'kiro-cli': KIRO_BUNDLE,
  mimo: MIMO_BUNDLE,
  'mimo-code': MIMO_BUNDLE,
  omp: OMP_BUNDLE,
  'qwen-code': QWEN_CODE_BUNDLE,
  qwen: QWEN_CODE_BUNDLE,
}

export function resolveRegistryDialectBundle(agentId: string): RegistryDialectBundle | undefined {
  const key = agentId.trim().toLowerCase()
  if (!key) return undefined
  return BUILTIN_REGISTRY_DIALECTS[key]
}

export * from './shell-tool-dialects'
export * from './interactive-dialects'
