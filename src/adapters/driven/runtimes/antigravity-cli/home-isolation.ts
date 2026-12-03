/** Default `--app-data-dir` name used under an isolated `--gemini-dir` home. */
export const ANTIGRAVITY_DEFAULT_ISOLATED_APP_DATA_DIR = 'antigravity-acp'

export interface AntigravityIsolatedHomeOptions {
  /** Absolute directory passed to `agy acp --gemini-dir <dir>` instead of `~/.gemini`. */
  geminiDir: string
  /** App data folder name inside `geminiDir` (defaults to `'antigravity-acp'`). */
  appDataDir?: string
}

const HOME_FLAG_NAMES = new Set([
  '--gemini-dir',
  '--gemini_dir',
  '-gemini-dir',
  '-gemini_dir',
  '--app-data-dir',
  '--app_data_dir',
  '-app-data-dir',
  '-app_data_dir',
])

function isHomeFlag(token: string): 'exact' | 'equals' | null {
  if (HOME_FLAG_NAMES.has(token)) return 'exact'
  const eqIndex = token.indexOf('=')
  if (eqIndex > 0 && HOME_FLAG_NAMES.has(token.slice(0, eqIndex))) return 'equals'
  return null
}

/**
 * Strip Go-style `--gemini-dir` / `--app-data-dir` flags (both `--flag value` and `--flag=value`)
 * before `--` so an isolated home cannot be shadowed by conflicting caller flags.
 */
export function stripAntigravityHomeArgs(args: readonly string[]): string[] {
  const result: string[] = []
  let afterTerminator = false
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (afterTerminator) {
      result.push(token)
      continue
    }
    if (token === '--') {
      afterTerminator = true
      result.push(token)
      continue
    }
    const kind = isHomeFlag(token)
    if (kind === 'equals') continue
    if (kind === 'exact') {
      if (i + 1 < args.length && args[i + 1] !== '--') {
        i += 1
      }
      continue
    }
    result.push(token)
  }
  return result
}

/** Build `['--gemini-dir', geminiDir, '--app-data-dir', appDataDir]` for an isolated `agy acp` home. */
export function buildAntigravityIsolatedHomeArgs(
  options: AntigravityIsolatedHomeOptions,
): string[] {
  const geminiDir = options.geminiDir.trim()
  if (!geminiDir) {
    throw new Error('Antigravity isolatedHome.geminiDir must be a non-empty path')
  }
  const appDataDir = options.appDataDir?.trim() || ANTIGRAVITY_DEFAULT_ISOLATED_APP_DATA_DIR
  return ['--gemini-dir', geminiDir, '--app-data-dir', appDataDir]
}

/** Compose final `agy` CLI args (`['acp', ...]`), applying optional isolated home flags cleanly. */
export function buildAntigravityLaunchArgs(options?: {
  isolatedHome?: AntigravityIsolatedHomeOptions
  extraArgs?: readonly string[]
}): string[] {
  const extra = options?.extraArgs ?? []
  if (!options?.isolatedHome) {
    return ['acp', ...extra]
  }
  const cleanedExtra = stripAntigravityHomeArgs(extra)
  const terminatorIndex = cleanedExtra.indexOf('--')
  const homeArgs = buildAntigravityIsolatedHomeArgs(options.isolatedHome)
  if (terminatorIndex === -1) {
    return ['acp', ...cleanedExtra, ...homeArgs]
  }
  return [
    'acp',
    ...cleanedExtra.slice(0, terminatorIndex),
    ...homeArgs,
    ...cleanedExtra.slice(terminatorIndex),
  ]
}
