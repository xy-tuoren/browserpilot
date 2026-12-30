import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BROWSERPILOT_VERSION,
  readAgentEventStream,
  type AgentChatRequest,
  type AgentPermissionDecision,
  type AgentStreamEvent,
  type AgentTestResult,
  type BrowserClientInfo,
  type BrowserTarget,
  type ResolvedBrowserTarget,
  type DetectedAgentInfo,
  type SessionInfo,
  type TabGroupColor,
} from '@browserpilot/protocol'
import {
  isDaemonReachable,
  loadOrCreateDaemonConfig,
  probeDaemonHealth,
  type DaemonConfigFile,
  type DaemonHealthProbe,
} from './config.js'
import type { ToolExecutionResult } from './tools.js'
import type { ToolCallOptions } from './tools/types.js'
import { invalidBatchControls } from './tools/batch-controls.js'

const rawDir = path.dirname(fileURLToPath(import.meta.url))
const __dirname = path.basename(rawDir) === 'chunks' ? path.dirname(rawDir) : rawDir

/** A local Codex thread can invoke fresh CLI and stdio processes every turn.
 * Keep the original thread identifier out of the daemon request and Chrome. */
export function localGroupTask(): string | undefined {
  const thread = process.env.CODEX_THREAD_ID?.trim()
  return thread ? 'thread:' + createHash('sha256').update(thread).digest('hex').slice(0, 32) : undefined
}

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
      windowsHide: true,
      env: { ...process.env, BROWSERPILOT_DAEMON_TOKEN: cfg.token },
    },
  )
  child.unref()
}

/** The daemon only switches to a line stream if a confirmation actually opens.
 * The final, unterminated JSON document is mandatory even after valid notices. */
async function readProgressResponse(response: Response, onApproval: NonNullable<ToolCallOptions['onApproval']>) {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      let end: number
      while ((end = buffer.indexOf('\n')) >= 0) {
        const event = JSON.parse(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
        if (!['waiting_for_approval', 'waiting_for_user'].includes(event.status) || !Number.isSafeInteger(event.tabId) ||
            !Number.isSafeInteger(event.expiresAt) || typeof event.action !== 'string' ||
            !/^[a-z_]{1,48}$/.test(event.action)) throw new Error('Invalid page approval notice')
        onApproval({ status: event.status, action: event.action, tabId: event.tabId, expiresAt: event.expiresAt })
      }
      if (done) return JSON.parse(buffer)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export class DaemonClient {
  toolOptions?: ToolCallOptions
  readonly config: DaemonConfigFile

  constructor(config: DaemonConfigFile) {
    this.config = config
  }

  static async restartLocalDaemon(
    cfg: DaemonConfigFile,
    options?: {
      previousClientCount?: number
      reconnectTimeoutMs?: number
      reconnected?: (clients: NonNullable<DaemonHealthProbe['clients']>) => boolean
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
        const clients = probe?.clients ?? []
        if (options?.reconnected ? options.reconnected(clients) : clients.length > 0) break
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

  private async request<T>(
    method: string,
    route: string,
    body?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal; onApproval?: ToolCallOptions['onApproval'] },
  ): Promise<T> {
    const serializedBody = body !== undefined ? JSON.stringify(body) : undefined
    const timeoutMs = options?.timeoutMs ?? 30_000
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
        signal: timeoutMs > 0
          ? AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(options?.signal ? [options.signal] : [])])
          : options?.signal,
      })
    } catch (error) {
      const isTimeout =
        error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
      throw new DaemonRequestError(
        isTimeout
          ? `Daemon request ${method} ${route} timed out after ${timeoutMs}ms (check that Chrome & BrowserPilot extension are responsive, or run "browserpilot doctor")`
          : error instanceof Error
            ? error.message
            : String(error),
        failedBeforeConnecting(error) ? 'not-sent' : 'unknown',
        undefined,
        error,
      )
    }
    // These statuses are rejected by the daemon before dispatching /api/tool.
    const rejected = [400, 401, 403, 404, 405, 413].includes(res.status)
    let data: T & { error?: string }
    try {
      data = options?.onApproval && res.headers.get('content-type')?.startsWith('application/x-ndjson')
        ? await readProgressResponse(res, options.onApproval)
        : await res.json() as T & { error?: string }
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

  async health(timeoutMs = 5_000): Promise<{
    ok: boolean
    version: string
    pid?: number
    uptimeMs: number
    primaryClientId?: string | null
    pinnedClientId?: string | null
    clients: BrowserClientInfo[]
  }> {
    return await this.request('GET', '/api/health', undefined, { timeoutMs })
  }

  async selectClient(client: string): Promise<BrowserClientInfo> {
    const res = await this.request<{ client: BrowserClientInfo }>('POST', '/api/clients/select', { client })
    return res.client
  }

  /** Resolve once at the start of a multi-step operation, without changing the pinned default. */
  async resolveTarget(target: BrowserTarget): Promise<ResolvedBrowserTarget> {
    const resolved = await this.request<ResolvedBrowserTarget>('POST', '/api/targets/resolve', target)
    if (!resolved?.clientId || !Number.isSafeInteger(resolved.tabId) ||
        (target.tabId !== undefined && resolved.tabId !== target.tabId)) {
      throw new Error('Could not confirm the target browser and tab. Reconnect BrowserPilot and try again.')
    }
    return resolved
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

  async callTool(name: string, args: Record<string, unknown> = {}, captureId?: string, options = this.toolOptions): Promise<ToolExecutionResult> {
    if (name === 'browser_batch') {
      const invalid = invalidBatchControls(args)
      if (invalid) return invalid
    }
    const requestedTimeout =
      typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
        ? args.timeoutMs
        : undefined
    const timeoutMs =
      requestedTimeout !== undefined
        ? Math.min(2_147_483_647, Math.max(requestedTimeout + 15_000, 30_000))
        : name === 'browser_handoff'
          ? 330_000
          : name === 'browser_exec' || name === 'browser_record' || name === 'browser_batch' || name === 'browser_downloads'
            ? 90_000
            : 60_000
    // An old daemon must reject a tracked write instead of silently ignoring its operation ID.
    const tracked = name === 'browser_batch' && (args.operationId !== undefined || args.resumeFrom !== undefined ||
      (args.cancel !== undefined && args.cancel !== false && args.cancel !== 'false'))
    // Older daemons ignore unfamiliar optional arguments. Protect commands
    // whose meaning would change, including any writes before an exact check.
    const needsV2 = (name === 'browser_handoff' && args.choices !== undefined) ||
      (name === 'browser_find' && (args.frame !== undefined || args.includeIframes === false)) ||
      (name === 'browser_wait' && args.expectedExactText !== undefined) ||
      (name === 'browser_shortcuts' && args.action === 'save' && Array.isArray(args.steps) &&
        args.steps.some(step => step?.datePreset !== undefined)) ||
      (name === 'browser_batch' && Array.isArray(args.steps) && args.steps.some(step => step?.action === 'assert_text_exact'))
    const route = (needsV2 ? '/api/tool/v2' : '/api/tool') + (tracked ? '/batch' : '')
    const batchAttempt = tracked && Array.isArray(args.steps) ? randomUUID() : undefined
    const send = async (input: Record<string, unknown>, timeout: number, attempt?: string) => {
      // A receipt lookup is a read, never a new execution or approval request.
      const execution = !tracked || !!attempt
      const result = await this.request<ToolExecutionResult | null>(
        'POST', route, { name, args: input, batchAttempt: attempt, captureId, ...(execution && {
          source: options?.source, progress: !!options?.onApproval,
          groupTask: options?.groupTask,
          deadline: Math.min(Date.now() + timeout, options?.deadline ?? Infinity),
        }) },
        { timeoutMs: timeout, signal: options?.signal, onApproval: options?.onApproval },
      )
      if (!result || !Array.isArray(result.content) || result.content.some((part) => !part || typeof part.type !== 'string')) {
        throw new DaemonRequestError(`Invalid tool result in daemon response for ${name}`, 'unknown')
      }
      return result
    }
    try {
      return await send(args, timeoutMs, batchAttempt)
    } catch (error) {
      if (needsV2 && error instanceof DaemonRequestError && (error.status === 403 || error.status === 404)) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'The running daemon does not support this request. Finish active tasks, then update BrowserPilot and run "browserpilot daemon restart".' }],
          structuredContent: { status: 'rejected', reason: 'daemon_update_required', next: 'fix_request' },
        }
      }
      if (!options?.signal?.aborted && batchAttempt && error instanceof DaemonRequestError && error.delivery === 'unknown') {
        // A lost response warrants one receipt lookup, never another copy of the steps.
        // A response from another request with this ID cannot confirm our own delivery.
        const { operationId, clientId, tabId, sessionId } = args
        const result = await send({ operationId, clientId, tabId, sessionId }, 3_000).catch(() => null)
        if (result?.meta?.batchAttempt === batchAttempt && result.structuredContent?.operationId === operationId &&
            result.structuredContent?.cached === true) {
          // This lookup stands in for the execution request, which did not finish when cancelled.
          return result.structuredContent.status === 'cancelled' ? { ...result, isError: true } : result
        }
      }
      throw error
    }
  }

  async shutdown(): Promise<void> {
    await this.request('POST', '/api/shutdown', undefined, { timeoutMs: 5_000 }).catch(() => {})
  }

  async reloadExtensions(force = false): Promise<Array<{ clientId: string; reloaded: boolean; reason?: string }>> {
    const res = await this.request<{ results: Array<{ clientId: string; reloaded: boolean; reason?: string }> }>(
      'POST',
      '/api/reload-extensions',
      { force },
      { timeoutMs: 10_000 },
    )
    return res.results ?? []
  }

  /** Use a distinct endpoint so older daemons cannot accidentally reload every extension. */
  async reloadManagedExtension(): Promise<void> {
    await this.request('POST', '/api/reload-managed-extension', {}, { timeoutMs: 10_000 })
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

  /** Older daemons count cached tabs after detach. Only a complete live read
   * from every extension and an idle agent runner can disprove that count. */
  async confirmIdleExtensions(clientIds: string[]): Promise<boolean> {
    if (!clientIds.length) return false
    const signal = AbortSignal.timeout(2_500)
    try {
      const results = await Promise.all(clientIds.map(async clientId => {
        const result = await this.callTool('browser_tabs', { clientId }, undefined, { signal })
        const tabs = result.meta?.tabs
        return !result.isError && Array.isArray(tabs) && tabs.length > 0 &&
          tabs.every(tab => Number.isSafeInteger(tab?.tabId) && tab.attached === false)
      }))
      if (!results.every(Boolean)) return false
      const agents = await this.request<{ ok: boolean; activeRuns?: unknown }>('GET', '/api/agents', undefined, { signal })
      return agents.ok === true && Array.isArray(agents.activeRuns) && agents.activeRuns.length === 0
    } catch {
      return false
    }
  }

  async listAgents(): Promise<DetectedAgentInfo[]> {
    const res = await this.request<{ agents: DetectedAgentInfo[] }>('GET', '/api/agents')
    return res.agents ?? []
  }

  async testAgent(agentId: string): Promise<AgentTestResult> {
    return await this.request<AgentTestResult>('POST', '/api/agents/test', { agentId })
  }

  async replyToPermission(decision: AgentPermissionDecision): Promise<boolean> {
    const reply = await this.request<{ resolved: boolean }>('POST', '/api/agent/permission', decision, { timeoutMs: 5_000 })
    return reply.resolved === true
  }

  async streamAgentChat(
    chatReq: AgentChatRequest,
    onEvent: (event: AgentStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const endpoint = chatReq.replyPageDigest || chatReq.replyId ? 'reply' : 'chat'
    const res = await fetch(`http://${this.config.host}:${this.config.port}/api/agent/${endpoint}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(chatReq),
      signal,
    })
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => null) as { error?: string } | null
      throw new Error(data?.error || `Agent chat failed with HTTP ${res.status}`)
    }
    await readAgentEventStream(res.body.getReader(), onEvent)
  }
}
