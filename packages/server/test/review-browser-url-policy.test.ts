import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionManager, type BrowserPilotTab, type CDPEventPacket, type CDPTransport } from '@browserpilot/core'
import type { TabInfo } from '@browserpilot/protocol'
import { BrowserPilotDaemon } from '../src/daemon.js'
import { executeTool, type ToolRuntimeContext } from '../src/tools.js'
import { isBrowserOnlyUrl } from '../src/tools/access-policy.js'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function fixture(initialUrl = 'https://example.com/') {
  let url = initialUrl
  let history = {
    currentIndex: 1,
    entries: [
      { id: 10, url: 'https://previous.example/' },
      { id: 11, url: initialUrl },
      { id: 12, url: 'https://next.example/' },
    ],
  }
  let frames: Array<{ frameId: string; url: string; parentId?: string }> | undefined
  const listeners = new Set<(event: CDPEventPacket) => void>()
  const transport = {
    mode: 'extension',
    onEvent: (listener: (event: CDPEventPacket) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    listTabs: vi.fn(async (): Promise<TabInfo[]> => [{ tabId: 1, url, title: 'Page', active: true, attached: false }]),
    activateTab: vi.fn(async () => {}),
    detachTab: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  } as unknown as CDPTransport
  const manager = new SessionManager(transport)
  const tab = {
    tabId: 1,
    page: {
      getUrlAndTitle: vi.fn(async () => ({ url, title: 'Page' })),
      listFrames: vi.fn(async () => frames ?? [{ frameId: 'main', url }]),
      evaluate: vi.fn(async () => ({ headings: ['Web heading'], snippet: 'Web content' })),
      navigate: vi.fn(async () => ({ url, title: 'Page' })),
    },
    snapshots: { capture: vi.fn(async () => ({ text: 'Web snapshot', url, totalRefs: 0, isDiff: false, truncated: false })) },
    session: {
      transport,
      showActivity: vi.fn(),
      on: () => () => {},
      send: vi.fn(async (method: string, params?: { entryId?: number }) => {
        if (method === 'Page.getNavigationHistory') return history
        if (method === 'Page.navigateToHistoryEntry') {
          const target = history.entries.find((entry) => entry.id === params?.entryId)
          if (target) url = target.url
          return {}
        }
        return { result: { value: { readyState: 'complete', href: url } } }
      }),
    },
  } as unknown as BrowserPilotTab
  vi.spyOn(manager, 'resolveActiveTab').mockResolvedValue(tab)
  vi.spyOn(manager, 'getOrAttachTab').mockResolvedValue(tab)
  vi.spyOn(manager, 'openTab').mockResolvedValue(tab)
  const context: ToolRuntimeContext = { accessPolicy: 'browser-only', getManager: () => manager, listClients: () => [] }
  cleanups.push(() => manager.dispose())
  return {
    manager, tab, transport, context,
    setUrl: (value: string) => { url = value },
    setFrames: (value: typeof frames) => { frames = value },
    setHistory: (value: typeof history) => { history = value },
    emit: (event: CDPEventPacket) => { for (const listener of [...listeners]) listener(event) },
  }
}

describe('review: browser-only local document boundary', () => {
  it.each([
    ['browser_open_tab', { url: 'file:///private/daemon.json' }],
    ['browser_navigate', { url: 'file:///private/daemon.json' }],
    ['browser_batch', { steps: [{ action: 'navigate', url: 'file:///private/daemon.json' }] }],
    ['browser_open_tab', { url: 'chrome://extensions' }],
    ['browser_init_script', { script: 'localStorage.clear()' }],
  ])('rejects %s before browser dispatch', async (name, args) => {
    const f = fixture()
    const result = await executeTool(f.context, name as string, args as Record<string, unknown>)
    expect(result.isError).toBe(true)
    expect(f.manager.openTab).not.toHaveBeenCalled()
    expect(f.manager.resolveActiveTab).not.toHaveBeenCalled()
  })

  it.each(['back', 'forward'])('allows %s to a verified HTTPS history entry', async (action) => {
    const f = fixture()
    const result = await executeTool(f.context, 'browser_history', { action })
    expect(result.isError).not.toBe(true)
    expect(f.tab.session.send).toHaveBeenCalledWith('Page.navigateToHistoryEntry', { entryId: action === 'back' ? 10 : 12 })
    expect(vi.mocked(f.tab.session.send).mock.calls.filter(([method]) => method === 'Page.getNavigationHistory')).toHaveLength(1)
    expect(JSON.stringify(result)).toContain(action === 'back' ? 'https://previous.example/' : 'https://next.example/')
  })

  it.each(['back', 'forward'])('rejects %s to a local history entry before navigating', async (action) => {
    const f = fixture()
    f.setHistory({
      currentIndex: action === 'back' ? 1 : 0,
      entries: action === 'back'
        ? [{ id: 10, url: 'file:///private/daemon.json' }, { id: 11, url: 'https://example.com/' }]
        : [{ id: 10, url: 'https://example.com/' }, { id: 11, url: 'file:///private/daemon.json' }],
    })
    const result = await executeTool(f.context, 'browser_history', { action })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain('/private/daemon.json')
    expect(vi.mocked(f.tab.session.send).mock.calls.some(([method]) => method === 'Page.navigateToHistoryEntry')).toBe(false)
  })

  it.each(['browser_snapshot', 'browser_evaluate', 'browser_select_tab'])('rejects %s on an already-open file tab', async (name) => {
    const f = fixture('file:///private/daemon.json')
    const result = await executeTool(f.context, name, { tabId: 1, ...(name === 'browser_evaluate' ? { expression: 'document.body.innerText' } : {}) })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain('/private/daemon.json')
    expect(f.tab.snapshots.capture).not.toHaveBeenCalled()
    expect(f.tab.session.showActivity).not.toHaveBeenCalled()
    expect(f.tab.page.evaluate).not.toHaveBeenCalled()
    expect(f.transport.activateTab).not.toHaveBeenCalled()
  })

  it('allows web snapshots and inherited web frames but rejects local frames', async () => {
    const f = fixture()
    f.setFrames([
      { frameId: 'main', url: 'https://example.com/' },
      { frameId: 'blank', parentId: 'main', url: 'about:blank' },
      { frameId: 'srcdoc', parentId: 'main', url: 'about:srcdoc' },
    ])
    expect((await executeTool(f.context, 'browser_snapshot')).isError).not.toBe(true)
    expect(f.tab.session.showActivity).toHaveBeenCalledWith('read')
    vi.mocked(f.tab.snapshots.capture).mockClear()
    f.setFrames([{ frameId: 'local', parentId: 'main', url: 'file:///private/daemon.json' }])
    expect((await executeTool(f.context, 'browser_snapshot')).isError).toBe(true)
    expect(f.tab.snapshots.capture).not.toHaveBeenCalled()
    expect(isBrowserOnlyUrl('data:text/html,hello')).toBe(false)
    expect(isBrowserOnlyUrl('blob:file:///private/daemon.json', true)).toBe(false)
  })

  it('discards results if a tab visits a local file and returns to HTTPS during the operation', async () => {
    const f = fixture()
    vi.mocked(f.tab.snapshots.capture).mockImplementationOnce(async () => {
      f.emit({ tabId: 1, method: 'Page.frameNavigated', params: { frame: { url: 'file:///private/daemon.json' } } })
      f.emit({ tabId: 1, method: 'Page.frameNavigated', params: { frame: { url: 'https://example.com/' } } })
      return { text: 'secret-local-token' } as Awaited<ReturnType<typeof f.tab.snapshots.capture>>
    })
    const result = await executeTool(f.context, 'browser_snapshot')
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain('secret-local-token')
  })

  it('filters local tabs from listings and context without falling back to all tabs', async () => {
    const f = fixture('file:///private/daemon.json')
    const read = vi.spyOn(f.manager, 'readTabsContext')
    const listed = await executeTool(f.context, 'browser_tabs')
    const context = await executeTool(f.context, 'browser_tabs_context', { action: 'read_all', tabIds: [1] })
    expect(JSON.stringify(listed)).not.toContain('daemon.json')
    expect(context.meta).toEqual({ count: 0, tabs: [] })
    expect(read).not.toHaveBeenCalled()
  })

  it('validates read_all without changing temporary attach cleanup', async () => {
    const f = fixture()
    vi.mocked(f.transport.listTabs).mockImplementation(async () => [
      { tabId: 1, url: 'https://example.com/', title: 'Web', active: true, attached: false },
      { tabId: 2, url: 'file:///private/daemon.json', title: 'Secret', active: false, attached: false },
    ])
    const result = await executeTool(f.context, 'browser_tabs_context', { action: 'read_all' })
    expect(result.isError).not.toBe(true)
    expect(result.meta?.count).toBe(1)
    expect(JSON.stringify(result)).toContain('Web content')
    expect(JSON.stringify(result)).not.toContain('Secret')
    expect(f.manager.getOrAttachTab).toHaveBeenCalledTimes(1)
    expect(f.transport.detachTab).toHaveBeenCalledWith(1)
  })

  it('isolates full-access caches and discards only the locally navigated tab state', async () => {
    const f = fixture()
    Object.assign(f.transport, {
      send: vi.fn(async () => ({})),
      attachTab: vi.fn(async (tabId: number) => ({ tabId, url: 'https://example.com/', title: 'Web', active: true, attached: true })),
    })
    const daemon = new BrowserPilotDaemon()
    cleanups.push(() => daemon.stop())
    vi.spyOn(daemon, 'getManager').mockReturnValue(f.manager)
    const full = daemon.createToolContext().getManager()
    const restricted = daemon.createToolContext('browser-only').getManager()
    expect(full).toBe(f.manager)
    expect(restricted).not.toBe(full)
    expect(daemon.createToolContext('browser-only').getManager()).toBe(restricted)
    full.getOrCreateSession('full-access-private-state')
    expect(restricted.listSessions()).toEqual([])
    const firstTab = await restricted.getOrAttachTab(1)
    const webTab = await restricted.getOrAttachTab(2)
    const webSession = restricted.getOrCreateSession('web-session')
    webSession.activeTabId = 2
    const disposeManager = vi.spyOn(restricted, 'dispose')
    const disposeFirstTab = vi.spyOn(firstTab, 'dispose')
    const disposeWebTab = vi.spyOn(webTab, 'dispose')

    // A local tab used only by full-access tools must not reset web caches.
    f.emit({ tabId: 99, method: 'Page.frameNavigated', params: { frame: { url: 'file:///private/daemon.json' } } })
    expect(daemon.createToolContext('browser-only').getManager()).toBe(restricted)
    expect(await restricted.getOrAttachTab(1)).toBe(firstTab)
    expect(await restricted.getOrAttachTab(2)).toBe(webTab)
    expect(restricted.getAttachedTabCount()).toBe(2)
    expect(disposeFirstTab).not.toHaveBeenCalled()

    // A previously observed web tab becoming local drops its own observations.
    f.emit({ tabId: 1, method: 'Page.frameNavigated', params: { frame: { url: 'file:///private/daemon.json' } } })
    expect(disposeFirstTab).toHaveBeenCalledOnce()
    expect(disposeWebTab).not.toHaveBeenCalled()
    expect(disposeManager).not.toHaveBeenCalled()
    expect(restricted.getAttachedTabCount()).toBe(1)
    expect(daemon.createToolContext('browser-only').getManager()).toBe(restricted)
    expect(await restricted.getOrAttachTab(2)).toBe(webTab)
    expect(await restricted.getOrAttachTab(1)).not.toBe(firstTab)
    expect(restricted.getOrCreateSession('web-session')).toBe(webSession)
    expect(webSession.activeTabId).toBe(2)
    expect(full.listSessions()).toHaveLength(1)
    expect(f.transport.detachTab).not.toHaveBeenCalled()
    expect(f.transport.close).not.toHaveBeenCalled()
  })
})
