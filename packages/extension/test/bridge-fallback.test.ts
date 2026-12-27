import { afterEach, beforeEach, expect, it, vi } from 'vitest'

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
})
afterEach(async () => {
  const { disconnectTransport } = await import('../src/bg/bridge.js')
  disconnectTransport()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function start(authToken = 'paired', daemonUrl = 'ws://127.0.0.1:1234/extension') {
  const urls: string[] = []
  let disconnected: () => void
  let message: (msg: unknown) => void
  const port = {
    onDisconnect: { addListener: (fn: typeof disconnected) => { disconnected = fn } },
    onMessage: { addListener: (fn: typeof message) => { message = fn } },
    postMessage: vi.fn(), disconnect: vi.fn(),
  }
  const connectNative = vi.fn(() => port)
  vi.stubGlobal('navigator', { userAgent: 'Chrome' })
  vi.stubGlobal('chrome', {
    runtime: { id: 'test', connectNative, getContexts: async () => [] },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    storage: { session: { set: async () => {} }, local: { set: async () => {} } },
  })
  vi.stubGlobal('WebSocket', class extends EventTarget {
    constructor(url: string) { super(); urls.push(url) }
    close() {}
  })
  const { bgState } = await import('../src/bg/state.js')
  const { connectBridge } = await import('../src/bg/bridge.js')
  bgState.config = { ...bgState.config, authToken, daemonUrl }
  await connectBridge()
  expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'hello', transport: 'native' }))
  return {
    connectNative, port, urls, bgState,
    drop: () => {
      Object.assign(chrome.runtime, { lastError: { message: '找不到指定的本地消息传递主机。' } })
      disconnected()
      delete chrome.runtime.lastError
    },
    ready: () => message({ type: 'event', event: 'bridge.ready' }),
  }
}

it.each(['localized error', 'silent host'])('uses the paired socket on a first native handshake failure (%s)', async reason => {
  const c = await start()
  if (reason === 'localized error') c.drop()
  else {
    await vi.advanceTimersByTimeAsync(12_000)
    expect(c.port.disconnect).toHaveBeenCalledOnce()
  }
  expect(c.urls).toEqual(['ws://127.0.0.1:1234/extension?token=paired'])
  c.ready() // Late native traffic cannot acknowledge the new socket.
  await vi.advanceTimersByTimeAsync(3_100)
  expect(c.bgState.transportMode).toBe('websocket')
  expect(c.bgState.bridgeReady).toBe(false)
  expect(c.connectNative).toHaveBeenCalledOnce()
})

it.each([
  ['', 'ws://127.0.0.1:1234/extension'],
  ['paired', 'not a URL'],
])('retries native messaging without a usable socket (%s, %s)', async (token, url) => {
  const c = await start(token, url)
  c.drop()
  await vi.advanceTimersByTimeAsync(10_100)
  expect(c.connectNative).toHaveBeenCalledTimes(2)
  expect(c.urls).toEqual([])
})

it('accepts a token paired in the socket URL', async () => {
  const url = 'wss://localhost:1234/extension?token=paired'
  const c = await start('', url)
  c.drop()
  expect(c.urls).toEqual([url])
})

it('keeps a previously confirmed native connection on the native retry path', async () => {
  const c = await start()
  c.ready()
  c.drop()
  await vi.advanceTimersByTimeAsync(1_500)
  expect(c.connectNative).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(14_100)
  expect(c.connectNative).toHaveBeenCalledTimes(3)
  expect(c.urls).toEqual([])
})

it('keeps retrying the same native connection after a synchronous connection error', async () => {
  const c = await start()
  c.ready()
  c.drop()
  c.connectNative.mockImplementationOnce(() => { throw new Error('Native connection failed') })
  await vi.advanceTimersByTimeAsync(3_000)
  expect(c.urls).toEqual([])
  expect(c.connectNative).toHaveBeenCalledTimes(3)
})
