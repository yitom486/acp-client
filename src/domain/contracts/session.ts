export type AcpSessionRestoreMethod = 'resume' | 'load' | 'new'

export interface AcpSessionRestoreAttempt {
  method: 'resume' | 'load'
  ok: boolean
  tries: number
  error?: string
}

export type AcpSessionRestorePolicy = 'restore-or-create' | 'restore-only'

export interface AcpSessionMode {
  id: string
  name: string
  description?: string
}

export interface AcpSessionModes {
  currentModeId?: string
  availableModes?: AcpSessionMode[]
}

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

/** Elicitation modes advertised to the Agent during initialize. */
export interface AcpElicitationCapabilities {
  form?: boolean
  url?: boolean
}

/** Host callbacks advertised to the Agent for this client workspace. */
export interface AcpHostCapabilities {
  readTextFile?: boolean
  writeTextFile?: boolean
  terminal?: boolean
  elicitation?: AcpElicitationCapabilities
}

export type AcpElicitationValue = string | number | boolean | string[]

export type AcpElicitationResponse =
  | {
      action: 'accept'
      content?: Record<string, AcpElicitationValue> | null
      _meta?: Record<string, unknown> | null
    }
  | {
      action: 'decline'
      _meta?: Record<string, unknown> | null
    }
  | {
      action: 'cancel'
      _meta?: Record<string, unknown> | null
    }

export interface AcpElicitationCompleteNotification {
  elicitationId: string
  _meta?: Record<string, unknown> | null
}

export interface AcpContentAnnotations {
  audience?: Array<'user' | 'assistant' | string> | null
  priority?: number | null
  lastModified?: string | null
  _meta?: Record<string, unknown> | null
}

export type AcpEmbeddedResourcePayload =
  | {
      uri: string
      text: string
      mimeType?: string | null
      _meta?: Record<string, unknown> | null
    }
  | {
      uri: string
      blob: string
      mimeType?: string | null
      _meta?: Record<string, unknown> | null
    }

/** Official ACP v1 ContentBlock union supported by `session/prompt`. */
export type AcpPromptContentBlock =
  | {
      type: 'text'
      text: string
      annotations?: AcpContentAnnotations | null
      _meta?: Record<string, unknown> | null
    }
  | {
      type: 'image'
      mimeType: string
      data: string
      uri?: string | null
      annotations?: AcpContentAnnotations | null
      _meta?: Record<string, unknown> | null
    }
  | {
      type: 'audio'
      mimeType: string
      data: string
      annotations?: AcpContentAnnotations | null
      _meta?: Record<string, unknown> | null
    }
  | {
      type: 'resource_link'
      uri: string
      name: string
      title?: string | null
      description?: string | null
      mimeType?: string | null
      size?: number | null
      annotations?: AcpContentAnnotations | null
      _meta?: Record<string, unknown> | null
    }
  | {
      type: 'resource'
      resource: AcpEmbeddedResourcePayload
      annotations?: AcpContentAnnotations | null
      _meta?: Record<string, unknown> | null
    }
