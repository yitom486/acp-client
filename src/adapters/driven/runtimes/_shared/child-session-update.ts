const childStates = new Map([
  ['created', 'working'], ['running', 'working'], ['working', 'working'], ['idle', 'idle'],
  ['completed', 'completed'], ['failed', 'failed'], ['interrupted', 'stopped'], ['stopped', 'stopped'],
])

export function childSessionUpdate(params: Record<string, unknown>): Record<string, unknown> | undefined {
  const { rootSessionId, childSessionId, parentSessionId, type } = params
  if (typeof rootSessionId !== 'string' || !rootSessionId ||
      typeof childSessionId !== 'string' || !childSessionId) return undefined

  const state = type === 'status' ? childStates.get(String(params.status ?? params.state)) : undefined
  const childUpdate = type === 'update' ? params.update as Record<string, unknown> | undefined : undefined
  if (!state && typeof childUpdate?.sessionUpdate !== 'string') return undefined

  const label = params.label ?? params.title
  const error = typeof params.error === 'string' ? params.error : (params.error as { message?: unknown } | undefined)?.message
  return {
    sessionId: rootSessionId,
    _meta: params._meta,
    update: {
      sessionUpdate: 'subagent_update',
      agentId: childSessionId,
      ...(typeof parentSessionId === 'string' && parentSessionId !== rootSessionId ? { parentAgentId: parentSessionId } : {}),
      ...(typeof label === 'string' ? { label } : {}),
      ...(state ? { state } : { childUpdate }),
      ...(params.started === true || params.status === 'running' ? { started: true } : {}),
      ...(typeof params.tokens === 'number' && Number.isSafeInteger(params.tokens) && params.tokens >= 0
        ? { tokens: params.tokens }
        : {}),
      ...(state === 'failed' && typeof error === 'string' ? { error } : {}),
    },
  }
}
