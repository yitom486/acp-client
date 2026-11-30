import { clientError } from '../../../application/client-error'
import type { AcpErrorStage, AppError } from '../../../domain/contracts'

export function sendNotification(method: string, params: unknown) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
}

export function sendResponse(id: string | number, result: unknown) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}

export function sendError(id: string | number | null, code: number, message: string, data?: unknown) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, data } }) + '\n')
}

export function sendClientError(id: string | number, error: AppError, fallback = -32000) {
  const codes = {
    ACP_NOT_CONNECTED: -32002,
    ACP_UNSUPPORTED: -32601,
    INVALID_ARGUMENT: -32602,
    CANCELLED: -32800,
    UNAUTHORIZED: -32000,
  } as const
  sendError(id, codes[error.code as keyof typeof codes] ?? fallback, error.message, error)
}

export function sendClientUnavailable(id: string | number, stage: AcpErrorStage) {
  sendClientError(id, clientError(stage, 'ACP_NOT_CONNECTED', 'Client not connected'))
}

export function sendSessionUnavailable(id: string | number, stage: AcpErrorStage, sessionId: unknown) {
  sendClientError(id, {
    ...clientError(stage, 'INVALID_STATE', `Session ${sessionId} not found`),
    nextAction: 'check_session',
  }, -32004)
}
