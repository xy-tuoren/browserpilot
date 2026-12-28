import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forwardDebuggerEvent } from '../src/bg/bridge.js'
import { executeBridgeMethod } from '../src/bg/rpc.js'
import { bgState, DEFAULT_CONFIG, registerStateHooks, saveConfig, STORAGE_ATTACHED_KEY } from '../src/bg/state.js'
import { detachTab, ensureAttached, restoreAttachedTabsOnBoot } from '../src/bg/tabs.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

describe('attached tab recovery after worker restart', () => {
  const tabs = new Map<number, { id: number; url: string; pendingUrl: string; groupId: number }>()
  const foreignOwners = new Set<number>()
  let targets: Array<{ id: string; tabId: number; attached: boolean; type: string }>
  const attach = vi.fn(async () => {})
  const detach = vi.fn(async () => {})
  const child = (tabId: number) => ({
    sessionId: `recovered-${tabId}`,
    targetInfo: { targetId: `frame-${tabId}`, type: 'iframe', url: 'https://allowed.example/frame' },
    waitingForDebugger: false,
  })
  const defaultSend = async (target: chrome.debugger.DebuggerSession, method: string, params?: Record<string, unknown>) => {
    if (method === 'Target.getTargetInfo' && foreignOwners.has(target.tabId!)) throw new Error('Not attached to this target')
    if (method === 'Target.setAutoAttach' && params?.autoAttach) {
      // Chrome can emit the child event before the command promise resolves.
      forwardDebuggerEvent(target, 'Target.attachedToTarget', child(target.tabId!))
    }
    return {}
  }
  const sendCommand = vi.fn(defaultSend)
  const autoAttachCalls = () => sendCommand.mock.calls
    .filter(([, method]) => method === 'Target.setAutoAttach')
    .map(([target, , params]) => ({ tabId: target.tabId, autoAttach: params?.autoAttach }))

  beforeEach(() => {
    vi.useFakeTimers()
    tabs.clear()
    for (const id of [7, 8, 9, 10]) tabs.set(id, { id, url: 'https://allowed.example/page', pendingUrl: '', groupId: -1 })
    targets = [{ id: 'root-7', tabId: 7, attached: true, type: 'page' }]
    foreignOwners.clear()
    attach.mockClear()
    detach.mockClear()
    sendCommand.mockReset().mockImplementation(defaultSend)
    vi.stubGlobal('chrome', {
      runtime: { id: 'test-extension', getContexts: async () => [], getURL: (path: string) => `chrome-extension://test-extension/${path}` },
      storage: {
        local: { set: async () => {} },
        session: {
          get: async () => ({ [STORAGE_ATTACHED_KEY]: [{ tabId: 7, attachedAt: 123, openSession: 'review', lastPinnedVar: 'draftBeforeWorkerRestart' }] }),
          set: async () => {},
        },
      },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      tabs: { get: vi.fn(async (id: number) => ({ ...tabs.get(id)! })), sendMessage: async () => {} },
      debugger: { attach, detach, sendCommand, getTargets: async () => targets },
      scripting: { executeScript: async () => {} },
    })
    bgState.config = {
      ...DEFAULT_CONFIG,
      groupTabs: false,
      domainRules: { blockedDomains: ['blocked.example'], allowedDomains: [] },
    }
    bgState.transportMode = 'disconnected'
    bgState.workerReady = Promise.resolve()
    bgState.attachedTabs.clear()
    bgState.inFlightAttaches.clear()
    bgState.managedTabs.clear()
    registerStateHooks({ emitEvent: () => {}, onTransportConfigChanged: () => {} })
  })

  afterEach(() => {
    bgState.attachedTabs.clear()
    bgState.takenOverTabs.clear()
    bgState.inFlightAttaches.clear()
    bgState.workerReady = Promise.resolve()
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('keeps a recovered tab retryable if Chrome cannot complete a takeover', async () => {
    await restoreAttachedTabsOnBoot()
    const original = bgState.attachedTabs.get(7)!
    detach.mockRejectedValueOnce(new Error('Transient debugger failure'))
    await expect(detachTab(7, { userTakeover: true })).rejects.toThrow('Transient debugger failure')
    expect(bgState.attachedTabs.get(7)).toBe(original)
    expect(bgState.takenOverTabs.has(7)).toBe(false)
    expect(original.detaching).toBeUndefined()

    const release = deferred()
    detach.mockImplementationOnce(() => release.promise)
    const taking = detachTab(7, { userTakeover: true })
    await expect(ensureAttached(7)).rejects.toThrow('detached while attaching')
    expect(bgState.attachedTabs.has(7)).toBe(true)
    release.resolve()
    await taking
    expect(bgState.attachedTabs.has(7)).toBe(false)
    await expect(executeBridgeMethod('cdp.send', { tabId: 7, method: 'Runtime.evaluate' })).rejects.toThrow(/user took over/i)
    expect(attach).not.toHaveBeenCalled()
    expect(detach).toHaveBeenCalledTimes(2)
  })

  it('keeps the previous pause state when the config write fails', async () => {
    const original = bgState.config
    chrome.storage.local.set = vi.fn(async () => { throw new Error('Storage unavailable') })
    await expect(saveConfig({ paused: true })).rejects.toThrow('Storage unavailable')
    expect(bgState.config).toBe(original)
    expect(bgState.config.paused).toBe(false)
  })

  it('restores only owned debugger roots and lazily recovers each tab without attaching the root again', async () => {
    targets.push(
      { id: 'root-8', tabId: 8, attached: true, type: 'page' },
      { id: 'foreign-9', tabId: 9, attached: true, type: 'page' },
      { id: 'unattached-10', tabId: 10, attached: false, type: 'page' },
    )
    foreignOwners.add(9)
    await restoreAttachedTabsOnBoot()
    expect([...bgState.attachedTabs.keys()]).toEqual([7, 8])
    expect(bgState.attachedTabs.get(7)).toMatchObject({ attachedAt: 123, openSession: 'review', lastPinnedVar: 'draftBeforeWorkerRestart' })
    expect(autoAttachCalls()).toEqual([])
    const first = await executeBridgeMethod('tabs.attach', { tabId: 7 })
    expect(first).toMatchObject({ childTargets: [child(7)] })
    expect(autoAttachCalls()).toEqual([{ tabId: 7, autoAttach: false }, { tabId: 7, autoAttach: true }])
    expect(bgState.attachedTabs.get(8)!.childSessions.size).toBe(0)
    await ensureAttached(7)
    expect(autoAttachCalls()).toHaveLength(2)
    await ensureAttached(8)
    expect(autoAttachCalls().slice(2)).toEqual([{ tabId: 8, autoAttach: false }, { tabId: 8, autoAttach: true }])
    expect(attach).not.toHaveBeenCalled()
    expect(detach).not.toHaveBeenCalled()
  })

  it('shares an in-flight recovery across concurrent ensureAttached and CDP calls', async () => {
    await restoreAttachedTabsOnBoot()
    sendCommand.mockClear()
    const entered = deferred()
    const release = deferred()
    sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'Target.setAutoAttach' && params?.autoAttach === false) {
        entered.resolve()
        await release.promise
      }
      return defaultSend(target, method, params)
    })
    const first = ensureAttached(7)
    await entered.promise
    const second = ensureAttached(7)
    const command = executeBridgeMethod('cdp.send', { tabId: 7, method: 'Runtime.evaluate', params: { expression: '1' } })
    await Promise.resolve()
    expect(sendCommand.mock.calls.some(([, method]) => method === 'Runtime.evaluate')).toBe(false)
    release.resolve()
    const [a, b] = await Promise.all([first, second, command])
    expect(a).toBe(b)
    expect(autoAttachCalls()).toEqual([{ tabId: 7, autoAttach: false }, { tabId: 7, autoAttach: true }])
    expect(sendCommand.mock.calls.map(([, method]) => method)).toEqual(['Target.setAutoAttach', 'Target.setAutoAttach', 'Runtime.evaluate'])
  })

  it('does not restore a root that loses its debugger during the metadata read', async () => {
    vi.mocked(chrome.tabs.get).mockImplementationOnce(async () => {
      foreignOwners.add(7)
      return tabs.get(7) as chrome.tabs.Tab
    })
    await restoreAttachedTabsOnBoot()
    expect(bgState.attachedTabs.has(7)).toBe(false)
    expect(autoAttachCalls()).toEqual([])
    expect(detach).not.toHaveBeenCalled()
  })

  it.each([false, true])('retries recovery after autoAttach=%s fails', async (failedValue) => {
    await restoreAttachedTabsOnBoot()
    let failOnce = true
    sendCommand.mockImplementation(async (target, method, params) => {
      if (failOnce && method === 'Target.setAutoAttach' && params?.autoAttach === failedValue) {
        failOnce = false
        throw new Error('Transient debugger failure')
      }
      return defaultSend(target, method, params)
    })
    await expect(ensureAttached(7)).rejects.toThrow('Transient debugger failure')
    expect(bgState.inFlightAttaches.has(7)).toBe(false)
    sendCommand.mockClear()
    const result = await executeBridgeMethod('tabs.attach', { tabId: 7 })
    expect(result).toMatchObject({ childTargets: [child(7)] })
    expect(autoAttachCalls()).toEqual([{ tabId: 7, autoAttach: false }, { tabId: 7, autoAttach: true }])
  })

  it.each(['paused', 'blocked URL', 'blocked pending URL'])('does not renew sessions or send commands for %s', async (condition) => {
    await restoreAttachedTabsOnBoot()
    sendCommand.mockClear()
    if (condition === 'paused') bgState.config.paused = true
    else if (condition === 'blocked URL') tabs.get(7)!.url = 'https://blocked.example/private'
    else tabs.get(7)!.pendingUrl = 'https://blocked.example/private'
    await expect(ensureAttached(7)).rejects.toThrow(condition === 'paused' ? 'paused' : 'Domain blocked')
    await expect(executeBridgeMethod('cdp.send', { tabId: 7, method: 'Runtime.evaluate' })).rejects.toThrow()
    expect(sendCommand).not.toHaveBeenCalled()
    expect(attach).not.toHaveBeenCalled()
    expect(detach).not.toHaveBeenCalled()
  })

  it('drops disallowed owned tabs during boot without recovering their children', async () => {
    tabs.get(7)!.url = 'https://blocked.example/private'
    await restoreAttachedTabsOnBoot()
    expect(bgState.attachedTabs.has(7)).toBe(false)
    expect(detach).toHaveBeenCalledWith({ tabId: 7 })
    expect(autoAttachCalls()).toEqual([])
    expect(attach).not.toHaveBeenCalled()
  })

  it('rechecks domain policy after disabling old child sessions', async () => {
    await restoreAttachedTabsOnBoot()
    sendCommand.mockClear()
    sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'Target.setAutoAttach' && params?.autoAttach === false) tabs.get(7)!.pendingUrl = 'https://blocked.example/private'
      return defaultSend(target, method, params)
    })
    await expect(ensureAttached(7)).rejects.toThrow('Domain blocked')
    expect(autoAttachCalls()).toEqual([{ tabId: 7, autoAttach: false }])
    expect(bgState.inFlightAttaches.has(7)).toBe(false)
  })

  it('does not finish recovery against a replacement attachment record', async () => {
    await restoreAttachedTabsOnBoot()
    const original = bgState.attachedTabs.get(7)!
    const replacement = { ...original, childSessions: new Map() }
    sendCommand.mockClear()
    sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'Target.setAutoAttach' && params?.autoAttach === false) bgState.attachedTabs.set(7, replacement)
      return defaultSend(target, method, params)
    })
    await expect(ensureAttached(7)).rejects.toThrow('detached while attaching')
    expect(bgState.attachedTabs.get(7)).toBe(replacement)
    expect(autoAttachCalls()).toEqual([{ tabId: 7, autoAttach: false }])
    sendCommand.mockImplementation(defaultSend).mockClear()
    await expect(ensureAttached(7)).resolves.toBe(replacement)
    expect(autoAttachCalls()).toEqual([{ tabId: 7, autoAttach: false }, { tabId: 7, autoAttach: true }])
  })

  it('waits for boot restoration before attempting an attach', async () => {
    const ready = deferred()
    bgState.workerReady = ready.promise
    const pending = ensureAttached(7)
    await Promise.resolve()
    expect(sendCommand).not.toHaveBeenCalled()
    expect(attach).not.toHaveBeenCalled()
    await restoreAttachedTabsOnBoot()
    ready.resolve()
    await expect(pending).resolves.toBe(bgState.attachedTabs.get(7))
    expect(attach).not.toHaveBeenCalled()
    expect(autoAttachCalls()).toEqual([{ tabId: 7, autoAttach: false }, { tabId: 7, autoAttach: true }])
  })
})
