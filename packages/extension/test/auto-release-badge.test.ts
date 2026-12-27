import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bgState, DEFAULT_CONFIG, updateBadge } from '../src/bg/state.js'
import { autoReleaseTabs, releaseIdleTabs } from '../src/bg/tabs.js'
import { setPageApproval } from '../src/bg/task-history.js'

describe('dynamic toolbar tooltip and automatic tab release', () => {
  let setBadgeText: ReturnType<typeof vi.fn>
  let setBadgeBackgroundColor: ReturnType<typeof vi.fn>
  let setTitle: ReturnType<typeof vi.fn>
  let detachSpy: ReturnType<typeof vi.fn>
  let tabsById: Map<number, { id: number; title: string; url: string; windowId: number; groupId: number }>

  beforeEach(() => {
    setBadgeText = vi.fn(async () => {})
    setBadgeBackgroundColor = vi.fn(async () => {})
    setTitle = vi.fn(async () => {})
    detachSpy = vi.fn(async () => {})
    tabsById = new Map([
      [10, { id: 10, title: 'GitHub — browserpilot', url: 'https://github.com/xy-tuoren/browserpilot', windowId: 1, groupId: -1 }],
      [11, { id: 11, title: 'X / 首页', url: 'https://x.com/home', windowId: 1, groupId: -1 }],
      [12, { id: 12, title: 'Linear Issues', url: 'https://linear.app', windowId: 1, groupId: -1 }],
      [13, { id: 13, title: 'Docs', url: 'https://docs.example.com', windowId: 1, groupId: -1 }],
    ])

    vi.stubGlobal('chrome', {
      action: { setBadgeText, setBadgeBackgroundColor, setTitle },
      tabs: {
        get: vi.fn(async (id: number) => tabsById.get(id) ?? null),
        sendMessage: vi.fn(async () => ({ ok: true })),
        ungroup: vi.fn(async () => {}),
      },
      debugger: { detach: detachSpy },
      storage: { session: { set: vi.fn(async () => {}), get: vi.fn(async () => ({})) } },
      runtime: { sendMessage: vi.fn(async () => {}) },
    })

    bgState.config = { ...DEFAULT_CONFIG, language: 'zh', paused: false, autoRelease: true }
    bgState.transportMode = 'native'
    bgState.attachedTabs.clear()
    bgState.takenOverTabs.clear()
    bgState.managedTabs.clear()
    bgState.codegen = { active: false, tabId: undefined, assertMode: false, steps: [] }
    setPageApproval({ id: 'sp_test_13', closed: true }, () => {})
  })

  afterEach(() => {
    bgState.attachedTabs.clear()
    bgState.takenOverTabs.clear()
    bgState.managedTabs.clear()
    setPageApproval({ id: 'sp_test_13', closed: true }, () => {})
    vi.unstubAllGlobals()
  })

  it('updates toolbar tooltip dynamically for disconnected, idle, paused, and controlled tabs', async () => {
    bgState.transportMode = 'disconnected'
    updateBadge()
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: '' })
    expect(setTitle).toHaveBeenLastCalledWith({ title: 'BrowserPilot — 未连接本地服务' })

    bgState.transportMode = 'native'
    bgState.bridgeReady = false
    updateBadge()
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: '' })
    expect(setTitle).toHaveBeenLastCalledWith({ title: 'BrowserPilot — 正在连接本地服务' })
    bgState.bridgeReady = true
    updateBadge()
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: 'ON' })
    expect(setTitle).toHaveBeenLastCalledWith({ title: 'BrowserPilot — 已连接（空闲待命）' })

    const now = Date.now()
    for (const id of [10, 11, 12, 13]) {
      bgState.attachedTabs.set(id, { tabId: id, attachedAt: now, lastCommandAt: now, childSessions: new Map() })
    }
    updateBadge()
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: '4' })
    await vi.waitFor(() => {
      const last = setTitle.mock.calls.at(-1)?.[0]?.title as string
      expect(last).toContain('正在控制 4 个标签页')
      expect(last).toContain('GitHub — browserpilot')
      expect(last).toContain('X / 首页')
      expect(last).toContain('…等共 4 个')
    })

    bgState.config.paused = true
    updateBadge()
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: '⏸' })
    expect(setTitle).toHaveBeenLastCalledWith({ title: 'BrowserPilot — 已暂停（受控 4 个标签页）' })
  })

  it('auto-releases idle tabs while protecting active commands, handoff, approvals, codegen, and paused state', async () => {
    const stale = Date.now() - 60_000
    const fresh = Date.now()
    bgState.attachedTabs.set(10, { tabId: 10, attachedAt: stale, lastCommandAt: stale, childSessions: new Map() })
    bgState.attachedTabs.set(11, { tabId: 11, attachedAt: stale, lastCommandAt: stale, activeCommands: 1, childSessions: new Map() })
    bgState.attachedTabs.set(12, { tabId: 12, attachedAt: stale, lastCommandAt: stale, handoffActive: true, childSessions: new Map() })
    bgState.attachedTabs.set(13, { tabId: 13, attachedAt: stale, lastCommandAt: stale, childSessions: new Map() })
    setPageApproval({ id: 'sp_test_13', tabId: 13, action: 'click', source: 'chat', expiresAt: Date.now() + 30_000 }, () => {})

    // Paused blocks idle release completely
    bgState.config.paused = true
    expect(await releaseIdleTabs(45_000)).toEqual([])
    expect(bgState.attachedTabs.has(10)).toBe(true)

    // autoRelease: false disables both idle release and turn-end release
    bgState.config.paused = false
    bgState.config.autoRelease = false
    expect(await releaseIdleTabs(45_000)).toEqual([])
    expect(await autoReleaseTabs([10])).toEqual([])

    // Enabled: releases only genuinely idle tab #10
    bgState.config.autoRelease = true
    expect(await releaseIdleTabs(45_000)).toEqual([10])
    expect(bgState.attachedTabs.has(10)).toBe(false)
    expect(bgState.attachedTabs.has(11)).toBe(true)
    expect(bgState.attachedTabs.has(12)).toBe(true)
    expect(bgState.attachedTabs.has(13)).toBe(true)

    // Codegen protects its recording tab from turn-end release
    bgState.attachedTabs.set(10, { tabId: 10, attachedAt: fresh, lastCommandAt: fresh, childSessions: new Map() })
    bgState.codegen = { active: true, tabId: 10, assertMode: false, steps: [] }
    expect(await autoReleaseTabs([10])).toEqual([])
    bgState.codegen = { active: false, tabId: undefined, assertMode: false, steps: [] }
    expect(await autoReleaseTabs([10])).toEqual([10])
    expect(bgState.attachedTabs.has(10)).toBe(false)
  })
})
