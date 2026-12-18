/** 从 initialize 的 agentCapabilities 解析会话恢复与 prompt 能力 */

import type { AcpPromptCapabilities } from "../contracts"

export function parseLoadSessionSupported(caps?: Record<string, unknown> | null): boolean {
  return caps?.loadSession === true
}

/**
 * ACP：`sessionCapabilities.resume` 可为 `true` 或非空对象（codex-acp 用 `{}`）。
 */
export function parseResumeSessionSupported(caps?: Record<string, unknown> | null): boolean {
  return hasSessionCapability(caps, 'resume')
}

export function hasSessionCapability(
  caps: Record<string, unknown> | null | undefined,
  capability: 'resume' | 'list' | 'close' | 'delete',
): boolean {
  const sessionCaps =
    caps?.sessionCapabilities && typeof caps.sessionCapabilities === 'object'
      ? (caps.sessionCapabilities as Record<string, unknown>)
      : null
  if (!sessionCaps) return false
  const value = sessionCaps[capability]
  return value === true || (value !== null && typeof value === 'object' && !Array.isArray(value))
}

/** ACP：HTTP 传输的 MCP server 是可选能力，Agent 未声明时不能注入 */
export function parseMcpHttpSupported(caps: Record<string, unknown>): boolean {
  const mcpCaps =
    caps.mcpCapabilities && typeof caps.mcpCapabilities === 'object'
      ? (caps.mcpCapabilities as Record<string, unknown>)
      : null
  return mcpCaps?.http === true
}

export type AudioPromptSupport = 'supported' | 'unsupported' | 'unknown' | 'transport-unavailable'

export type AcpSteeringMode = 'inject' | 'queue'
export type AcpForkMode = 'checkpoint' | 'tip' | false
export type AcpApprovalEnforcement = 'provider' | 'host'

/**
 * Effective session capabilities for a runtime.
 * Plugins declare upper bounds statically; handshake responses may only narrow
 * declared capabilities and never widen them.
 */
export interface AcpAgentCapabilities {
  loadSession: boolean
  resumeSession: boolean
  listSessions: boolean
  closeSession: boolean
  deleteSession: boolean
  mcpHttp: boolean
  imagePrompts: boolean
  audioPrompts: boolean
  /** Prefer this state over the legacy boolean when deciding whether to try audio. */
  audioPromptSupport?: AudioPromptSupport
  embeddedContext: boolean
  steering: AcpSteeringMode
  compaction: boolean
  compactionInstructions: boolean
  fork: AcpForkMode
  rewind: boolean
  approvalEnforcement: AcpApprovalEnforcement
}

const DEFAULT_DECLARED_CAPABILITIES: AcpAgentCapabilities = {
  loadSession: true,
  resumeSession: true,
  listSessions: true,
  closeSession: true,
  deleteSession: true,
  mcpHttp: true,
  imagePrompts: true,
  audioPrompts: true,
  embeddedContext: true,
  steering: 'queue',
  compaction: false,
  compactionInstructions: false,
  fork: false,
  rewind: false,
  approvalEnforcement: 'host',
}

export function resolveDeclaredCapabilities(
  declared?: Partial<AcpAgentCapabilities>,
): AcpAgentCapabilities {
  return {
    ...DEFAULT_DECLARED_CAPABILITIES,
    ...declared,
    audioPromptSupport: declared?.audioPrompts === false ? 'unsupported' : 'unknown',
  }
}

/**
 * Compute live capabilities by narrowing statically declared upper bounds
 * against `initialize.agentCapabilities`. Live sessions may only narrow,
 * never widen a capability explicitly disabled by the runtime plugin.
 */
export function narrowAgentCapabilities(
  declared: Partial<AcpAgentCapabilities> | undefined,
  agentCapabilities?: Record<string, unknown> | null,
): AcpAgentCapabilities {
  const upper = resolveDeclaredCapabilities(declared)
  if (!agentCapabilities || typeof agentCapabilities !== 'object') {
    return upper
  }
  const promptCaps = parsePromptCapabilities(agentCapabilities)
  const audioPromptSupport = !upper.audioPrompts || promptCaps.audio === false
    ? 'unsupported' : promptCaps.audio === true ? 'supported' : 'unknown'
  return {
    ...upper,
    loadSession: upper.loadSession && parseLoadSessionSupported(agentCapabilities),
    resumeSession: upper.resumeSession && parseResumeSessionSupported(agentCapabilities),
    listSessions: upper.listSessions && hasSessionCapability(agentCapabilities, 'list'),
    closeSession: upper.closeSession && hasSessionCapability(agentCapabilities, 'close'),
    deleteSession: upper.deleteSession && hasSessionCapability(agentCapabilities, 'delete'),
    mcpHttp: upper.mcpHttp && parseMcpHttpSupported(agentCapabilities),
    imagePrompts: upper.imagePrompts && promptCaps.image === true,
    audioPrompts: audioPromptSupport === 'supported',
    audioPromptSupport,
    embeddedContext: upper.embeddedContext && promptCaps.embeddedContext === true,
  }
}

export function parsePromptCapabilities(caps: Record<string, unknown>): AcpPromptCapabilities {
  const raw =
    caps.promptCapabilities && typeof caps.promptCapabilities === 'object'
      ? (caps.promptCapabilities as Record<string, unknown>)
      : null
  if (!raw) return {}
  return {
    image: raw.image === true,
    ...(typeof raw.audio === 'boolean' ? { audio: raw.audio } : {}),
    embeddedContext: raw.embeddedContext === true,
  }
}

/** Describe what a host can safely offer. An unknown rewind must not be labelled as undoing a turn. */
export function sessionControls(caps: AcpAgentCapabilities, checkpoint?: 'turn' | 'message') {
  return {
    steering: caps.steering,
    fork: caps.fork,
    checkpoint: caps.fork === 'checkpoint' ? checkpoint ?? null : null,
    compact: !caps.compaction ? false : caps.compactionInstructions ? 'instructions' : 'plain',
    rewind: !caps.rewind ? false : checkpoint === 'turn' ? 'conversation' :
      checkpoint === 'message' ? 'files' : 'provider',
    approval: caps.approvalEnforcement,
  } as const
}
export type AcpSessionControls = ReturnType<typeof sessionControls>
