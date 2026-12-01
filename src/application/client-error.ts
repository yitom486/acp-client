import type { AcpErrorStage, AppError, AppErrorCode } from '../domain/contracts'
import { SdkRequestTimeoutError, type RuntimeErrorClassifier } from '../ports'
import { isAuthenticationRequired, safeClassifyRuntimeError } from './session-open'

export function clientError(stage: AcpErrorStage, code: AppErrorCode, message: string): AppError {
  const nextActions: Partial<Record<AppErrorCode, AppError['nextAction']>> = {
    ACP_NOT_CONNECTED: 'connect',
    UNAUTHORIZED: 'authenticate',
    ACP_SPAWN_ERROR: 'check_runtime',
    ACP_SESSION_RESTORE_FAILED: 'open_new_session',
    INVALID_ARGUMENT: 'change_input',
    INVALID_STATE: 'wait',
  }
  let nextAction = nextActions[code] ?? 'none'
  if (nextAction === 'none' && stage === 'mcp_recovery' && code !== 'CANCELLED') nextAction = 'check_mcp'
  if (code === 'ACP_TIMEOUT' && (stage === 'prompt' || stage === 'close_session' || stage === 'delete_session')) {
    nextAction = 'check_session'
  }
  return {
    code,
    message,
    stage,
    nextAction,
  }
}

export function rpcFailure(
  stage: AcpErrorStage,
  error: unknown,
  fallback: AppErrorCode = 'ACP_PROTOCOL_ERROR',
  options?: { method?: string; classifyError?: RuntimeErrorClassifier },
): AppError {
  const message = error instanceof Error ? error.message : String(error)
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined

  if (error instanceof SdkRequestTimeoutError) {
    const failure = clientError(stage, 'ACP_TIMEOUT', message)
    return typeof code === 'number' ? { ...failure, rpcCode: code } : failure
  }

  const classified = safeClassifyRuntimeError(options?.classifyError, error, {
    stage,
    method: options?.method,
  })
  if (classified) {
    const resolvedCode: AppErrorCode =
      classified.code ??
      (classified.kind === 'auth_required'
        ? 'UNAUTHORIZED'
        : classified.kind === 'transient'
          ? 'NETWORK_ERROR'
          : fallback)
    const failure = clientError(stage, resolvedCode, message)
    if (classified.nextAction) {
      failure.nextAction = classified.nextAction
    }
    return typeof code === 'number' ? { ...failure, rpcCode: code } : failure
  }

  const failure = clientError(
    stage,
    code === -32601
      ? 'ACP_UNSUPPORTED'
      : code === -32800
        ? 'CANCELLED'
        : isAuthenticationRequired(message)
          ? 'UNAUTHORIZED'
          : fallback,
    message,
  )
  return typeof code === 'number' ? { ...failure, rpcCode: code } : failure
}
