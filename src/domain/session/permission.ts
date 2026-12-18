import type { AcpPermissionOutcome } from '../contracts'

export type AcpPermissionMode = 'manual' | 'session' | 'auto'

export function isAcpPermissionMode(value: unknown): value is AcpPermissionMode {
  return value === 'manual' || value === 'session' || value === 'auto'
}

export type AcpPermissionRequestKind = 'permission' | 'question' | 'elicitation'

export interface AcpPermissionSecurityWarning {
  title?: string
  message?: string
}

/**
 * Semantic normalization returned by a runtime dialect for an incoming
 * `session/request_permission` payload. Dialects classify semantics only;
 * approval decisions remain with the host and explicit allowlist rules.
 */
export interface AcpNormalizedPermissionRequest {
  kind: AcpPermissionRequestKind
  /** When true, client-side auto-approval (such as trusted MCP allowlists) must not approve this request. */
  nonAutoApprovable?: boolean
  /** Risk warning extracted from provider-specific option metadata (e.g. `agy.security.warning`). */
  securityWarning?: AcpPermissionSecurityWarning
  /** Optional normalized request payload forwarded to the host callback. */
  params?: Record<string, unknown>
}

function permissionOptionId(option: Record<string, unknown>): string | null {
  if (typeof option.optionId === 'string') return option.optionId
  if (typeof option.id === 'string') return option.id
  return null
}

function permissionOptions(params: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(params.options)
    ? params.options.filter(
        (option): option is Record<string, unknown> => !!option && typeof option === 'object',
      )
    : []
}

function isValidAnswersMap(answers: unknown): answers is Record<string, string[]> {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return false
  const entries = Object.entries(answers as Record<string, unknown>)
  if (entries.length === 0) return false
  return entries.every(
    ([key, val]) =>
      key.length > 0 && Array.isArray(val) && val.every((item) => typeof item === 'string'),
  )
}

/** Accept cancellation or a selection explicitly advertised for this request. */
export function isAcpPermissionOutcome(
  outcome: unknown,
  params: Record<string, unknown>,
): outcome is AcpPermissionOutcome {
  if (!outcome || typeof outcome !== 'object') return false
  const value = outcome as Record<string, unknown>
  if (value.outcome === 'cancelled') return true
  if (value.outcome !== 'selected') return false
  if (value.answers !== undefined && !isValidAnswersMap(value.answers)) return false
  if (typeof value.optionId !== 'string' || value.optionId.length === 0) return false
  if (value.answers !== undefined) return true
  return permissionOptions(params).some((option) => permissionOptionId(option) === value.optionId)
}

// Never guess among multiple choices or grant permanent access.
export function singleUseAllowId(params: Record<string, unknown>): string | null {
  if (!Array.isArray(params.options)) return null
  const ids = new Set<string>()
  let allow: string | null = null
  for (const option of params.options) {
    if (!option || typeof option !== 'object') return null
    const id = permissionOptionId(option)
    if (!id?.trim() || ids.has(id)) return null
    ids.add(id)
    if (option.kind === 'allow_once') {
      if (allow !== null) return null
      allow = id
    }
  }
  return allow
}

/** Find an allow option after user approval, preferring a one-time grant. */
export function pickAllowOptionId(params: Record<string, unknown>): string | null {
  const options = permissionOptions(params)
  for (const kind of ['allow_once', 'allow', 'allow_always']) {
    const option = options.find((entry) => entry.kind === kind && permissionOptionId(entry))
    if (option) return permissionOptionId(option)
  }
  return null
}

/**
 * Client-side auto-approval rule for a session-registered MCP server's tools.
 * Only matches structured `toolCall.name` (never `title` or `rawInput`) and only
 * selects a single-use `allow_once` option.
 */
export interface AcpTrustedMcpRule {
  /** Exact MCP server name registered on the session's `mcpServers` list. */
  serverName: string
  /**
   * Explicit tool allowlist for this server:
   * - `readonly string[]` or `ReadonlySet<string>`: exact tool names
   * - `(toolName: string) => boolean`: dynamic check (e.g., against discovered `tools/list` catalog)
   * - `'*'`: explicitly trust every tool exposed by this session-registered server
   */
  tools: '*' | readonly string[] | ReadonlySet<string> | ((toolName: string) => boolean)
}

export interface AcpTrustedMcpMatch {
  serverName: string
  toolName: string
  optionId: string
}

function isToolAllowed(rule: AcpTrustedMcpRule, toolName: string): boolean {
  if (!toolName) return false
  const { tools } = rule
  if (tools === '*') return true
  if (typeof tools === 'function') {
    try {
      return tools(toolName) === true
    } catch {
      return false
    }
  }
  if (tools instanceof Set) return tools.has(toolName)
  if (Array.isArray(tools)) return tools.includes(toolName)
  return false
}

function extractMcpToolForServer(rawToolName: string, serverName: string): string | null {
  if (!serverName || /\s/.test(serverName)) return null
  for (const prefix of [`mcp_${serverName}_`, `mcp__${serverName}__`]) {
    if (rawToolName.startsWith(prefix)) {
      const toolName = rawToolName.slice(prefix.length)
      return toolName.length > 0 ? toolName : null
    }
  }
  return null
}

/** Extract non-empty `name` strings from session `mcpServers` descriptors. */
export function extractMcpServerNames(mcpServers: unknown[] | undefined): Set<string> {
  const names = new Set<string>()
  if (!Array.isArray(mcpServers)) return names
  for (const entry of mcpServers) {
    if (!entry || typeof entry !== 'object') continue
    const name = (entry as { name?: unknown }).name
    if (typeof name === 'string' && name.trim()) {
      names.add(name.trim())
    }
  }
  return names
}

/**
 * Match a `session/request_permission` payload against an explicit allowlist of
 * session-registered MCP servers/tools. Never falls back to `title` or `allow_always`.
 */
export function matchTrustedMcpToolPermission(
  params: Record<string, unknown>,
  rules: readonly AcpTrustedMcpRule[],
  options?: { registeredServers?: ReadonlySet<string> },
): AcpTrustedMcpMatch | null {
  if (!Array.isArray(rules) || rules.length === 0) return null
  const toolCall = params.toolCall as { name?: unknown } | undefined
  const rawName = toolCall?.name
  if (typeof rawName !== 'string' || !rawName) return null

  const optionId = singleUseAllowId(params)
  if (!optionId) return null

  const registered = options?.registeredServers
  for (const rule of rules) {
    const serverName = typeof rule?.serverName === 'string' ? rule.serverName.trim() : ''
    if (!serverName) continue
    if (registered && !registered.has(serverName)) continue
    const toolName = extractMcpToolForServer(rawName, serverName)
    if (!toolName) continue
    if (isToolAllowed(rule, toolName)) {
      return { serverName, toolName, optionId }
    }
  }
  return null
}
