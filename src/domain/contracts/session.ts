export type AcpSessionRestoreMethod = 'resume' | 'load' | 'new'

export interface AcpSessionRestoreAttempt {
  method: 'resume' | 'load'
  ok: boolean
  tries: number
  error?: string
}

export type AcpSessionRestorePolicy = 'restore-or-create' | 'restore-only'

export interface AcpSessionOpenReport {
  sessionId: string
  requestedSessionId: string | null
  restoreMethod: AcpSessionRestoreMethod
  sessionRestored: boolean
  restoreAttempts: AcpSessionRestoreAttempt[]
  /** An accepted descriptor was included in the successful RPC. Tool discovery is separate. */
  mcpStatus: 'none' | 'accepted' | 'not_accepted'
}

export interface AcpListSessionsOptions {
  cwd?: string | null
  cursor?: string | null
}

export interface AcpSessionInfo {
  sessionId: string
  cwd: string
  title?: string | null
  updatedAt?: string | null
  additionalDirectories?: string[]
  _meta?: Record<string, unknown> | null
}

export interface AcpSessionPage {
  sessions: AcpSessionInfo[]
  nextCursor: string | null
}

/** Host callbacks advertised to the Agent for this client workspace. */
export interface AcpHostCapabilities {
  readTextFile?: boolean
  writeTextFile?: boolean
  terminal?: boolean
}
