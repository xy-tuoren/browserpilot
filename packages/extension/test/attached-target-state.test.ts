import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectWebSocket, disconnectTransport, forwardDebuggerEvent } from '../src/bg/bridge.js'
import { executeBridgeMethod } from '../src/bg/rpc.js'
import { bgState, DEFAULT_CONFIG, getExtensionState, registerStateHooks } from '../src/bg/state.js'

class FakeWebSocket {
  static OPEN = 1
  static instances: FakeWebSocket[] = []
  readyState = 0
  sent: Array<Record<string, unknown>> = []
  listeners = new Map<string, Array<(event: { data?: string }) => void>>()
  constructor(_url: string) { FakeWebSocket.instances.push(this) }
  addEventListener(name: string, listener: (event: { data?: string }) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener])
  }
  send(value: string) { this.sent.push(JSON.parse(value)) }
  open() {
    this.readyState = 1
    for (const listener of this.listeners.get('open') ?? []) listener({})
  }
  event(event: string, params?: Record<string, unknown>) {
    const data = JSON.stringify({ type: 'event', event, params })
    for (const listener of this.listeners.get('message') ?? []) listener({ data })
  }
  close() { this.readyState = 3 }
}

const attachParams = (sessionId: string) => ({
  sessionId,
  targetInfo: { targetId: `${sessionId}-frame`, type: 'iframe', url: `https://frames.test/${sessionId}` },
  waitingForDebugger: false,
})

describe('extension child-target state and CDP WebSocket forwarding', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    FakeWebSocket.instances = []
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.stubGlobal('navigator', { userAgent: 'Chrome' })
    vi.stubGlobal('chrome', {
      runtime: { id: 'test-extension', getContexts: async () => [] },
      storage: { local: { set: async () => {} }, session: { set: async () => {} } },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      tabs: { query: async () => [], get: vi.fn(async () => ({ id: 7, url: 'https://main.test/', title: 'Main', groupId: -1 })) },
    })
    bgState.config = { ...DEFAULT_CONFIG, groupTabs: false, daemonUrl: 'ws://127.0.0.1:1234/extension', authToken: 'test-only', domainRules: { blockedDomains: [], allowedDomains: [] } }
    bgState.transportMode = 'disconnected'
    bgState.attachedTabs.clear()
    bgState.attachedTabs.set(7, { tabId: 7, attachedAt: 0, lastCommandAt: 0, childSessions: new Map() })
    registerStateHooks({ emitEvent: () => {}, onTransportConfigChanged: () => {} })
  })

  afterEach(() => {
    disconnectTransport()
    bgState.attachedTabs.clear()
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('shows a connection only after the daemon handshake and discards stale credentials on a restart', async () => {
    const ready = { daemonHttpUrl: 'http://127.0.0.1:1234', daemonToken: 'test-only', clientId: 'first' }
    await connectWebSocket()
    const first = FakeWebSocket.instances[0]
    first.open()
    expect(await getExtensionState()).toMatchObject({ connected: false, connecting: true })
    first.event('bridge.ready', ready)
    expect(await getExtensionState()).toMatchObject({ connected: true, connecting: false })
    expect(bgState.runtimeDaemon?.clientId).toBe('first')
    first.event('bridge.reconnecting')
    expect(await getExtensionState()).toMatchObject({ connected: false, connecting: true })
    expect(bgState.runtimeDaemon).toBeNull()
    expect(bgState.attachedTabs.has(7)).toBe(true)
    first.event('bridge.ready', { ...ready, clientId: 'resumed' })
    expect(bgState.runtimeDaemon?.clientId).toBe('resumed')
    disconnectTransport()
    await connectWebSocket()
    const second = FakeWebSocket.instances[1]
    second.open()
    first.event('bridge.ready', ready)
    expect(await getExtensionState()).toMatchObject({ connected: false, connecting: true })
    expect(bgState.runtimeDaemon).toBeNull()
    second.event('bridge.ready', { ...ready, clientId: 'second' })
    first.event('bridge.reconnecting')
    expect(bgState.runtimeDaemon?.clientId).toBe('second')
    expect(await getExtensionState()).toMatchObject({ connected: true, connecting: false })
  })

  it('abandons a stalled handshake and lets the next attempt connect', async () => {
    await connectWebSocket()
    const socket = FakeWebSocket.instances[0]
    socket.open()
    await vi.advanceTimersByTimeAsync(12_100)
    expect(socket.readyState).toBe(3)
    expect(await getExtensionState()).toMatchObject({ connected: false, connecting: false })
  })

  it('forwards actual Target event envelopes over WebSocket while retaining the parent session route', async () => {
    await connectWebSocket()
    const socket = FakeWebSocket.instances[0]
    socket.open()
    forwardDebuggerEvent({ tabId: 7 }, 'Target.attachedToTarget', attachParams('outer'))
    forwardDebuggerEvent({ tabId: 7, sessionId: 'outer' }, 'Target.attachedToTarget', attachParams('nested'))
    const events = socket.sent.filter((message) => message.event === 'cdp.event')
    expect(events).toEqual([
      { type: 'event', event: 'cdp.event', params: { tabId: 7, method: 'Target.attachedToTarget', params: attachParams('outer') } },
      { type: 'event', event: 'cdp.event', params: { tabId: 7, method: 'Target.attachedToTarget', params: attachParams('nested'), sessionId: 'outer' } },
    ])
    const snapshot = await executeBridgeMethod('tabs.attach', { tabId: 7 })
    expect(snapshot).toMatchObject({ tabId: 7, childTargets: [attachParams('outer'), { ...attachParams('nested'), parentSessionId: 'outer' }] })
    expect(socket.sent.filter((message) => message.event === 'cdp.event')).toHaveLength(2)
  })

  it('tracks targets while disconnected and returns only live sessions when the daemon reattaches', async () => {
    forwardDebuggerEvent({ tabId: 7 }, 'Target.attachedToTarget', attachParams('outer'))
    forwardDebuggerEvent({ tabId: 7, sessionId: 'outer' }, 'Target.attachedToTarget', attachParams('nested'))
    forwardDebuggerEvent({ tabId: 7 }, 'Target.detachedFromTarget', { sessionId: 'outer' })
    forwardDebuggerEvent({ tabId: 7 }, 'Target.attachedToTarget', attachParams('fresh'))
    const snapshot = await executeBridgeMethod('tabs.attach', { tabId: 7 })
    expect(snapshot).toMatchObject({ childTargets: [attachParams('fresh')] })
    expect(FakeWebSocket.instances).toHaveLength(0)
  })

  it('keeps the replacement session when a late detach names the same iframe target', async () => {
    const targetInfo = attachParams('frame').targetInfo
    for (const sessionId of ['old', 'current']) {
      forwardDebuggerEvent({ tabId: 7 }, 'Target.attachedToTarget', { sessionId, targetInfo })
      forwardDebuggerEvent({ tabId: 7, sessionId }, 'Target.attachedToTarget', attachParams(`${sessionId}-child`))
    }
    forwardDebuggerEvent({ tabId: 7 }, 'Target.detachedFromTarget', { sessionId: 'old', targetId: targetInfo.targetId })
    expect(await executeBridgeMethod('tabs.attach', { tabId: 7 })).toMatchObject({
      childTargets: [{ sessionId: 'current' }, { sessionId: 'current-child', parentSessionId: 'current' }],
    })
    forwardDebuggerEvent({ tabId: 7 }, 'Target.targetDestroyed', { targetId: targetInfo.targetId })
    expect(await executeBridgeMethod('tabs.attach', { tabId: 7 })).toMatchObject({ childTargets: [] })
  })

  it('refuses a stale snapshot if debugger attachment disappears during tabs.attach', async () => {
    forwardDebuggerEvent({ tabId: 7 }, 'Target.attachedToTarget', attachParams('outer'))
    vi.mocked(chrome.tabs.get).mockImplementation(async () => {
      bgState.attachedTabs.delete(7)
      return { id: 7, url: 'https://main.test/' } as chrome.tabs.Tab
    })
    await expect(executeBridgeMethod('tabs.attach', { tabId: 7 })).rejects.toThrow('detached while attaching')
  })

  it('creates tabs in background without tab grouping when active=false and noGroup=true even if groupTabs is enabled', async () => {
    bgState.config = { ...bgState.config, groupTabs: true, autoAttach: true }
    const createTab = vi.fn(async () => ({ id: 99, url: 'https://silent.test/', title: 'Silent', active: false, groupId: -1 }))
    const groupTabs = vi.fn(async () => 501)
    vi.stubGlobal('chrome', {
      runtime: { id: 'test-extension', getContexts: async () => [], getURL: () => 'chrome-extension://test-extension/' },
      storage: { local: { set: async () => {} }, session: { set: async () => {} } },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      debugger: { attach: vi.fn(async () => {}), sendCommand: vi.fn(async () => ({})) },
      scripting: { executeScript: vi.fn(async () => []) },
      tabs: {
        create: createTab,
        group: groupTabs,
        get: vi.fn(async () => ({ id: 99, url: 'https://silent.test/', title: 'Silent', active: false, groupId: -1 })),
        sendMessage: vi.fn(async () => undefined),
      },
      tabGroups: { update: vi.fn(async () => {}), query: vi.fn(async () => []) },
    })

    const res = await executeBridgeMethod('tabs.create', {
      url: 'https://silent.test/',
      active: false,
      noGroup: true,
    })
    expect(createTab).toHaveBeenCalledWith({ url: 'https://silent.test/', active: false })
    expect(groupTabs).not.toHaveBeenCalled()
    expect(res).toMatchObject({ tabId: 99, active: false })
    expect(bgState.managedTabs.has(99)).toBe(false)
  })
})
