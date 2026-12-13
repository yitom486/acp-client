import type { AcpConnectionStatus } from '../../../domain/contracts'
import type { HostTerminalEnvOptions, HostTerminalEnvPolicy } from '../../../ports'
import { ACP_CLIENT_VERSION } from '../../../version'
import { AcpClient } from '../sdk/acp-client'
import { SidecarElicitations } from './elicitations'
import { SidecarNativeRequests } from './native-requests'
import { SidecarPermissions } from './permissions'
import { sendClientError, sendError, sendNotification, sendResponse } from './rpc-output'

export class SidecarConnection {
  private currentClient: AcpClient | null = null
  private generation = 0
  readonly permissions = new SidecarPermissions()
  readonly elicitations = new SidecarElicitations()
  readonly nativeRequests = new SidecarNativeRequests()

  constructor(
    private readonly clearSessions: () => void,
    private readonly onSessionUpdate?: (update: Record<string, unknown>) => void,
  ) {}

  get client(): AcpClient | null {
    return this.currentClient
  }

  async connect(id: string | number, params: any): Promise<void> {
    const generation = ++this.generation
    try {
      try {
        await this.detach()?.disconnect()
      } catch {
        // A connection can still be replaced when cleanup reports an error.
      }
      if (generation !== this.generation) {
        sendError(id, -32800, 'Connection request superseded')
        return
      }

      const {
        runtime,
        fallbackRuntime,
        workspaceRoot,
        clientInfo,
        dataDir,
        proxy,
        env,
        customCommand,
        customArgs,
        requestTimeoutMs,
        promptIdleTimeoutMs,
        promptMaxDurationMs,
        permissionTimeoutMs,
        elicitationTimeoutMs,
        quotaCacheTtlMs,
        maxReadBytes,
        terminalOutputByteLimit,
        terminalEnv,
        hostCapabilities,
        nativeNotifications,
        nativeRequests,
        resources,
      } = params ?? {}
      const sanitizeStringList = (value: unknown): string[] | undefined =>
        Array.isArray(value)
          ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          : undefined
      const rawTerminalEnv =
        terminalEnv && typeof terminalEnv === 'object' && !Array.isArray(terminalEnv)
          ? (terminalEnv as Record<string, unknown>)
          : undefined
      const policy: HostTerminalEnvPolicy | undefined =
        rawTerminalEnv?.policy === 'inherit' || rawTerminalEnv?.policy === 'minimal'
          ? rawTerminalEnv.policy
          : undefined
      const allowedEnvKeys = sanitizeStringList(rawTerminalEnv?.allowedEnvKeys)
      const blockedEnvKeys = sanitizeStringList(rawTerminalEnv?.blockedEnvKeys)
      const sanitizedTerminalEnv: HostTerminalEnvOptions | undefined = rawTerminalEnv
        ? {
            ...(policy ? { policy } : {}),
            ...(allowedEnvKeys ? { allowedEnvKeys } : {}),
            ...(blockedEnvKeys ? { blockedEnvKeys } : {}),
          }
        : undefined
      const effectivePermissionTimeoutMs =
        typeof permissionTimeoutMs === 'number' && Number.isFinite(permissionTimeoutMs) && permissionTimeoutMs >= 0
          ? permissionTimeoutMs
          : 300_000
      const effectiveElicitationTimeoutMs =
        typeof elicitationTimeoutMs === 'number' && Number.isFinite(elicitationTimeoutMs) && elicitationTimeoutMs >= 0
          ? elicitationTimeoutMs
          : effectivePermissionTimeoutMs
      const createClientFor = (targetRuntime: any) =>
        new AcpClient({
          runtime: targetRuntime,
          workspaceRoot: workspaceRoot ?? process.cwd(),
          clientInfo: clientInfo ?? { name: 'acp-engine', version: ACP_CLIENT_VERSION },
          dataDir,
          proxy,
          env,
          requestTimeoutMs,
          promptIdleTimeoutMs,
          promptMaxDurationMs,
          quotaCacheTtlMs,
          maxReadBytes,
          terminalOutputByteLimit,
          terminalEnv: sanitizedTerminalEnv,
          hostCapabilities,
          resources,
          callbacks: {
            onStatusChange: (status: AcpConnectionStatus, detail?: string) => {
              if (generation !== this.generation) return
              if (status === 'disconnected') {
                this.permissions.cancelAll()
                this.elicitations.cancelAll()
              }
              sendNotification('status/change', { status, detail })
            },
            onSessionUpdate: (update: Record<string, unknown>) => {
              if (generation !== this.generation) return
              this.onSessionUpdate?.(update)
              sendNotification('session/update', update)
            },
            onSessionEvent: (event) => {
              if (generation === this.generation) sendNotification('session/event', event)
            },
            onStderrLine: (line: string) => {
              if (generation !== this.generation) return
              sendNotification('stderr/line', { line })
            },
            onPermissionRequest: (payload) => generation === this.generation
              ? this.permissions.request(payload, effectivePermissionTimeoutMs)
              : Promise.resolve({ outcome: 'cancelled' }),
            onElicitationRequest: (payload) => generation === this.generation
              ? this.elicitations.request(payload, effectiveElicitationTimeoutMs)
              : Promise.resolve({ action: 'cancel' }),
            onElicitationComplete: (payload) => {
              if (generation === this.generation) sendNotification('elicitation/complete', payload)
            },
            ...(nativeNotifications === true ? {
              onNativeNotification: (notification) => {
                if (generation === this.generation) sendNotification('agent/native_notification', notification)
              },
            } : {}),
            ...(nativeRequests === true ? {
              onNativeRequest: (request) => generation === this.generation
                ? this.nativeRequests.request(request, effectivePermissionTimeoutMs)
                : Promise.resolve(undefined),
            } : {}),
            onLog: (level, msg, meta) => {
              console.error(`[acp:${level}]`, msg, meta ?? '')
            },
          },
        })

      const primaryRuntime = customCommand
        ? {
            id: runtime ?? 'custom',
            name: runtime ?? 'Custom Agent',
            description: 'Custom command launched via acp-engine',
            command: customCommand,
            args: Array.isArray(customArgs) ? customArgs : [],
            requiredEnvKeys: [],
          }
        : runtime ?? 'codex-native'
      let resolvedRuntimeId = typeof primaryRuntime === 'string' ? primaryRuntime : primaryRuntime.id
      let next = createClientFor(primaryRuntime)
      this.currentClient = next

      let connectResult = await next.connect()
      if (generation !== this.generation) {
        sendError(id, -32800, 'Connection request superseded')
        return
      }
      if (
        !connectResult.ok &&
        !customCommand &&
        typeof fallbackRuntime === 'string' &&
        fallbackRuntime.trim().length > 0 &&
        fallbackRuntime.trim() !== resolvedRuntimeId
      ) {
        try {
          await next.disconnect()
        } catch {
          // Ignore failed primary cleanup before ACP fallback.
        }
        if (generation !== this.generation) {
          sendError(id, -32800, 'Connection request superseded')
          return
        }
        resolvedRuntimeId = fallbackRuntime.trim()
        next = createClientFor(resolvedRuntimeId)
        this.currentClient = next
        connectResult = await next.connect()
        if (generation !== this.generation) {
          sendError(id, -32800, 'Connection request superseded')
          return
        }
      }
      if (!connectResult.ok) {
        sendClientError(id, connectResult.error, -32001)
        return
      }

      sendResponse(id, {
        success: true,
        status: next.currentStatus,
        resolvedRuntime: resolvedRuntimeId,
        initResponse: connectResult.value.init,
      })
    } catch (err: any) {
      sendError(id, -32000, err?.message ?? String(err))
    }
  }

  async disconnect(id: string | number): Promise<void> {
    const generation = ++this.generation
    try {
      await this.detach()?.disconnect()
      if (generation === this.generation) sendNotification('status/change', { status: 'disconnected' })
      sendResponse(id, { success: true })
    } catch (err: any) {
      sendError(id, -32000, err?.message ?? String(err))
    }
  }

  async shutdown(): Promise<void> {
    ++this.generation
    try { await this.detach()?.disconnect() } catch {}
  }

  private detach(): AcpClient | null {
    const previous = this.currentClient
    this.currentClient = null
    this.clearSessions()
    this.permissions.cancelAll()
    this.elicitations.cancelAll()
    this.nativeRequests.cancelAll()
    return previous
  }
}
