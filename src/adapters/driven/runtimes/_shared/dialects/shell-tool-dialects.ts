import { fileURLToPath } from 'node:url'
import type { AcpSessionEvent } from '../../../../../domain/session/session-events'
import type {
  RuntimeDialectCapability,
  RuntimeDialectNotificationContext,
  RuntimeDialectRequestContext,
  RuntimeDialectSessionUpdateResult,
  RuntimeErrorClassification,
  RuntimeErrorContext,
} from '../../../../../ports'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function getTextBlock(block: unknown): string | undefined {
  const rec = asRecord(block)
  if (rec?.type !== 'content') return undefined
  const inner = asRecord(rec.content)
  return inner?.type === 'text' && typeof inner.text === 'string' ? inner.text : undefined
}

function getErrorDetails(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const data = asRecord((error as { data?: unknown }).data)
  if (typeof data?.details === 'string') return data.details
  return undefined
}

/** Shared Pi/OMP/Auggie classifier for missing API key errors (`No API key found for ...`). */
export function classifyPiFamilyAuthError(
  error: unknown,
  _context: RuntimeErrorContext,
): RuntimeErrorClassification | undefined {
  const details = getErrorDetails(error)
  const msg = error instanceof Error ? error.message : String(error ?? '')
  const text = details ?? msg
  if (text.includes('No API key found for ')) {
    return { kind: 'auth_required', retryable: false, nextAction: 'authenticate' }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Auggie
// ---------------------------------------------------------------------------
const AUGGIE_SHELL_FAILURE = /^(?:([\s\S]*)\n\n)?Command exited with code (-?\d+)$/u

export const auggieDialect: RuntimeDialectCapability = {
  normalizeToolCallUpdate(update) {
    if (update.status !== 'failed' || !Array.isArray(update.content) || update.content.length !== 1) {
      return undefined
    }
    const text = getTextBlock(update.content[0])
    const match = text ? AUGGIE_SHELL_FAILURE.exec(text) : null
    if (!match) return undefined
    return {
      ...update,
      rawOutput: { stdout: match[1] ?? '', exitCode: Number(match[2]) },
      content: [],
    }
  },
}

// ---------------------------------------------------------------------------
// Cline
// ---------------------------------------------------------------------------
const CLINE_EXIT_LINE = /^\[Command exited with code (-?\d+)\](?:\n|$)/u

interface ClineBatchEntry {
  result: string
  error?: string
  success?: boolean
}

function parseClineBatch(output: unknown): ClineBatchEntry[] | undefined {
  try {
    const rawItems =
      typeof output === 'string'
        ? output.split('\n').filter(Boolean).map((line) => JSON.parse(line))
        : output
    const list = Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : []
    if (list.length === 0) return undefined
    const entries: ClineBatchEntry[] = []
    for (const item of list) {
      const rec = asRecord(item)
      if (!rec || typeof rec.result !== 'string') return undefined
      entries.push({
        result: rec.result,
        ...(typeof rec.error === 'string' ? { error: rec.error } : {}),
        ...(typeof rec.success === 'boolean' ? { success: rec.success } : {}),
      })
    }
    return entries
  } catch {
    return undefined
  }
}

export const clineDialect: RuntimeDialectCapability = {
  normalizeToolCallUpdate(update) {
    const rawInput = asRecord(update.rawInput)
    const commands =
      Array.isArray(rawInput?.commands) &&
      rawInput.commands.length > 0 &&
      rawInput.commands.every((c) => typeof c === 'string')
        ? (rawInput.commands as string[])
        : undefined
    const entries = parseClineBatch(update.rawOutput)
    if (!commands && !entries) return undefined

    let nextRawOutput = update.rawOutput
    let failed = false
    if (entries) {
      let exitCode: number | undefined
      const stdout = entries
        .map((entry) => {
          const exit = CLINE_EXIT_LINE.exec(entry.result)
          if (exit) exitCode ||= Number(exit[1])
          return entry.result.slice(exit?.[0].length ?? 0) || entry.error || ''
        })
        .filter(Boolean)
        .join('\n')
      nextRawOutput = exitCode === undefined ? { stdout } : { stdout, exitCode }
      failed = update.status === 'completed' && entries.some((entry) => entry.success === false)
    }

    return {
      ...update,
      ...(commands ? { rawInput: { command: commands.join('\n') } } : {}),
      ...(entries ? { rawOutput: nextRawOutput } : {}),
      ...(failed ? { status: 'failed' } : {}),
    }
  },
}

// ---------------------------------------------------------------------------
// CodeBuddy
// ---------------------------------------------------------------------------
const CODEBUDDY_SHELL_TAIL = /\nExit Code: -?\d+\nSignal: [^\n]*$/u
const CODEBUDDY_STDOUT = 'Stdout: '
const CODEBUDDY_STDERR = '\nStderr: '

function parseCodeBuddyShellStreams(text: string): { stdout: string; stderr: string } | null {
  const tail = CODEBUDDY_SHELL_TAIL.exec(text)
  const head = tail ? text.slice(0, tail.index) : ''
  const split = head.lastIndexOf(CODEBUDDY_STDERR)
  if (!head.startsWith(CODEBUDDY_STDOUT) || split === -1) return null
  const clean = (s: string) => {
    const normalized = s.replaceAll('\r\n', '\n').trimEnd()
    return normalized === '(empty)' ? '' : normalized
  }
  return {
    stdout: clean(head.slice(CODEBUDDY_STDOUT.length, split)),
    stderr: clean(head.slice(split + CODEBUDDY_STDERR.length)),
  }
}

export const codebuddyDialect: RuntimeDialectCapability = {
  normalizeToolCallUpdate(update) {
    if (update.status === undefined && update.rawOutput === undefined && update.content !== undefined) {
      const { content: _streamingArgs, ...rest } = update
      return rest
    }
    const meta = asRecord(update._meta)
    const rawOutput = asRecord(update.rawOutput)
    const rawResponse = asRecord(meta?.['codebuddy.ai/rawResponse'])
    const exitCode =
      typeof rawResponse?.exitCode === 'number' && Number.isSafeInteger(rawResponse.exitCode)
        ? rawResponse.exitCode
        : undefined
    if (
      meta?.['codebuddy.ai/toolName'] !== 'Bash' ||
      rawOutput?.type !== 'text' ||
      typeof rawOutput.text !== 'string' ||
      exitCode === undefined
    ) {
      return undefined
    }
    const streams = parseCodeBuddyShellStreams(rawOutput.text)
    if (!streams) return undefined
    return {
      ...update,
      status: exitCode === 0 ? update.status : 'failed',
      rawOutput: {
        stdout: streams.stdout,
        ...(streams.stderr ? { stderr: streams.stderr } : {}),
        exitCode,
      },
      ...(Array.isArray(update.content)
        ? {
            content: update.content.filter((b) => getTextBlock(b) === undefined),
          }
        : {}),
    }
  },
}

// ---------------------------------------------------------------------------
// Droid (Factory)
// ---------------------------------------------------------------------------
const DROID_SHELL_EXIT = /(?:^|\n)\[Process exited with code (-?\d+)\]$/u
const DROID_SHELL_FAILURE = /^Error: Command failed \(exit code: -?\d+\)(?:\n|$)/u
const DROID_SILENT_SUCCESS = 'Command completed successfully'
const DROID_INTERRUPTED = /^Tool execution (?:cancelled by user|was interrupted)$/

export function parseDroidShellResult(output: string): { stdout: string; exitCode: number } | null {
  const match = DROID_SHELL_EXIT.exec(output)
  if (!match) return null
  let end = match.index
  while (end > 0 && output[end - 1] === '\n') end -= 1
  const stdout = output.slice(0, end).replace(DROID_SHELL_FAILURE, '')
  return {
    stdout: stdout === DROID_SILENT_SUCCESS ? '' : stdout,
    exitCode: Number(match[1]),
  }
}

export const droidDialect: RuntimeDialectCapability = {
  normalizeToolCallUpdate(update) {
    if (
      typeof update.rawOutput !== 'string' ||
      (update.status !== 'completed' && update.status !== 'failed')
    ) {
      return undefined
    }
    const shell = parseDroidShellResult(update.rawOutput)
    if (!shell) return undefined
    const original = update.rawOutput
    return {
      ...update,
      rawOutput: shell,
      ...(Array.isArray(update.content)
        ? { content: update.content.filter((b) => getTextBlock(b) !== original) }
        : {}),
    }
  },
  transformSessionUpdate(context: RuntimeDialectNotificationContext): RuntimeDialectSessionUpdateResult | undefined {
    const update = asRecord(context.raw.update)
    if (!update) return undefined
    const kind = update.sessionUpdate
    if (kind !== 'tool_call' && kind !== 'tool_call_update') return undefined
    const name = asString(update.name) ?? asString(update.title)
    const toolCallId = asString(update.toolCallId)
    if (name !== 'Task' || !toolCallId) return undefined

    const rawOutput = asRecord(update.rawOutput)
    const outText = typeof rawOutput?.text === 'string' ? rawOutput.text.trim() : undefined
    const rawInput = asRecord(update.rawInput)
    const title = asString(rawInput?.description) ?? asString(rawInput?.subagent_type)
    const base = context.isReplay
      ? { sessionId: context.sessionId, raw: context.raw, isReplay: true as const }
      : { sessionId: context.sessionId, raw: context.raw }

    let status: 'running' | 'completed' | 'failed' | 'cancelled' | undefined
    if (update.status === 'failed') {
      status = outText && DROID_INTERRUPTED.test(outText) ? 'cancelled' : 'failed'
    } else if (update.status === 'completed' && outText !== undefined) {
      status = 'completed'
    } else if (
      update.status === 'in_progress' ||
      (update.status === 'pending' && asRecord(asRecord(update._meta)?.subagent_session_info))
    ) {
      status = 'running'
    }
    if (!status) return undefined

    const event: AcpSessionEvent = {
      ...base,
      type: 'subagent_update',
      agentId: toolCallId,
      state: status,
      ...(title ? { label: title } : {}),
      ...(status === 'failed' && outText ? { error: outText } : outText ? { summary: outText } : {}),
    }
    return { events: [event], suppressDefault: false }
  },
}

// ---------------------------------------------------------------------------
// Goose
// ---------------------------------------------------------------------------
const GOOSE_NOT_CONFIGURED =
  /^(?:Failed to resolve provider and model|Error getting agent reply): Configuration value not found: /u

const GOOSE_OPTION_LABELS: Record<string, string> = {
  allow_once: 'Allow',
  allow_always: 'Always allow',
  reject_once: 'Deny',
  reject_always: 'Always deny',
}

export function classifyGooseError(
  error: unknown,
  _context: RuntimeErrorContext,
): RuntimeErrorClassification | undefined {
  const data = error && typeof error === 'object' ? (error as { data?: unknown }).data : undefined
  if (typeof data === 'string' && GOOSE_NOT_CONFIGURED.test(data)) {
    return { kind: 'auth_required', retryable: false, nextAction: 'authenticate' }
  }
  return undefined
}

export const gooseDialect: RuntimeDialectCapability = {
  normalizeToolCallUpdate(update) {
    const rawOutput = asRecord(update.rawOutput)
    if (
      !rawOutput ||
      typeof rawOutput.stdout !== 'string' ||
      typeof rawOutput.stderr !== 'string' ||
      typeof rawOutput.exit_code !== 'number' ||
      !Number.isSafeInteger(rawOutput.exit_code)
    ) {
      return undefined
    }
    const exitCode = rawOutput.exit_code
    const trailer = `\n\nCommand exited with code ${exitCode}`
    const nextContent = Array.isArray(update.content)
      ? update.content.map((block) => {
          const text = getTextBlock(block)
          if (!text || !text.endsWith(trailer)) return block
          const rec = block as Record<string, unknown>
          const inner = rec.content as Record<string, unknown>
          return {
            ...rec,
            content: { ...inner, text: text.slice(0, -trailer.length) },
          }
        })
      : update.content

    return {
      ...update,
      rawOutput: { ...rawOutput, exitCode },
      ...(nextContent !== undefined ? { content: nextContent } : {}),
    }
  },
  transformPermissionRequest(context: RuntimeDialectRequestContext) {
    const options = context.params.options
    if (!Array.isArray(options)) return undefined
    let changed = false
    const nextOptions = options.map((opt) => {
      const rec = asRecord(opt)
      if (!rec) return opt
      const id = asString(rec.optionId) ?? asString(rec.id)
      const name = asString(rec.name)
      const kind = asString(rec.kind)
      const label = kind ? GOOSE_OPTION_LABELS[kind] : undefined
      if (id && label && name === id) {
        changed = true
        return { ...rec, name: label }
      }
      return opt
    })
    if (!changed) return undefined
    return {
      kind: 'permission',
      params: { ...context.params, options: nextOptions },
    }
  },
}

// ---------------------------------------------------------------------------
// Kiro
// ---------------------------------------------------------------------------
function normalizeFileUriPath(pathValue: string): string {
  if (!pathValue.startsWith('file:')) return pathValue
  try {
    return fileURLToPath(pathValue)
  } catch {
    return pathValue
  }
}

export const kiroDialect: RuntimeDialectCapability = {
  normalizeToolCallUpdate(update) {
    if (!Array.isArray(update.content)) return undefined
    const hasFileUriDiff = update.content.some((block) => {
      const rec = asRecord(block)
      return rec?.type === 'diff' && typeof rec.path === 'string' && rec.path.startsWith('file:')
    })
    if (!hasFileUriDiff) return undefined
    return {
      ...update,
      content: update.content.map((block) => {
        const rec = asRecord(block)
        if (rec?.type === 'diff' && typeof rec.path === 'string') {
          return { ...rec, path: normalizeFileUriPath(rec.path) }
        }
        return block
      }),
    }
  },
}

// ---------------------------------------------------------------------------
// OMP (Oh My Pi)
// ---------------------------------------------------------------------------
export const ompDialect: RuntimeDialectCapability = {
  compactCommand: '/compact',
  normalizeToolCallUpdate(update) {
    if (!Array.isArray(update.content)) return undefined
    const echo = getTextBlock(update.content[0])
    if (!echo?.startsWith('$ ')) return undefined

    const rawOutput = asRecord(update.rawOutput)
    if (
      rawOutput &&
      (['exitCode', 'exit_code', 'stdout', 'stderr', 'output_for_prompt'].some(
        (key) => rawOutput[key] !== undefined,
      ) ||
        rawOutput.signal != null ||
        rawOutput.timed_out === true)
    ) {
      return undefined
    }

    const rawContent = Array.isArray(rawOutput?.content) ? rawOutput.content : null
    const texts: string[] = []
    if (rawContent) {
      for (const block of rawContent) {
        const rec = asRecord(block)
        if (rec?.type === 'text' && typeof rec.text === 'string') texts.push(rec.text)
      }
    }
    if (texts.includes(echo)) return undefined

    const filteredContent = update.content.slice(1).filter((block) => {
      const text = getTextBlock(block)
      return text === undefined || !texts.includes(text)
    })

    if (!rawOutput || !rawContent) {
      return { ...update, content: filteredContent }
    }

    const details = asRecord(rawOutput.details)
    const explicitExit =
      typeof details?.exitCode === 'number' && Number.isSafeInteger(details.exitCode)
        ? details.exitCode
        : undefined
    const timed = typeof details?.wallTimeMs === 'number' && details.wallTimeMs >= 0
    let stdout = texts.join('\n')
    if (explicitExit !== undefined) {
      const exitNotice = `\n\nCommand exited with code ${explicitExit}`
      if (stdout.endsWith(exitNotice)) stdout = stdout.slice(0, -exitNotice.length)
    }
    if (timed) {
      stdout = stdout.replace(/\n\nWall time: \d+(?:\.\d+)? seconds$/u, '')
    }

    const rawInput = asRecord(update.rawInput)
    const exitCode =
      explicitExit ??
      (update.status === 'completed' &&
      timed &&
      details?.timedOut !== true &&
      details?.signal == null &&
      details?.async === undefined &&
      details?.service === undefined &&
      rawInput?.async !== true
        ? 0
        : undefined)

    return {
      ...update,
      content: filteredContent,
      rawOutput: {
        ...rawOutput,
        stdout,
        ...(exitCode !== undefined ? { exitCode } : {}),
      },
    }
  },
}
