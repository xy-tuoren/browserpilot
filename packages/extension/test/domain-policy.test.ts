import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { executeBridgeMethod } from '../src/bg/rpc.js'
import { bgState, DEFAULT_CONFIG, registerStateHooks, saveConfig } from '../src/bg/state.js'
import { detachDisallowedTabs, ensureAttached } from '../src/bg/tabs.js'

describe('extension domain policy on attached tabs', () => {
  const tab = { id: 7, url: 'https://allowed.example/page', pendingUrl: '', groupId: -1 }
  const sendCommand = vi.fn(async () => ({ result: { value: 'page content' } }))
  const detach = vi.fn(async () => {})

  beforeEach(() => {
    vi.useFakeTimers()
    tab.url = 'https://allowed.example/page'
    tab.pendingUrl = ''
    sendCommand.mockClear()
    detach.mockClear()
    vi.stubGlobal('chrome', {
      runtime: { id: 'test-extension', getContexts: async () => [] },
      storage: { local: { set: async () => {} }, session: { set: async () => {} } },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      tabs: { get: async () => ({ ...tab }), sendMessage: async () => {} },
      debugger: { attach: async () => {}, detach, sendCommand },
      scripting: { executeScript: async () => {} },
    })
    bgState.config = {
      ...DEFAULT_CONFIG,
      groupTabs: false,
      domainRules: { blockedDomains: ['blocked.example'], allowedDomains: [] },
    }
    bgState.attachedTabs.clear()
    bgState.attachedTabs.set(tab.id, {
      tabId: tab.id, attachedAt: Date.now(), lastCommandAt: 0, childSessions: new Set(),
    })
    registerStateHooks({ emitEvent: () => {}, onTransportConfigChanged: () => {}, onDomainRulesChanged: detachDisallowedTabs })
  })

  afterEach(async () => {
    bgState.attachedTabs.clear()
    registerStateHooks({ emitEvent: () => {}, onTransportConfigChanged: () => {} })
    await vi.runAllTimersAsync()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('revokes an existing debugger attachment when the current site is blocked', async () => {
    await saveConfig({ domainRules: { blockedDomains: ['allowed.example'], allowedDomains: [] } })
    expect(detach).toHaveBeenCalledWith({ tabId: tab.id })
    expect(bgState.attachedTabs.has(tab.id)).toBe(false)
    await expect(executeBridgeMethod('cdp.send', {
      tabId: tab.id, method: 'Runtime.evaluate', params: { expression: 'document.body.innerText' },
    })).rejects.toThrow('Domain blocked')
    expect(sendCommand).not.toHaveBeenCalled()
  })

  it('checks an attached tab again after navigation and during pending navigation', async () => {
    tab.url = 'https://blocked.example/private'
    await expect(ensureAttached(tab.id)).rejects.toThrow('Domain blocked')
    await expect(executeBridgeMethod('cdp.send', { tabId: tab.id, method: 'Runtime.evaluate' })).rejects.toThrow('Domain blocked')
    tab.url = 'https://allowed.example/page'
    tab.pendingUrl = 'https://blocked.example/private'
    await expect(executeBridgeMethod('cdp.send', { tabId: tab.id, method: 'Input.dispatchMouseEvent' })).rejects.toThrow('Domain blocked')
    expect(sendCommand).not.toHaveBeenCalled()
  })

  it('blocks a forbidden navigation before sending CDP and still allows normal commands', async () => {
    await expect(executeBridgeMethod('cdp.send', {
      tabId: tab.id, method: 'Page.navigate', params: { url: 'https://blocked.example/private' },
    })).rejects.toThrow('Domain blocked')
    expect(sendCommand).not.toHaveBeenCalled()
    await expect(executeBridgeMethod('cdp.send', { tabId: tab.id, method: 'Runtime.evaluate' })).resolves.toBeDefined()
    expect(sendCommand).toHaveBeenCalledOnce()
  })

  it('applies a newly configured allowlist to existing attachments', async () => {
    await saveConfig({ domainRules: { blockedDomains: [], allowedDomains: ['other.example'] } })
    expect(detach).toHaveBeenCalledOnce()
    await expect(ensureAttached(tab.id)).rejects.toThrow('Domain blocked')
  })
})
