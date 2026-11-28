import type { AcpErrorStage, AppError, AppErrorCode } from '../domain/contracts'
import { SdkRequestTimeoutError } from '../ports'
import { isAuthenticationRequired } from './session-open'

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

export function rpcFailure(stage: AcpErrorStage, error: unknown, fallback: AppErrorCode = 'ACP_PROTOCOL_ERROR'): AppError {
  const message = error instanceof Error ? error.message : String(error)
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  const failure = clientError(stage,
    error instanceof SdkRequestTimeoutError ? 'ACP_TIMEOUT'
      : code === -32601 ? 'ACP_UNSUPPORTED'
      : code === -32800 ? 'CANCELLED'
      : isAuthenticationRequired(message) ? 'UNAUTHORIZED' : fallback,
    message,
  )
  return typeof code === 'number' ? { ...failure, rpcCode: code } : failure
}
