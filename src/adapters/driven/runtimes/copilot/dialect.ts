import type { RuntimeDialectCapability } from '../../../../ports'

const SHELL_EXIT_TRAILER = /\n?<shellId: [^>\n]+ completed with exit code -?\d+>\s*$/u

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/**
 * Normalize Copilot CLI tool results:
 * - Extracts `exitCode` from `rawOutput.contents` entry `{ type: 'shell_exit', exitCode }`.
 * - Strips the redundant `<shellId: ... completed with exit code N>` trailer from `content`
 *   and exposes normalized `stdout` / `exitCode` while preserving raw fields.
 */
export function normalizeCopilotToolCallUpdate(
  update: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const rawOutput = asRecord(update.rawOutput)
  if (!rawOutput || typeof rawOutput.content !== 'string') return undefined

  const contents = Array.isArray(rawOutput.contents) ? rawOutput.contents : []
  let exitCode: number | undefined
  for (const item of contents) {
    const rec = asRecord(item)
    if (rec?.type === 'shell_exit' && typeof rec.exitCode === 'number' && Number.isSafeInteger(rec.exitCode)) {
      exitCode = rec.exitCode
      break
    }
  }

  const stdout =
    exitCode === undefined
      ? rawOutput.content
      : rawOutput.content.replace(SHELL_EXIT_TRAILER, '')

  const needsStdout = rawOutput.stdout !== stdout
  const needsExitCode = exitCode !== undefined && rawOutput.exitCode !== exitCode
  if (!needsStdout && !needsExitCode) return undefined

  return {
    ...update,
    rawOutput: {
      ...rawOutput,
      stdout,
      ...(exitCode !== undefined ? { exitCode } : {}),
    },
  }
}

export const copilotDialect: RuntimeDialectCapability = {
  normalizeToolCallUpdate: normalizeCopilotToolCallUpdate,
}
