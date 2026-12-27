import {
  BridgeChunkReassembler,
  BROWSERPILOT_VERSION,
  NATIVE_HOST_NAME,
  updateAttachedTargets,
  type BridgeEvent,
  type BridgeMessage,
  type BridgeRequest,
  type BridgeResponse,
  type ExtensionHelloMessage,
} from '@browserpilot/protocol'
import { bgState, broadcastUiUpdate, logActivity, pushControlBanner, updateBadge } from './state.js'
import { interruptTasks } from './task-history.js'

let nativePort: chrome.runtime.Port | null = null
let ws: WebSocket | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let nativeRetryAfter = 0
let nativeEverConnected = false
let wsConsecutiveFailures = 0
let chunkReassembler = new BridgeChunkReassembler()
let handshakeTimer: ReturnType<typeof setTimeout> | undefined
let bridgeEpoch = 0

function clearHandshake() {
  if (handshakeTimer !== undefined) clearTimeout(handshakeTimer)
  handshakeTimer = undefined
}

function invalidateConnection() {
  clearHandshake()
  bridgeEpoch++
  chunkReassembler = new BridgeChunkReassembler()
  bgState.runtimeDaemon = null
  bgState.bridgeReady = false
}

function beginHandshake() {
  invalidateConnection()
  handshakeTimer = setTimeout(() => {
    if (bgState.bridgeReady) return
    logActivity('bridge.timeout', 'error', 'Daemon handshake timed out')
    const wasNative = bgState.transportMode === 'native'
    disconnectTransport()
    broadcastUiUpdate()
    if (wasNative) retryNativeHandshake(2_000)
    else scheduleConnect(2_000)
  }, 12_000)
  updateBadge()
  broadcastUiUpdate()
}

function acknowledgeBridge() {
  clearHandshake()
  bgState.bridgeReady = true
  if (bgState.transportMode === 'native') nativeEverConnected = true
  updateBadge()
  broadcastUiUpdate()
}

type RpcExecutor = (method: string, params: Record<string, unknown>) => Promise<unknown>
let rpcExecutor: RpcExecutor | null = null

export function setBridgeRpcExecutor(executor: RpcExecutor): void {
  rpcExecutor = executor
}

export function resetBridgeBackoff(): void {
  nativeRetryAfter = 0
  wsConsecutiveFailures = 0
}

export function sendToBridge(msg: BridgeMessage): void {
  if (bgState.transportMode === 'native' && nativePort) {
    try {
      nativePort.postMessage(msg)
    } catch {
      handleTransportDisconnected('native')
    }
  } else if (bgState.transportMode === 'websocket' && ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(msg))
    } catch {
      handleTransportDisconnected('websocket')
    }
  }
}

export function sendEvent(event: string, params?: Record<string, unknown>): void {
  if (bgState.transportMode === 'disconnected') return
  const msg: BridgeEvent = { type: 'event', event, params }
  sendToBridge(msg)
}

/** Preserve flattened target state even when no daemon is connected, then forward the original event. */
export function forwardDebuggerEvent(
  source: chrome.debugger.DebuggerSession,
  method: string,
  params: Record<string, unknown> = {},
): void {
  if (source.tabId === undefined) return
  const record = bgState.attachedTabs.get(source.tabId)
  if (record) updateAttachedTargets(record.childSessions, method, params, source.sessionId)
  sendEvent('cdp.event', {
    tabId: source.tabId,
    method,
    params,
    ...(source.sessionId ? { sessionId: source.sessionId } : {}),
  })
}

export function detectBrowserBrand(): string {
  const ua = navigator.userAgent
  if (ua.includes('Edg/')) return 'Edge'
  if (ua.includes('OPR/') || ua.includes('Opera')) return 'Opera'
  if (ua.includes('Vivaldi')) return 'Vivaldi'
  if (ua.includes('Brave') || Boolean((navigator as { brave?: unknown }).brave)) return 'Brave'
  return 'Chrome'
}

function sendHello(transport: 'native' | 'websocket'): void {
  const hello: ExtensionHelloMessage = {
    type: 'hello',
    token: bgState.config.authToken,
    extensionId: chrome.runtime.id,
    extensionVersion: BROWSERPILOT_VERSION,
    browser: detectBrowserBrand(),
    transport,
    ...(bgState.config.profileLabel?.trim() ? { profileLabel: bgState.config.profileLabel.trim() } : {}),
  }
  sendToBridge(hello)
}

function startHeartbeat(): void {
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  heartbeatTimer = setInterval(() => {
    if (bgState.transportMode !== 'disconnected') {
      sendToBridge({ type: 'ping', ts: Date.now() })
    }
  }, 18_000)
}

function interruptRequests(): void {
  void interruptTasks()
  for (const [tabId, record] of bgState.attachedTabs) {
    if (!record.handoffActive) continue
    record.handoffActive = false
    pushControlBanner(tabId, { active: true, clearDecision: true })
  }
}

export function disconnectTransport(): void {
  invalidateConnection()
  if (reconnectTimer) clearTimeout(reconnectTimer)
  reconnectTimer = null
  interruptRequests()
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
  const port = nativePort, socket = ws
  nativePort = null
  ws = null
  bgState.transportMode = 'disconnected'
  try { port?.disconnect() } catch {}
  try { socket?.close() } catch {}
  updateBadge()
}

export function scheduleConnect(delayMs: number): void {
  if (reconnectTimer) clearTimeout(reconnectTimer)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    void connectBridge()
  }, delayMs)
}

function hasWebSocketToken(): boolean {
  try {
    const url = new URL(bgState.config.daemonUrl)
    return /^(?:wss?|https?):$/.test(url.protocol) &&
      Boolean(bgState.config.authToken.trim() || url.searchParams.get('token')?.trim())
  } catch {
    return false
  }
}

// Chrome may localize the native error or leave the port open without a reply.
// Only use an explicitly paired socket before the first native handshake.
function retryNativeHandshake(delay: number): void {
  if (!nativeEverConnected && hasWebSocketToken()) {
    nativeRetryAfter = Date.now() + 60_000
    void connectWebSocket()
    return
  }
  nativeRetryAfter = 0
  scheduleConnect(nativeEverConnected ? 1_500 : delay)
}

function handleTransportDisconnected(source: 'native' | 'websocket', wsOpened = true): void {
  if (source === 'native') {
    nativePort = null
    nativeRetryAfter = nativeEverConnected || !hasWebSocketToken() ? 0 : Date.now() + 30_000
  } else {
    ws = null
    if (!wsOpened) {
      wsConsecutiveFailures++
      nativeRetryAfter = 0
    } else {
      wsConsecutiveFailures = 0
    }
  }
  if (bgState.transportMode === source) {
    invalidateConnection()
    interruptRequests()
    bgState.transportMode = 'disconnected'
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    updateBadge()
    broadcastUiUpdate()
  }
  const nextDelay =
    source === 'native'
      ? nativeEverConnected
        ? 1_500
        : hasWebSocketToken()
          ? 2_000
          : 5_000
      : wsOpened
        ? 2_000
        : Math.min(30_000, 5_000 * wsConsecutiveFailures)
  scheduleConnect(nextDelay)
}

async function handleBridgeMessage(msg: BridgeMessage): Promise<void> {
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'chunk') {
    let assembled: BridgeMessage | null = null
    try {
      assembled = chunkReassembler.push(msg)
    } catch {
      return
    }
    if (assembled) {
      await handleBridgeMessage(assembled)
    }
    return
  }

  if (msg.type === 'ping') {
    sendToBridge({ type: 'pong', ts: msg.ts })
    return
  }
  if (msg.type === 'pong') return
  if (msg.type === 'event') {
    if (msg.event === 'bridge.reconnecting') {
      if (bgState.bridgeReady) {
        interruptRequests()
        beginHandshake()
      }
      return
    }
    if (msg.event === 'bridge.ready') {
      if (typeof msg.params?.daemonHttpUrl === 'string' && typeof msg.params?.daemonToken === 'string') {
        bgState.runtimeDaemon = {
          httpUrl: msg.params.daemonHttpUrl,
          token: msg.params.daemonToken,
          version: typeof msg.params.version === 'string' ? msg.params.version : undefined,
          clientId: typeof msg.params.clientId === 'string' ? msg.params.clientId : undefined,
        }
      }
      const ver = typeof msg.params?.version === 'string' ? ` (daemon v${msg.params.version})` : ''
      sendEvent('config.updated', {
        approvalMode: bgState.config.approvalMode,
        profileLabel: bgState.config.profileLabel || undefined,
        paused: bgState.config.paused,
        config: bgState.config,
      })
      logActivity('bridge.ready', 'ok', `Connected via ${bgState.transportMode === 'native' ? 'Native Messaging' : 'WebSocket'}${ver}`)
      acknowledgeBridge()
    }
    return
  }
  if (msg.type !== 'request') return

  // Older standalone WebSocket peers can start with an RPC instead of bridge.ready.
  if (!bgState.bridgeReady && bgState.transportMode === 'websocket' && typeof msg.method === 'string') acknowledgeBridge()
  const epoch = bridgeEpoch
  const req = msg as BridgeRequest
  const start = Date.now()
  let response: BridgeResponse

  try {
    if (!rpcExecutor) throw new Error('Bridge RPC executor not initialized')
    const result = await rpcExecutor(req.method, req.params ?? {})
    response = { type: 'response', id: req.id, ok: true, result }
    // Rendering a cursor or reporting an action is not an additional user action.
    if (!['cdp.send', 'tabs.list', 'tabs.attach', 'extension.getState', 'extension.logActivity',
      'extension.ghostCursor', 'extension.highlight', 'extension.setControlBanner'].includes(req.method)) {
      logActivity(req.method, 'ok', undefined, req.params?.tabId as number | undefined, Date.now() - start)
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    response = {
      type: 'response',
      id: req.id,
      ok: false,
      error: { code: 'EXTENSION_ERROR', message },
    }
    logActivity(req.method, 'error', message, req.params?.tabId as number | undefined, Date.now() - start)
  }

  if (epoch === bridgeEpoch) sendToBridge(response)
}

export async function connectBridge(): Promise<void> {
  // A keepalive alarm or popup reconnect can wake the worker before its initial scan finishes.
  await bgState.workerReady
  if (bgState.transportMode !== 'disconnected' || (ws && ws.readyState === WebSocket.CONNECTING)) return

  if (Date.now() >= nativeRetryAfter && typeof chrome.runtime.connectNative === 'function') {
    try {
      const port = chrome.runtime.connectNative(NATIVE_HOST_NAME)
      nativePort = port
      bgState.transportMode = 'native'
      beginHandshake()

      let receivedValidTraffic = false
      port.onMessage.addListener((msg: unknown) => {
        if (nativePort !== port) return
        receivedValidTraffic = true
        wsConsecutiveFailures = 0
        void handleBridgeMessage(msg as BridgeMessage)
      })
      port.onDisconnect.addListener(() => {
        const err = chrome.runtime.lastError?.message
        if (nativePort !== port) return
        if (!receivedValidTraffic) {
          invalidateConnection()
          nativePort = null
          if (bgState.transportMode === 'native') bgState.transportMode = 'disconnected'
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer)
            heartbeatTimer = null
          }
          updateBadge()
          broadcastUiUpdate()
          const nativeHostMissing = Boolean(err && /not found|forbidden|invalid/i.test(err))
          retryNativeHandshake(nativeHostMissing ? 10_000 : 3_000)
          return
        }
        handleTransportDisconnected('native')
      })

      sendHello('native')
      if (nativePort === port) startHeartbeat()
      return
    } catch {
      if (nativePort) disconnectTransport()
      retryNativeHandshake(10_000)
      return
    }
  }

  await connectWebSocket()
}

export async function connectWebSocket(): Promise<void> {
  if (bgState.transportMode !== 'disconnected') return
  if (!bgState.config.daemonUrl) return

  let url: URL
  try {
    url = new URL(bgState.config.daemonUrl)
  } catch {
    return
  }

  const effectiveToken = bgState.config.authToken.trim() || url.searchParams.get('token')?.trim() || ''
  if (!effectiveToken) {
    updateBadge()
    broadcastUiUpdate()
    scheduleConnect(nativeEverConnected ? 1_500 : 10_000)
    return
  }

  try {
    url.searchParams.set('token', effectiveToken)
    const socket = new WebSocket(url.toString())
    ws = socket
    bgState.transportMode = 'websocket'
    beginHandshake()
    let wsOpened = false

    socket.addEventListener('open', () => {
      if (ws !== socket) return
      wsOpened = true
      wsConsecutiveFailures = 0
      sendHello('websocket')
      if (ws === socket) startHeartbeat()
      logActivity('bridge.connect', 'info', 'WebSocket')
    })

    socket.addEventListener('message', (ev) => {
      if (ws !== socket) return
      try {
        const parsed = JSON.parse(String(ev.data)) as BridgeMessage
        void handleBridgeMessage(parsed)
      } catch {
        // ignore malformed message
      }
    })

    socket.addEventListener('close', () => {
      if (ws === socket) {
        handleTransportDisconnected('websocket', wsOpened)
      }
    })

    socket.addEventListener('error', () => {
      // close event triggers reconnect
    })
  } catch {
    scheduleConnect(5_000)
  }
}
