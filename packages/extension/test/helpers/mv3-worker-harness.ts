import { findTestChrome, spawnTestChrome, stopTestChrome } from '../../../../scripts/test-chrome.js'
import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { ExtensionBridgeTransport, SessionManager, type ExtensionChannel } from '@browserpilot/core'
import type { BridgeMessage } from '@browserpilot/protocol'
import { WebSocket, WebSocketServer } from 'ws'
import { BrowserCDP, poll, type TargetInfo } from './browser-cdp.js'

const chromeBinary = findTestChrome(true)
export const chromeAvailable = Boolean(chromeBinary)

export { BrowserCDP, poll }

interface WorkerVersion { versionId: string; scriptURL: string; runningStatus: string }
interface BridgeConnection { socket: WebSocket; extensionId: string }

/** Owns only a fresh Chrome profile and a private, authenticated extension WebSocket. */
export class WorkerRestartHarness {
  private root = ''
  private chrome?: ChildProcess
  private wss?: WebSocketServer
  private cdp?: BrowserCDP
  private connections: BridgeConnection[] = []
  private cores: Array<{ manager: SessionManager; transport: ExtensionBridgeTransport }> = []
  readonly requests: Array<{ method: string; params?: Record<string, unknown> }> = []
  readonly lifecycle: Record<string, unknown> = {}
  cleanedUp = false

  /** Observe and click like a user, even while the extension is paused or detached. */
  get browser(): BrowserCDP {
    if (!this.cdp) throw new Error('Test Chrome has not started')
    return this.cdp
  }

  async start(): Promise<void> {
    this.root = await fs.mkdtemp(path.join(os.tmpdir(), 'browserpilot-worker-restart-'))
    const token = randomBytes(24).toString('hex')
    this.wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    this.wss.on('connection', (socket, request) => {
      if (new URL(request.url || '/', 'http://localhost').searchParams.get('token') !== token) {
        socket.close(4001, 'Unauthorized')
        return
      }
      socket.once('message', (raw) => {
        const hello = JSON.parse(String(raw)) as { type?: string; extensionId?: string }
        if (hello.type === 'hello' && hello.extensionId) this.connections.push({ socket, extensionId: hello.extensionId })
        else socket.close(4002, 'Expected extension hello')
      })
    })
    await once(this.wss, 'listening')
    const address = this.wss.address() as net.AddressInfo
    const extensionDir = path.join(this.root, 'extension')
    execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../../build.mjs')], {
      env: {
        ...process.env,
        BROWSERPILOT_HOME: this.root,
        BROWSERPILOT_OUT_DIR: extensionDir,
        BROWSERPILOT_DAEMON_URL: `ws://127.0.0.1:${address.port}/extension`,
        BROWSERPILOT_AUTH_TOKEN: token,
      },
      stdio: 'pipe',
    })
    const portServer = net.createServer()
    portServer.listen(0, '127.0.0.1')
    await once(portServer, 'listening')
    const cdpPort = (portServer.address() as net.AddressInfo).port
    await new Promise<void>((resolve) => portServer.close(() => resolve()))
    this.chrome = spawnTestChrome(chromeBinary, [
      '--disable-gpu', '--site-per-process',
      '--window-size=1280,900',
      ...(process.env.CI ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] : []),
      `--remote-debugging-port=${cdpPort}`, `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`, `--user-data-dir=${path.join(this.root, 'profile')}`, 'about:blank',
    ], { stdio: 'ignore', env: { ...process.env, BROWSERPILOT_HOME: this.root } })
    // Retain launch failures and surface them through the normal startup assertion.
    this.chrome.on('error', (error) => { this.lifecycle.launchError = String(error) })
    this.cdp = await BrowserCDP.connect(cdpPort)
    await poll(async () => this.connections[0], 'first authenticated extension connection')
    this.lifecycle.chromePid = this.chrome.pid
  }

  freshCore(): { manager: SessionManager; transport: ExtensionBridgeTransport } {
    const connection = this.connections.at(-1)
    if (!connection || connection.socket.readyState !== WebSocket.OPEN) throw new Error('No live extension connection')
    const socket = connection.socket
    const channel: ExtensionChannel = {
      send: (message) => {
        if (message.type === 'request') this.requests.push({ method: message.method, params: message.params })
        socket.send(JSON.stringify(message))
      },
      onMessage: (handler) => {
        const listener = (raw: Buffer) => handler(JSON.parse(String(raw)) as BridgeMessage)
        socket.on('message', listener)
        return () => socket.off('message', listener)
      },
      onClose: (handler) => { socket.on('close', handler); return () => socket.off('close', handler) },
      close: () => socket.close(),
    }
    const transport = new ExtensionBridgeTransport(channel)
    const core = { transport, manager: new SessionManager(transport) }
    this.cores.push(core)
    return core
  }

  private async workerIdentity(target: TargetInfo): Promise<{ targetId: string; timeOrigin: number }> {
    const cdp = this.cdp!
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: target.targetId, flatten: true })
    try {
      const result = await cdp.send<{ result: { value: number } }>('Runtime.evaluate', {
        expression: 'performance.timeOrigin', returnByValue: true,
      }, sessionId)
      return { targetId: target.targetId, timeOrigin: result.result.value }
    } finally { await cdp.send('Target.detachFromTarget', { sessionId }) }
  }

  async restartWorker(): Promise<void> {
    const cdp = this.cdp!
    const previous = this.connections.at(-1)!
    const oldConnectionCount = this.connections.length
    const matches = (target: TargetInfo) => target.type === 'service_worker' && target.url.startsWith(`chrome-extension://${previous.extensionId}/`)
    const worker = await poll(async () => (await cdp.targets()).find(matches), 'extension worker target')
    this.lifecycle.before = await this.workerIdentity(worker)
    const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
    await cdp.send('ServiceWorker.enable', {}, sessionId)
    const version = await poll(async () => cdp.events
      .filter((event) => event.method === 'ServiceWorker.workerVersionUpdated')
      .flatMap((event) => event.params.versions as WorkerVersion[]).reverse()
      .find((item) => item.scriptURL.startsWith(`chrome-extension://${previous.extensionId}/`) && item.runningStatus === 'running'),
    'extension service worker version')
    await cdp.send('ServiceWorker.stopWorker', { versionId: version.versionId }, sessionId)
    await poll(async () => (await cdp.targets()).some((target) => target.targetId === worker.targetId) ? undefined : true, 'old worker target disappearance')
    await poll(async () => previous.socket.readyState === WebSocket.CLOSED ? true : undefined, 'old worker WebSocket closure')
    this.lifecycle.stopConfirmed = true
    // stopWorker is a real MV3 worker termination, not a socket disconnect or runtime.reload.
    if (!(await cdp.targets()).some(matches)) {
      await cdp.send('ServiceWorker.startWorker', { scopeURL: `chrome-extension://${previous.extensionId}/` }, sessionId)
    }
    const restarted = await poll(async () => (await cdp.targets()).find(matches), 'replacement worker target')
    this.lifecycle.after = await this.workerIdentity(restarted)
    await poll(async () => this.connections.length > oldConnectionCount ? this.connections.at(-1) : undefined, 'restarted extension WebSocket')
    this.lifecycle.connectionCount = this.connections.length
    await cdp.send('Target.closeTarget', { targetId })
  }

  async close(): Promise<void> {
    for (const core of this.cores) { core.manager.dispose(); await core.transport.close() }
    this.cdp?.close()
    for (const socket of this.wss?.clients ?? []) socket.terminate()
    if (this.wss) await new Promise<void>((resolve) => this.wss!.close(() => resolve()))
    await stopTestChrome(this.chrome)
    if (this.root) {
      await fs.rm(this.root, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 }).catch(() => {})
    }
    this.cleanedUp = true
  }
}
