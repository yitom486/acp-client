export class McpDiscoveryTimeoutError extends Error {
  constructor(message = 'Timed out waiting for the agent to rediscover MCP tools; reconnect the agent') {
    super(message)
    this.name = 'McpDiscoveryTimeoutError'
  }
}

/** A host observation of MCP discovery/transport, independent of ACP and any UI. */
export interface AcpMcpHealthMonitor {
  readonly discoveries: number
  readonly disconnects: number
  readonly activeClients?: number
  readonly lastDiscoveredAt?: string | null
  readonly hasDiscoveredClient: boolean
  /** May skip a restore only if discovery followed the most recent disconnect. */
  needsRecovery?(since: number): boolean
  waitForDiscovery(after: number, signal: AbortSignal, timeoutMs?: number): Promise<void>
}

/** Call discovered after tools/list succeeds, and closed when its transport closes. */
export class McpConnectionHealth implements AcpMcpHealthMonitor {
  private clients = new Set<object>()
  private listeners = new Set<() => void>()
  private discoveryCount = 0
  private disconnectCount = 0
  private disconnectsAtDiscovery = 0
  private lastDiscoveredAtValue: string | null = null

  get discoveries(): number { return this.discoveryCount }
  get disconnects(): number { return this.disconnectCount }
  get activeClients(): number { return this.clients.size }
  get lastDiscoveredAt(): string | null { return this.lastDiscoveredAtValue }
  get hasDiscoveredClient(): boolean { return this.clients.size > 0 }

  discovered(client: object): void {
    this.clients.add(client)
    this.disconnectsAtDiscovery = this.disconnectCount
    ++this.discoveryCount
    this.lastDiscoveredAtValue = new Date().toISOString()
    for (const listener of this.listeners) listener()
  }

  closed(client: object): void {
    if (this.clients.delete(client)) ++this.disconnectCount
  }

  needsRecovery(since: number): boolean {
    return this.disconnectCount > since && this.disconnectCount > this.disconnectsAtDiscovery
  }

  waitForDiscovery(after: number, signal: AbortSignal, timeoutMs = 10_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        this.listeners.delete(check)
        signal.removeEventListener('abort', abort)
      }
      const abort = () => { cleanup(); reject(new Error('MCP discovery cancelled')) }
      const check = () => {
        // The client that listed tools may have closed while the restore RPC was in flight.
        if (this.discoveries <= after || !this.hasDiscoveredClient || this.disconnectsAtDiscovery !== this.disconnectCount) return
        cleanup()
        resolve()
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new McpDiscoveryTimeoutError())
      }, timeoutMs)
      this.listeners.add(check)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      else check()
    })
  }
}
