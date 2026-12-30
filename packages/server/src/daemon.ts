import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  DirectCDPTransport,
  ExtensionBridgeTransport,
  SessionManager,
  type CDPTransport,
  type ExtensionChannel,
} from '@browserpilot/core'
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  BROWSERPILOT_VERSION,
  type BridgeMessage,
  type BrowserClientInfo,
  type BrowserTarget,
  type ResolvedBrowserTarget,
  type ExtensionHelloMessage,
  type TabGroupColor,
} from '@browserpilot/protocol'
import { AgentRunner } from './agent/index.js'
import { openInspection } from './agent/inspection.js'
import { AgentReplies } from './agent/replies.js'
import { compareSemver } from './client.js'
import { loadOrCreateDaemonConfig, writeDaemonRuntimeInfo, type DaemonConfigFile } from './config.js'
import { handleExtendedDaemonRoutes } from './daemon-routes.js'
import { DemoSessions } from './demo-sessions.js'
import type { ShortcutRun } from './shortcut-run.js'
import {
  DEFAULT_MAX_HTTP_BODY_BYTES,
  HttpRequestError,
  isAllowedCorsOrigin,
  readJsonBodyWithLimit,
} from './http-utils.js'
import { createMountedMcpHttpHandler, resolveMcpToolDefinitions, type MountedMcpHttpHandler } from './mcp.js'
import { isNonWebNavigation } from './tools/access-policy.js'
import { computeChromeExtensionId, getStableExtensionDir } from './native-install.js'
import { addSchedule, DaemonScheduler, listSchedules, removeSchedule } from './scheduler.js'
import { executeTool, type ToolRuntimeContext } from './tools.js'

interface ConnectedBackend {
  info: BrowserClientInfo
  transport: CDPTransport
  manager: SessionManager
}

export interface DaemonOptions {
  host?: string
  port?: number
  token?: string
  persistRuntime?: boolean
  /** Hard byte limit for incoming HTTP JSON request bodies (default 32 MiB) */
  maxBodyBytes?: number
  /** Extra chrome-extension IDs permitted to call Daemon APIs via CORS */
  allowedExtensionIds?: string[]
}

/**
 * Local BrowserPilot Daemon managing:
 * - Authenticated Extension WebSocket connections (direct WS or proxied from Native Messaging Host)
 * - Direct CDP browser connections (--remote-debugging-port)
 * - Stateful isolated sessions and unified HTTP API for CLI, MCP & SDK clients
 */
export class BrowserPilotDaemon {
  private httpServer: http.Server | null = null
  private wss: WebSocketServer | null = null
  private backends = new Map<string, ConnectedBackend>()
  private pinnedClientId: string | null = null
  private config: DaemonConfigFile | null = null
  private startedAt = 0
  private hostedTraces = new Map<string, { html: string; createdAt: number }>()
  private autoReloadAttempted = new Set<string>()
  private managedExtensionId?: string
  private allowedExtensionIds = new Set<string>()
  private maxBodyBytes = DEFAULT_MAX_HTTP_BODY_BYTES
  private scheduler: DaemonScheduler | null = null
  private agentRunner: AgentRunner | null = null
  private replies = new AgentReplies()
  private shortcutRuns = new Map<string, ShortcutRun>()
  private demos = new DemoSessions()
  private mcpHandler: MountedMcpHttpHandler | null = null
  private browserOnlyMcpHandler: MountedMcpHttpHandler | null = null
  private browserOnlyToken = ''
  private inspections = new Map<string, Awaited<ReturnType<typeof openInspection>>>()
  private browserOnlyManagers = new Map<SessionManager, { manager: SessionManager; unsubscribe: () => void }>()

  async start(options: DaemonOptions = {}): Promise<DaemonConfigFile> {
    this.browserOnlyToken = crypto.randomBytes(32).toString('hex')
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_HTTP_BODY_BYTES
    this.allowedExtensionIds.clear()
    this.autoReloadAttempted.clear()
    this.managedExtensionId = undefined
    try {
      const dir = getStableExtensionDir()
      this.managedExtensionId = computeChromeExtensionId(await fs.realpath(dir).catch(() => dir))
      this.allowedExtensionIds.add(this.managedExtensionId)
    } catch {}
    for (const id of options.allowedExtensionIds ?? []) {
      const normalized = id.trim().toLowerCase()
      if (normalized) this.allowedExtensionIds.add(normalized)
    }
    const envExtIds = (process.env.BROWSERPILOT_ALLOWED_EXTENSION_IDS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
    for (const id of envExtIds) {
      this.allowedExtensionIds.add(id)
    }

    const cfg =
      options.persistRuntime === false
        ? {
            host: options.host ?? DEFAULT_DAEMON_HOST,
            port: options.port ?? DEFAULT_DAEMON_PORT,
            token: options.token ?? crypto.randomBytes(24).toString('hex'),
          }
        : await loadOrCreateDaemonConfig(options)

    this.startedAt = Date.now()
    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res)
    })
    const wss = new WebSocketServer({ noServer: true })

    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', `http://${cfg.host}:${cfg.port}`)
      if (url.pathname !== '/extension') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
        socket.destroy()
        return
      }
      const queryToken = url.searchParams.get('token') || ''
      const headerToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
      const provided = queryToken || headerToken
      if (cfg.token && provided !== cfg.token) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleExtensionSocket(ws, url.searchParams.get('transport') === 'native' ? 'extension-native' : 'extension-ws')
      })
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(cfg.port, cfg.host, () => {
        server.off('error', reject)
        resolve()
      })
    })

    const addr = server.address()
    const actualPort = addr && typeof addr === 'object' ? addr.port : cfg.port
    this.config = { ...cfg, port: actualPort, pid: process.pid, startedAt: this.startedAt }
    this.httpServer = server
    this.wss = wss
    this.mcpHandler = createMountedMcpHttpHandler({
      callTool: (name, args, meta) => executeTool({ ...this.createToolContext('full', meta?.defaultTabGroup, meta?.captureId), call: meta }, name, args),
      maxBodyBytes: this.maxBodyBytes,
    })
    this.browserOnlyMcpHandler = createMountedMcpHttpHandler({
      advertisedTools: resolveMcpToolDefinitions({}, 'browser-only'),
      callTool: (name, args, meta) => executeTool({ ...this.createToolContext('browser-only', meta?.defaultTabGroup, meta?.captureId), call: meta }, name, args),
      maxBodyBytes: this.maxBodyBytes,
    })
    this.agentRunner = new AgentRunner((allowLocalTools = false) => {
      const c = this.getConfig()
      const base = `http://${c.host}:${c.port}`
      return {
        daemonHttpUrl: base,
        daemonToken: allowLocalTools ? c.token : this.browserOnlyToken,
        mcpHttpUrl: `${base}/mcp`,
      }
    }, async req => {
      const inspection = await openInspection(req, this.createToolContext('browser-only'), this.maxBodyBytes)
      const { token } = inspection
      this.inspections.set(token, inspection)
      return { token, close: async () => {
        this.inspections.delete(token)
        await inspection.close()
      } }
    })

    if (options.persistRuntime !== false) {
      await writeDaemonRuntimeInfo(this.config)
      this.scheduler = new DaemonScheduler(
        () => this.createToolContext(),
        (input) => this.agentRunner!.runPromptToCompletion({ agentId: input.agentId, prompt: input.prompt, includePageContext: false }),
      )
      this.scheduler.start()
    }
    return this.config
  }

  getConfig(): DaemonConfigFile {
    if (!this.config) throw new Error('Daemon not started')
    return this.config
  }

  private handleExtensionSocket(ws: WebSocket, defaultTransport: 'extension-ws' | 'extension-native'): void {
    const clientId = `ext_${crypto.randomBytes(4).toString('hex')}`
    let registered = false
    let alive = true

    const heartbeat = setInterval(() => {
      if (ws.readyState !== ws.OPEN) {
        clearInterval(heartbeat)
        return
      }
      if (!alive) {
        clearInterval(heartbeat)
        try {
          ws.terminate()
        } catch {}
        return
      }
      alive = false
      try {
        ws.ping()
      } catch {
        clearInterval(heartbeat)
        try {
          ws.terminate()
        } catch {}
      }
    }, 15_000)
    heartbeat.unref?.()

    ws.on('pong', () => {
      alive = true
      const b = this.backends.get(clientId)
      if (b) b.info.lastSeenAt = Date.now()
    })

    ws.on('error', () => {
      clearInterval(heartbeat)
      try {
        ws.terminate()
      } catch {}
    })

    ws.on('close', () => {
      clearInterval(heartbeat)
    })

    const channel: ExtensionChannel = {
      send(msg) {
        if (ws.readyState !== ws.OPEN) {
          throw new Error('Extension WebSocket is not open')
        }
        ws.send(JSON.stringify(msg))
      },
      onMessage(handler) {
        const fn = (raw: Buffer) => {
          try {
            const parsed = JSON.parse(raw.toString('utf8')) as BridgeMessage
            if (parsed.type === 'hello') return
            handler(parsed)
          } catch {}
        }
        ws.on('message', fn)
        return () => ws.off('message', fn)
      },
      onClose(handler) {
        ws.on('close', handler)
        return () => ws.off('close', handler)
      },
      close() {
        ws.close()
      },
    }

    const register = (hello?: Partial<ExtensionHelloMessage>) => {
      if (registered) return
      registered = true
      const transport = new ExtensionBridgeTransport(channel)
      const manager = new SessionManager(transport)
      const now = Date.now()
      const info: BrowserClientInfo = {
        clientId,
        transport: hello?.transport === 'native' ? 'extension-native' : defaultTransport,
        browser: hello?.browser || 'Chrome',
        extensionId: hello?.extensionId,
        extensionVersion: hello?.extensionVersion,
        profileEmail: hello?.profileEmail,
        profileLabel: hello?.profileLabel,
        connectedAt: now,
        lastSeenAt: now,
        attachedTabCount: 0,
      }
      this.backends.set(clientId, { info, transport, manager })
      if (info.extensionId) {
        this.allowedExtensionIds.add(info.extensionId.trim().toLowerCase())
      }

      // Confirm end-to-end daemon handshake immediately so extension knows bridge is live
      // and Side Panel can connect directly to local Daemon HTTP/SSE endpoints without manual token entry
      if (ws.readyState === ws.OPEN) {
        const cfg = this.config
        ws.send(
          JSON.stringify({
            type: 'event',
            event: 'bridge.ready',
            params: {
              version: BROWSERPILOT_VERSION,
              clientId,
              ...(cfg
                ? {
                    daemonHttpUrl: `http://${cfg.host}:${cfg.port}`,
                    daemonToken: cfg.token,
                  }
                : {}),
            },
          }),
        )
      }

      // Seamless idle hot-reload: if the connected unpacked extension in Chrome memory is on an older
      // version than this daemon AND ~/.browserpilot/extension/manifest.json on disk is already updated,
      // ask the extension to call chrome.runtime.reload() once while idle (zero manual chrome://extensions clicks).
      if (this.managedExtensionId && hello?.extensionId === this.managedExtensionId &&
          typeof hello.extensionVersion === 'string' && compareSemver(hello.extensionVersion, BROWSERPILOT_VERSION) < 0) {
        // Chrome profiles loading the same directory share an extension ID.
        // Allow one attempt per connected copy without looping on a stale reconnect.
        const copies = [...this.backends.values()].filter(b => b.info.extensionId === this.managedExtensionId).length
        const reloadKey = `${this.managedExtensionId}:${hello.extensionVersion}:${copies}`
        if (!this.autoReloadAttempted.has(reloadKey)) {
          this.autoReloadAttempted.add(reloadKey)
          void this.maybeAutoReloadStaleExtension(transport)
        }
      }

      ws.once('close', () => this.unregisterBackend(clientId))
    }

    ws.once('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString('utf8')) as BridgeMessage
        if (parsed.type === 'hello') {
          register(parsed)
          return
        }
      } catch {}
      register()
    })

    ws.on('message', (raw) => {
      alive = true
      const b = this.backends.get(clientId)
      if (!b) return
      b.info.lastSeenAt = Date.now()
      try {
        const parsed = JSON.parse(raw.toString('utf8')) as {
          type?: string
          event?: string
          params?: { profileLabel?: string }
        }
        if (parsed.type === 'event' && parsed.event === 'config.updated' && parsed.params) {
          b.info.profileLabel = parsed.params.profileLabel || undefined
        }
      } catch {}
    })
  }

  private async maybeAutoReloadStaleExtension(transport: ExtensionBridgeTransport): Promise<void> {
    try {
      const manifestRaw = await fs.readFile(path.join(getStableExtensionDir(), 'manifest.json'), 'utf8')
      const manifest = JSON.parse(manifestRaw) as { version?: string }
      if (manifest.version !== BROWSERPILOT_VERSION) return
      await new Promise((r) => setTimeout(r, 200))
      await transport.reloadExtension({ force: false })
    } catch {
      // Older extension builds (<0.2.1) without `extension.reload` simply ignore this cleanly
    }
  }

  async reloadConnectedExtensions(force = false, managedOnly = false): Promise<Array<{ clientId: string; reloaded: boolean; reason?: string }>> {
    const out: Array<{ clientId: string; reloaded: boolean; reason?: string }> = []
    // A reloaded extension can reconnect under a new client ID during this loop.
    for (const [id, backend] of [...this.backends]) {
      if (!backend.transport.reloadExtension) continue
      if (managedOnly && (!this.managedExtensionId || backend.info.extensionId !== this.managedExtensionId ||
          typeof backend.info.extensionVersion !== 'string' ||
          compareSemver(backend.info.extensionVersion, BROWSERPILOT_VERSION) > 0)) continue
      try {
        const res = await backend.transport.reloadExtension({ force })
        out.push({ clientId: id, reloaded: res.reloaded, reason: res.reason })
      } catch (err) {
        out.push({ clientId: id, reloaded: false, reason: err instanceof Error ? err.message : String(err) })
      }
    }
    return out
  }

  private unregisterBackend(clientId: string): void {
    const backend = this.backends.get(clientId)
    if (!backend) return
    this.demos.remove(clientId)
    for (const run of this.shortcutRuns.values()) {
      if (run.target.clientId === clientId) run.disconnect()
    }
    this.backends.delete(clientId)
    this.disposeBrowserOnlyManager(backend.manager)
    backend.manager.dispose()
    if (this.pinnedClientId === clientId) this.pinnedClientId = null
  }

  async connectDirectCDP(endpoint: string): Promise<BrowserClientInfo> {
    const transport = await DirectCDPTransport.connect(endpoint)
    const manager = new SessionManager(transport)
    const clientId = `cdp_${crypto.randomBytes(4).toString('hex')}`
    const now = Date.now()
    const info: BrowserClientInfo = {
      clientId,
      transport: 'direct-cdp',
      browser: `Chromium (${endpoint})`,
      connectedAt: now,
      lastSeenAt: now,
      attachedTabCount: 0,
    }
    this.backends.set(clientId, { info, transport, manager })
    transport.onDisconnect(() => this.unregisterBackend(clientId))
    return info
  }

  listClients(): BrowserClientInfo[] {
    return Array.from(this.backends.values()).map((b) => ({
      ...b.info,
      attachedTabCount: b.manager.getAttachedTabCount(),
    }))
  }

  private get primaryClientId(): string | null {
    if (this.pinnedClientId && this.backends.has(this.pinnedClientId)) return this.pinnedClientId
    return this.backends.size === 1 ? this.backends.keys().next().value ?? null : null
  }

  private resolveBackend(selector?: string): ConnectedBackend {
    if (selector === undefined) {
      const targetId = this.primaryClientId
      if (!targetId && this.backends.size > 1) {
        throw new HttpRequestError(409, 'Multiple browsers are connected. Run browserpilot clients and specify --client <id> or browserpilot daemon use <id>.')
      }
      if (!targetId) {
        throw new Error(
          'No browser connected to BrowserPilot daemon. Load the BrowserPilot Chrome extension or connect via --cdp <url>.',
        )
      }
      const backend = this.backends.get(targetId)
      if (!backend) throw new Error(`Browser client "${targetId}" is not connected`)
      return backend
    }

    const exact = this.backends.get(selector)
    if (exact) return exact

    const needle = selector.trim().toLowerCase()
    if (!needle) throw new Error('Missing browser selector')
    if (/^(ext|cdp)_[a-f0-9]{8}$/.test(needle)) {
      throw new Error(`Browser client "${selector}" is not connected. Select the target again with browserpilot clients.`)
    }
    const all = Array.from(this.backends.values())
    const selectors: Array<(b: ConnectedBackend) => boolean> = [
      (b) => b.info.profileLabel?.toLowerCase() === needle,
      (b) => b.info.extensionId?.toLowerCase() === needle,
      (b) => b.info.browser.toLowerCase() === needle,
      (b) => b.info.browser.toLowerCase().includes(needle) || (needle === 'cdp' && b.info.transport === 'direct-cdp'),
    ]
    for (const match of selectors) {
      const candidates = all.filter(match)
      if (candidates.length > 1) {
        throw new Error(`Ambiguous browser "${selector}". Use --client <id> from browserpilot clients: ${candidates.map((b) => b.info.clientId).join(', ')}`)
      }
      if (candidates.length) return candidates[0]
    }

    const available = all
      .map((b) => `${b.info.clientId} (${b.info.browser}${b.info.profileLabel ? `/${b.info.profileLabel}` : ''})`)
      .join(', ')
    throw new Error(`Browser client "${selector}" not found. Connected: ${available || 'none'}`)
  }

  private checkedBackend({ clientId, tabId, sessionId }: BrowserTarget) {
    if (clientId !== undefined && (typeof clientId !== 'string' || !clientId.trim())) {
      throw new HttpRequestError(400, 'Invalid browser selector')
    }
    if (tabId !== undefined && (!Number.isSafeInteger(tabId) || tabId < 0)) {
      throw new HttpRequestError(400, 'Invalid tabId')
    }
    if (sessionId !== undefined && typeof sessionId !== 'string') throw new HttpRequestError(400, 'Invalid sessionId')
    return this.resolveBackend(clientId)
  }

  private async resolveExecutionTarget({ clientId, tabId, sessionId }: BrowserTarget): Promise<ResolvedBrowserTarget> {
    const backend = this.checkedBackend({ clientId, tabId, sessionId })
    const tab = await backend.manager.resolveActiveTab({ tabId, sessionId, requireUnambiguous: true })
    return { clientId: backend.info.clientId, tabId: tab.tabId, sessionId }
  }

  selectPrimaryClient(selector: string): BrowserClientInfo {
    const backend = this.resolveBackend(selector)
    this.pinnedClientId = backend.info.clientId
    return {
      ...backend.info,
      attachedTabCount: backend.manager.getAttachedTabCount(),
    }
  }

  getManager(clientId?: string): SessionManager {
    return this.resolveBackend(clientId).manager
  }

  /**
   * Invoked when an agent turn completes (e.g. via host `Stop` hook -> `POST /api/turn-ended`).
   * Releases control and returns temporarily grouped tabs. Closing tabs the agent
   * created during this turn is optional. An offline browser requires no cleanup.
   */
  async endTurn(options: {
    clientId?: string
    sessionId?: string
    detachTabs?: boolean
    closeOpenedTabs?: boolean
  } = {}): Promise<{ detachedTabIds: number[]; closedTabIds: number[] }> {
    const targetManagers: SessionManager[] = []
    if (options.clientId) {
      const backend = this.resolveBackend(options.clientId)
      targetManagers.push(backend.manager)
      const scoped = this.browserOnlyManagers.get(backend.manager)
      if (scoped) targetManagers.push(scoped.manager)
    } else {
      for (const backend of this.backends.values()) {
        targetManagers.push(backend.manager)
        const scoped = this.browserOnlyManagers.get(backend.manager)
        if (scoped) targetManagers.push(scoped.manager)
      }
    }

    const detached = new Set<number>()
    const closed = new Set<number>()
    for (const mgr of targetManagers) {
      const res = await mgr.endTurn({
        sessionId: options.sessionId,
        detachTabs: options.detachTabs,
        closeOpenedTabs: options.closeOpenedTabs,
      })
      for (const id of res.detachedTabIds) detached.add(id)
      for (const id of res.closedTabIds) closed.add(id)
    }
    return {
      detachedTabIds: Array.from(detached),
      closedTabIds: Array.from(closed),
    }
  }

  private disposeBrowserOnlyManager(source: SessionManager): void {
    const scoped = this.browserOnlyManagers.get(source)
    if (!scoped) return
    scoped.unsubscribe()
    scoped.manager.dispose()
    this.browserOnlyManagers.delete(source)
  }

  private getBrowserOnlyManager(clientId?: string): SessionManager {
    const source = this.getManager(clientId)
    const existing = this.browserOnlyManagers.get(source)
    if (existing) return existing.manager
    const transport = source.getTransport()
    // Snapshot diffs and console/network buffers must never reuse full-access
    // observations. Discard only the affected tab's cache on local navigation;
    // unrelated tabs and their agent sessions must remain usable.
    const manager = new SessionManager(transport)
    const unsubscribe = transport.onEvent((event) => {
      if (isNonWebNavigation(event)) manager.discardTabState(event.tabId)
    })
    this.browserOnlyManagers.set(source, { manager, unsubscribe })
    return manager
  }

  registerTraceHtml(html: string): string {
    const cfg = this.getConfig()
    const shareId = crypto.randomBytes(16).toString('hex')
    this.hostedTraces.set(shareId, { html, createdAt: Date.now() })
    while (this.hostedTraces.size > 10) {
      const oldestKey = this.hostedTraces.keys().next().value
      if (!oldestKey) break
      this.hostedTraces.delete(oldestKey)
    }
    return `http://${cfg.host}:${cfg.port}/trace/${shareId}`
  }

  createToolContext(
    accessPolicy: ToolRuntimeContext['accessPolicy'] = 'full',
    defaultTabGroup?: string,
    captureId?: string,
  ): ToolRuntimeContext {
    return {
      shortcutCapture: this.agentRunner?.getShortcutCapture(captureId),
      accessPolicy,
      defaultClientId: this.primaryClientId ?? undefined,
      resolveClientId: (selector) => this.resolveBackend(selector).info.clientId,
      ...(defaultTabGroup ? { defaultTabGroup } : {}),
      getManager: (clientId?: string) => accessPolicy === 'browser-only' ? this.getBrowserOnlyManager(clientId) : this.getManager(clientId),
      listClients: () => this.listClients(),
      registerTraceHtml: (html: string) => this.registerTraceHtml(html),
    }
  }

  private applyCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
    const origin = req.headers.origin
    if (isAllowedCorsOrigin(origin, this.allowedExtensionIds)) {
      res.setHeader('Access-Control-Allow-Origin', origin!)
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Session-Id')
      res.setHeader('Vary', 'Origin')
    }
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const cfg = this.config!
    const url = new URL(req.url || '/', `http://${cfg.host}:${cfg.port}`)
    const method = req.method || 'GET'
    this.applyCorsHeaders(req, res)

    if (method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    // Capability-URL route for interactive Trace Viewer tabs opened directly in Chrome
    if (method === 'GET' && url.pathname.startsWith('/trace/')) {
      const shareId = url.pathname.slice('/trace/'.length).trim()
      const entry = /^[0-9a-f]{32}$/.test(shareId) ? this.hostedTraces.get(shareId) : undefined
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Trace report expired or not found.')
        return
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(entry.html)
      return
    }

    const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim()
    const queryToken = url.searchParams.get('token')?.trim() || ''
    const inspection = this.inspections.get(auth) ?? this.inspections.get(queryToken)
    if (inspection) {
      if (url.pathname === '/mcp') return inspection.mcp.handleRequest(req, res)
      if (method === 'GET' && url.pathname === '/api/health') {
        return this.sendJson(res, 200, { ok: true, version: BROWSERPILOT_VERSION })
      }
      if (method !== 'POST' || (url.pathname !== '/api/tool' && url.pathname !== '/api/tool/v2')) {
        return this.sendJson(res, 403, { error: 'Only page inspection is available during diagnosis.' })
      }
    }
    const fullAccess = !cfg.token || auth === cfg.token || queryToken === cfg.token
    const browserOnly = !fullAccess && Boolean(this.browserOnlyToken) &&
      (auth === this.browserOnlyToken || queryToken === this.browserOnlyToken)
    if (!inspection && !fullAccess && !browserOnly) {
      this.sendJson(res, 401, { error: 'Unauthorized' })
      return
    }
    const toolRequest = method === 'POST' && ['/api/tool', '/api/tool/batch', '/api/tool/v2', '/api/tool/v2/batch'].includes(url.pathname)
    if (browserOnly && !(
      url.pathname === '/mcp' ||
      toolRequest ||
      (method === 'GET' && url.pathname === '/api/health')
    )) {
      this.sendJson(res, 403, { error: 'This endpoint requires Allow Local Tools; browser-only credentials are limited to browser tools.' })
      return
    }

    // Built-in Streamable HTTP MCP endpoint (/mcp) for zero-cold-start local CLI agents
    if (url.pathname === '/mcp' && this.mcpHandler) {
      await (browserOnly ? this.browserOnlyMcpHandler! : this.mcpHandler).handleRequest(req, res)
      return
    }

    try {
      if (inspection) {
        const body = await this.readJsonBody(req)
        const args = body.args && typeof body.args === 'object' ? body.args as Record<string, unknown> : {}
        return this.sendJson(res, 200, await inspection.callTool(String(body.name), args))
      }
      if (method === 'GET' && url.pathname === '/api/health') {
        this.sendJson(res, 200, {
          ok: true,
          version: BROWSERPILOT_VERSION,
          pid: process.pid,
          uptimeMs: Date.now() - this.startedAt,
          primaryClientId: this.primaryClientId,
          pinnedClientId: this.pinnedClientId,
          clients: this.listClients(),
          mcpUrl: `http://${cfg.host}:${cfg.port}/mcp`,
        })
        return
      }

      if (method === 'POST' && url.pathname === '/api/clients/select') {
        const body = await this.readJsonBody(req)
        const client = this.selectPrimaryClient(String(body.client ?? body.clientId ?? ''))
        this.sendJson(res, 200, { ok: true, client })
        return
      }

      if (method === 'POST' && url.pathname === '/api/targets/resolve') {
        const target = await this.resolveExecutionTarget(await this.readJsonBody(req))
        this.sendJson(res, 200, target)
        return
      }

      if (method === 'POST' && url.pathname === '/api/connect-cdp') {
        const body = await this.readJsonBody(req)
        const info = await this.connectDirectCDP(String(body.endpoint ?? 'http://127.0.0.1:9222'))
        this.sendJson(res, 200, { ok: true, client: info })
        return
      }

      if (method === 'POST' && url.pathname === '/api/sessions') {
        const body = await this.readJsonBody(req)
        const mgr = this.getManager(body.clientId as string | undefined)
        const sess = mgr.createSession({
          id: body.id as string | undefined,
          tabGroup: body.tabGroup as string | undefined,
          tabGroupColor: body.tabGroupColor as TabGroupColor | undefined,
        })
        this.sendJson(res, 200, { ok: true, session: sess })
        return
      }

      if (method === 'GET' && url.pathname === '/api/sessions') {
        const mgr = this.getManager(url.searchParams.get('clientId') || undefined)
        this.sendJson(res, 200, { ok: true, sessions: mgr.listSessions() })
        return
      }

      if (method === 'POST' && url.pathname === '/api/sessions/reset') {
        const body = await this.readJsonBody(req)
        const mgr = this.getManager(body.clientId as string | undefined)
        const sess = mgr.resetSession(String(body.id))
        this.sendJson(res, 200, { ok: true, session: sess })
        return
      }

      if (method === 'POST' && url.pathname === '/api/sessions/update') {
        const body = await this.readJsonBody(req)
        const mgr = this.getManager(body.clientId as string | undefined)
        const sess = mgr.updateSession(String(body.id), {
          tabGroup: body.tabGroup as string | undefined,
          tabGroupColor: body.tabGroupColor as TabGroupColor | undefined,
        })
        this.sendJson(res, 200, { ok: true, session: sess })
        return
      }

      if (method === 'POST' && url.pathname === '/api/sessions/close') {
        const body = await this.readJsonBody(req)
        const mgr = this.getManager(body.clientId as string | undefined)
        const deleted = mgr.deleteSession(String(body.id))
        this.sendJson(res, 200, { ok: true, deleted })
        return
      }

      if (toolRequest) {
        const body = await this.readJsonBody(req)
        const ctx = this.createToolContext(browserOnly ? 'browser-only' : 'full', undefined,
          typeof body.captureId === 'string' ? body.captureId : undefined)
        if (url.pathname === '/api/tool/batch' || url.pathname === '/api/tool/v2/batch') {
          if (body.name !== 'browser_batch') throw new HttpRequestError(400, 'Expected a browser_batch request.')
          if (typeof (body.args as { operationId?: unknown })?.operationId !== 'string') {
            this.sendJson(res, 200, {
              isError: true, content: [{ type: 'text', text: 'A tracked batch requires its operationId.' }],
              structuredContent: { status: 'rejected', reason: 'operation_required', next: 'fix_request' },
            })
            return
          }
          if (typeof body.batchAttempt === 'string' && /^[a-f0-9-]{36}$/.test(body.batchAttempt)) ctx.batchAttempt = body.batchAttempt
        }
        const request = new AbortController()
        res.once('close', () => { if (!res.writableEnded) request.abort() })
        if (res.destroyed) request.abort()
        ctx.call = {
          signal: request.signal,
          source: body.source === 'cli' || body.source === 'mcp' ? body.source : undefined,
          groupTask: typeof body.groupTask === 'string' && /^(?:thread:[a-f0-9]{32}|mcp:[a-f0-9-]{36})$/i.test(body.groupTask)
            ? body.groupTask : undefined,
          deadline: typeof body.deadline === 'number' && Number.isSafeInteger(body.deadline) ? body.deadline : undefined,
          onApproval: body.progress === true ? notice => {
            if (res.destroyed || res.writableEnded) return
            if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' })
            res.write(JSON.stringify(notice) + '\n')
          } : undefined,
        }
        const result = await executeTool(
          ctx,
          String(body.name),
          (body.args as Record<string, unknown>) ?? {},
        )
        if (res.destroyed) return
        if (res.headersSent) res.end(JSON.stringify(result))
        else this.sendJson(res, 200, result)
        return
      }

      if (method === 'POST' && url.pathname === '/api/reload-managed-extension') {
        const results = await this.reloadConnectedExtensions(false, true)
        this.sendJson(res, 200, { ok: true, results })
        return
      }

      if (method === 'POST' && url.pathname === '/api/reload-extensions') {
        const body = await this.readJsonBody(req)
        const results = await this.reloadConnectedExtensions(Boolean(body.force))
        this.sendJson(res, 200, { ok: true, results })
        return
      }

      if (method === 'GET' && url.pathname === '/api/schedules') {
        this.sendJson(res, 200, { ok: true, schedules: await listSchedules() })
        return
      }

      if (method === 'POST' && url.pathname === '/api/schedules') {
        const body = await this.readJsonBody(req)
        const task = await addSchedule({
          name: String(body.name ?? ''),
          every: (body.every as string | number) ?? '1h',
          flowPath: typeof body.flowPath === 'string' ? body.flowPath : undefined,
          shortcut: typeof body.shortcut === 'string' ? body.shortcut : undefined,
          code: typeof body.code === 'string' ? body.code : undefined,
          agentPrompt: typeof body.agentPrompt === 'string' ? body.agentPrompt : undefined,
          agentId: typeof body.agentId === 'string' ? body.agentId : undefined,
          headless: body.headless !== false,
        })
        this.sendJson(res, 200, { ok: true, task })
        return
      }

      if (method === 'DELETE' && url.pathname === '/api/schedules') {
        const key = url.searchParams.get('id') || url.searchParams.get('name') || ''
        const removed = await removeSchedule(key)
        this.sendJson(res, 200, { ok: true, removed })
        return
      }

      if (method === 'POST' && url.pathname === '/api/schedules/run') {
        const body = await this.readJsonBody(req)
        const sched =
          this.scheduler ??
          new DaemonScheduler(
            () => this.createToolContext(),
            this.agentRunner
              ? (input) =>
                  this.agentRunner!.runPromptToCompletion({
                    agentId: input.agentId,
                    prompt: input.prompt,
                    includePageContext: false,
                  })
              : undefined,
          )
        const report = await sched.runNow(String(body.id ?? body.name ?? ''))
        this.sendJson(res, 200, { ok: report.ok, report })
        return
      }

      if (this.agentRunner) {
        const handled = await handleExtendedDaemonRoutes(req, res, method, url, {
          agentRunner: this.agentRunner,
          replies: this.replies,
          shortcutRuns: this.shortcutRuns,
          demos: this.demos,
          previewChatTarget: async target => {
            const backend = this.checkedBackend(target)
            const tab = await backend.manager.previewTab(target.tabId)
            return { clientId: backend.info.clientId, tabId: tab.tabId, url: tab.url }
          },
          createToolContext: () => this.createToolContext(),
          endTurn: (options) => this.endTurn(options),
          readJsonBody: (r) => this.readJsonBody(r),
          sendJson: (r, s, p) => this.sendJson(r, s, p),
          applyCorsHeaders: (r, rs) => this.applyCorsHeaders(r, rs),
        })
        if (handled) return
      }

      if (method === 'POST' && url.pathname === '/api/shutdown') {
        this.sendJson(res, 200, { ok: true })
        setTimeout(() => void this.stop(), 50)
        return
      }

      this.sendJson(res, 404, { error: `Unknown endpoint ${method} ${url.pathname}` })
    } catch (err) {
      if (res.headersSent || res.destroyed) { res.destroy(); return }
      const status = err instanceof HttpRequestError ? err.statusCode : 500
      this.sendJson(res, status, { error: err instanceof Error ? err.message : String(err) })
    }
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return await readJsonBodyWithLimit<Record<string, unknown>>(req, {
      maxBytes: this.maxBodyBytes,
      emptyValue: {},
    })
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload)
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(body)
  }

  async stop(): Promise<void> {
    this.demos.close()
    this.replies.clear()
    for (const run of this.shortcutRuns.values()) run.abandon()
    this.scheduler?.stop()
    this.scheduler = null
    if (this.agentRunner) {
      await this.agentRunner.dispose().catch(() => {})
      this.agentRunner = null
    }
    if (this.mcpHandler) {
      await this.mcpHandler.close().catch(() => {})
      this.mcpHandler = null
    }
    if (this.browserOnlyMcpHandler) {
      await this.browserOnlyMcpHandler.close().catch(() => {})
      this.browserOnlyMcpHandler = null
    }
    this.browserOnlyToken = ''
    await Promise.allSettled([...this.inspections.values()].map(session => session.close()))
    this.inspections.clear()
    for (const source of this.browserOnlyManagers.keys()) this.disposeBrowserOnlyManager(source)
    for (const b of this.backends.values()) {
      b.manager.dispose()
      await b.transport.close().catch(() => {})
    }
    this.backends.clear()
    this.pinnedClientId = null
    this.wss?.close()
    if (this.httpServer) {
      const srv = this.httpServer
      this.httpServer = null
      srv.closeAllConnections?.()
      await new Promise<void>((r) => srv.close(() => r()))
    }
  }
}
