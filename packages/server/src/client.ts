import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BROWSERPILOT_VERSION,
  type AgentChatRequest,
  type AgentStreamEvent,
  type AgentTestResult,
  type BrowserClientInfo,
  type DetectedAgentInfo,
  type SessionInfo,
  type TabGroupColor,
} from '@browserpilot/protocol'
import {
  isDaemonReachable,
  loadOrCreateDaemonConfig,
  probeDaemonHealth,
  type DaemonConfigFile,
} from './config.js'
import type { ToolExecutionResult } from './tools.js'

const rawDir = path.dirname(fileURLToPath(import.meta.url))
const __dirname = path.basename(rawDir) === 'chunks' ? path.dirname(rawDir) : rawDir

export class DaemonRequestError extends Error {
  constructor(
    message: string,
    readonly delivery: 'not-sent' | 'rejected' | 'unknown',
    readonly status?: number,
    cause?: unknown,
  ) {
    super(message, { cause })
    this.name = 'DaemonRequestError'
  }
}

function failedBeforeConnecting(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 5) return false
  const detail = error as { code?: string; syscall?: string; cause?: unknown; errors?: unknown[] }
  // A reset, timeout while reading, or broken response can happen AFTER a POST was executed.
  if (['ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(detail.code ?? '')) return true
  if (detail.syscall === 'connect' && ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(detail.code ?? '')) return true
  if (Array.isArray(detail.errors) && detail.errors.length > 0) {
    return detail.errors.every((item) => failedBeforeConnecting(item, depth + 1))
  }
  return failedBeforeConnecting(detail.cause, depth + 1)
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim())
    if (!match) return null
    return {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      pre: match[4] ?? '',
    }
  }
  const pa = parse(a)
  const pb = parse(b)
  if (!pa || !pb) return 0
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1
  if (pa.pre === pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  return pa.pre > pb.pre ? 1 : -1
}

function spawnDetachedDaemon(cfg: DaemonConfigFile): void {
  const cliEntry = path.resolve(__dirname, 'cli.js')
  const child = spawn(
    process.execPath,
    [cliEntry, 'daemon', 'run', '--host', cfg.host, '--port', String(cfg.port)],
    {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, BROWSERPILOT_DAEMON_TOKEN: cfg.token },
    },
  )
  child.unref()
}

export class DaemonClient {
  readonly config: DaemonConfigFile

  constructor(config: DaemonConfigFile) {
    this.config = config
  }

  static async restartLocalDaemon(
    cfg: DaemonConfigFile,
    options?: {
      previousClientCount?: number
      reconnectTimeoutMs?: number
      spawnFn?: (cfg: DaemonConfigFile) => void
    },
  ): Promise<DaemonClient> {
    const existing = new DaemonClient(cfg)
    await existing.shutdown()
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100))
      if (!(await isDaemonReachable(cfg))) break
    }
    if (await isDaemonReachable(cfg)) {
      throw new Error(`Previous daemon on ${cfg.host}:${cfg.port} did not stop in time`)
    }

    const spawnDaemon = options?.spawnFn ?? spawnDetachedDaemon
    spawnDaemon(cfg)

    let started = false
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 120))
      if (await isDaemonReachable(cfg)) {
        started = true
        break
      }
    }
    if (!started) {
      throw new Error(`BrowserPilot daemon failed to start on ${cfg.host}:${cfg.port}`)
    }

    const expectedClients = options?.previousClientCount ?? 0
    if (expectedClients > 0) {
      const deadline = Date.now() + (options?.reconnectTimeoutMs ?? 3_000)
      while (Date.now() < deadline) {
        const probe = await probeDaemonHealth(cfg)
        if ((probe?.clients?.length ?? 0) > 0) break
        await new Promise((r) => setTimeout(r, 150))
      }
    }

    return new DaemonClient(cfg)
  }

  static async connectOrStart(overrides?: {
    host?: string
    port?: number
    token?: string
    autoUpgradeIdle?: boolean
    spawnFn?: (cfg: DaemonConfigFile) => void
  }): Promise<DaemonClient> {
    // When caller supplies explicit connection coordinates (e.g. ephemeral test daemon or env override),
    // avoid overwriting ~/.browserpilot/daemon.json with transient port/token values.
    const hasExplicitTarget = Boolean(overrides?.host && overrides?.port && overrides?.token)
    const cfg: DaemonConfigFile = hasExplicitTarget
      ? { host: overrides!.host!, port: overrides!.port!, token: overrides!.token! }
      : await loadOrCreateDaemonConfig(overrides)
    const health = await probeDaemonHealth(cfg)
    if (health) {
      const allowAutoUpgrade =
        (overrides?.autoUpgradeIdle ?? !hasExplicitTarget) &&
        process.env.BROWSERPILOT_NO_AUTO_RESTART !== '1'
      const isOlderDaemon =
        typeof health.version === 'string' && compareSemver(BROWSERPILOT_VERSION, health.version) > 0
      const clients = Array.isArray(health.clients) ? health.clients : []
      const isIdle = clients.every((c) => (c.attachedTabCount ?? 0) === 0)
      if (allowAutoUpgrade && isOlderDaemon && isIdle) {
        try {
          return await DaemonClient.restartLocalDaemon(cfg, {
            previousClientCount: clients.length,
            spawnFn: overrides?.spawnFn,
          })
        } catch {
          // Best-effort auto-upgrade: fall back to existing reachable daemon if restart fails
          if (await isDaemonReachable(cfg)) {
            return new DaemonClient(cfg)
          }
        }
      } else {
        return new DaemonClient(cfg)
      }
    }

    // Auto-spawn local daemon in detached background mode
    const spawnDaemon = overrides?.spawnFn ?? spawnDetachedDaemon
    spawnDaemon(cfg)

    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 120))
      if (await isDaemonReachable(cfg)) {
        return new DaemonClient(cfg)
      }
    }

    throw new Error(`BrowserPilot daemon failed to start on ${cfg.host}:${cfg.port}`)
  }

  private async request<T>(method: string, route: string, body?: unknown): Promise<T> {
    const serializedBody = body !== undefined ? JSON.stringify(body) : undefined
    let res: Response
    try {
      res = await fetch(`http://${this.config.host}:${this.config.port}${route}`, {
        method,
        // A redirect could execute this POST before a second connection fails, obscuring delivery.
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${this.config.token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: serializedBody,
      })
    } catch (error) {
      throw new DaemonRequestError(
        error instanceof Error ? error.message : String(error),
        failedBeforeConnecting(error) ? 'not-sent' : 'unknown', undefined, error,
      )
    }
    // These statuses are rejected by the daemon before dispatching /api/tool.
    const rejected = [400, 401, 403, 404, 405, 413].includes(res.status)
    let data: T & { error?: string }
    try {
      data = await res.json() as T & { error?: string }
    } catch (error) {
      throw new DaemonRequestError(
        `Could not read daemon response for ${method} ${route} (HTTP ${res.status})`,
        rejected ? 'rejected' : 'unknown', res.status, error,
      )
    }
    if (!res.ok) {
      throw new DaemonRequestError(
        data.error || `Daemon request ${method} ${route} failed with HTTP ${res.status}`,
        rejected ? 'rejected' : 'unknown', res.status,
      )
    }
    return data
  }

  async health(): Promise<{
    ok: boolean
    version: string
    pid?: number
    uptimeMs: number
    primaryClientId?: string | null
    clients: BrowserClientInfo[]
  }> {
    return await this.request('GET', '/api/health')
  }

  async selectClient(client: string): Promise<BrowserClientInfo> {
    const res = await this.request<{ client: BrowserClientInfo }>('POST', '/api/clients/select', { client })
    return res.client
  }

  async connectDirectCDP(endpoint: string): Promise<BrowserClientInfo> {
    const res = await this.request<{ client: BrowserClientInfo }>('POST', '/api/connect-cdp', { endpoint })
    return res.client
  }

  async createSession(options?: { id?: string; tabGroup?: string; tabGroupColor?: TabGroupColor; clientId?: string }): Promise<SessionInfo> {
    const res = await this.request<{ session: SessionInfo }>('POST', '/api/sessions', options ?? {})
    return res.session
  }

  async listSessions(clientId?: string): Promise<SessionInfo[]> {
    const query = clientId === undefined ? '' : `?${new URLSearchParams({ clientId })}`
    const res = await this.request<{ sessions: SessionInfo[] }>('GET', `/api/sessions${query}`)
    return res.sessions
  }

  async resetSession(id: string, clientId?: string): Promise<SessionInfo> {
    const res = await this.request<{ session: SessionInfo }>('POST', '/api/sessions/reset', { id, clientId })
    return res.session
  }

  async updateSession(id: string, options: { tabGroup?: string; tabGroupColor?: TabGroupColor; clientId?: string }): Promise<SessionInfo> {
    const res = await this.request<{ session: SessionInfo }>('POST', '/api/sessions/update', { id, ...options })
    return res.session
  }

  async closeSession(id: string, clientId?: string): Promise<boolean> {
    const res = await this.request<{ deleted: boolean }>('POST', '/api/sessions/close', { id, clientId })
    return res.deleted
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolExecutionResult> {
    const result = await this.request<ToolExecutionResult | null>('POST', '/api/tool', { name, args })
    if (!result || !Array.isArray(result.content) || result.content.some((part) => !part || typeof part.type !== 'string')) {
      throw new DaemonRequestError(`Invalid tool result in daemon response for ${name}`, 'unknown')
    }
    return result
  }

  async shutdown(): Promise<void> {
    await this.request('POST', '/api/shutdown').catch(() => {})
  }

  async reloadExtensions(force = false): Promise<Array<{ clientId: string; reloaded: boolean; reason?: string }>> {
    const res = await this.request<{ results: Array<{ clientId: string; reloaded: boolean; reason?: string }> }>(
      'POST',
      '/api/reload-extensions',
      { force },
    )
    return res.results ?? []
  }

  async notifyTurnEnded(
    options: {
      clientId?: string
      sessionId?: string
      detachTabs?: boolean
      closeOpenedTabs?: boolean
      timeoutMs?: number
    } = {},
  ): Promise<{ ok: boolean; detachedTabIds: number[]; closedTabIds: number[] }> {
    const { timeoutMs = 2000, ...body } = options
    const res = await fetch(`http://${this.config.host}:${this.config.port}/api/turn-ended`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const data = (await res.json()) as {
      ok?: boolean
      detachedTabIds?: number[]
      closedTabIds?: number[]
      error?: string
    }
    if (!res.ok) {
      throw new Error(data.error || `Daemon request POST /api/turn-ended failed with HTTP ${res.status}`)
    }
    return {
      ok: Boolean(data.ok),
      detachedTabIds: data.detachedTabIds ?? [],
      closedTabIds: data.closedTabIds ?? [],
    }
  }

  async listAgents(): Promise<DetectedAgentInfo[]> {
    const res = await this.request<{ agents: DetectedAgentInfo[] }>('GET', '/api/agents')
    return res.agents ?? []
  }

  async testAgent(agentId: string): Promise<AgentTestResult> {
    return await this.request<AgentTestResult>('POST', '/api/agents/test', { agentId })
  }

  async streamAgentChat(
    chatReq: AgentChatRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const res = await fetch(`http://${this.config.host}:${this.config.port}/api/agent/chat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(chatReq),
      signal,
    })
    if (!res.ok || !res.body) {
      throw new Error(`Agent chat failed with HTTP ${res.status}`)
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const chunks = buffer.split('\n\n')
      buffer = chunks.pop() ?? ''
      for (const chunk of chunks) {
        const line = chunk
          .split('\n')
          .find((l) => l.startsWith('data:'))
        if (!line) continue
        try {
          onEvent(JSON.parse(line.slice(5).trim()) as AgentStreamEvent)
        } catch {}
      }
    }
  }
}
