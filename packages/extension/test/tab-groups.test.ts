import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bgState, DEFAULT_CONFIG, type AttachedTabRecord, type ManagedTabGroup } from '../src/bg/state.js'
import { checkManagedGroup, computeSafeRestoreIndex, forgetManagedTab, groupNewTab, rememberTabTask, respectManualMove, restoreManagedTabs, ungroupTabIfManaged } from '../src/bg/tab-groups.js'
import { restoreAttachedTabsOnBoot } from '../src/bg/tabs.js'

describe('automatic tab group ownership', () => {
  const tabs = new Map<number, { id: number; index: number; groupId: number; windowId: number; pinned: boolean }>()
  const groups = new Map<number, ManagedTabGroup>()
  let nextGroupId = 100
  const reindex = () => {
    const ordered = [...tabs.values()].sort((a, b) => a.index - b.index)
    ordered.forEach((t, i) => { t.index = i })
  }
  const group = vi.fn(async ({ groupId, tabIds }: { groupId?: number; tabIds: number[] }) => {
    const tab = tabs.get(tabIds[0])!
    if (groupId === undefined) {
      groupId = nextGroupId++
      groups.set(groupId, { id: groupId, windowId: tab.windowId, title: '', color: 'grey' })
    } else {
      // Simulate Chrome moving a tab next to an existing group's tail
      const members = [...tabs.values()].filter((t) => t.groupId === groupId)
      if (members.length > 0) {
        tab.index = Math.max(...members.map((m) => m.index)) + 0.5
        reindex()
      }
    }
    const prevGroup = tab.groupId
    tab.groupId = groupId
    if (prevGroup >= 0 && prevGroup !== groupId && ![...tabs.values()].some((t) => t.groupId === prevGroup)) {
      groups.delete(prevGroup)
    }
    return groupId
  })
  const update = vi.fn(async (id: number, changes: Partial<ManagedTabGroup>) => Object.assign(groups.get(id)!, changes))
  const ungroup = vi.fn(async (id: number) => {
    const tab = tabs.get(id)!
    if (![...tabs.values()].some(t => t.id !== id && t.groupId === tab.groupId)) groups.delete(tab.groupId)
    tab.groupId = -1
  })
  const move = vi.fn(async (id: number, { index }: { index: number }) => {
    const tab = tabs.get(id)!
    const others = [...tabs.values()].filter((t) => t.id !== id).sort((a, b) => a.index - b.index)
    const clamped = Math.max(0, Math.min(index, others.length))
    others.splice(clamped, 0, tab)
    others.forEach((t, i) => { t.index = i })
    return { ...tab }
  })

  beforeEach(() => {
    nextGroupId = 100
    const session = {}
    ;[1, 2, 3, 4].forEach((id, idx) => tabs.set(id, { id, index: idx, groupId: -1, windowId: 7, pinned: false }))
    bgState.config = { ...DEFAULT_CONFIG, groupExistingTabs: true }
    vi.stubGlobal('chrome', {
      tabs: {
        get: async (id: number) => ({ ...tabs.get(id) }),
        query: async () => [...tabs.values()].sort((a, b) => a.index - b.index),
        group,
        ungroup,
        move,
      },
      tabGroups: {
        get: async (id: number) => ({ ...groups.get(id) }), update,
        query: async ({ windowId }: { windowId?: number }) => [...groups.values()].filter(g => !windowId || g.windowId === windowId),
      },
      debugger: { getTargets: async () => [] },
      storage: { session: { get: async () => session, set: async (patch: object) => Object.assign(session, patch) } },
    })
  })

  afterEach(() => {
    bgState.tabTasks.clear()
    bgState.managedTabs.clear()
    bgState.manuallyMovedTabs.clear()
    bgState.attachedTabs.clear()
    tabs.clear()
    groups.clear()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('separates identical topics and restores ownership after manual changes and worker restart', async () => {
    rememberTabTask(1, 'one', '订单核对')
    rememberTabTask(2, 'two', '订单核对')
    await Promise.all([groupNewTab(1, { groupTask: 'one' }), groupNewTab(2, { groupTask: 'two' })])
    const first = bgState.managedTabs.get(1)!
    const second = bgState.managedTabs.get(2)!
    expect(first.title).toBe('订单核对')
    expect(second.title).toBe('订单核对 · B')
    expect(first.id).not.toBe(second.id)
    respectManualMove(1)
    bgState.managedTabs.clear()
    bgState.tabTasks.clear()
    await restoreManagedTabs()
    expect(bgState.tabTasks.get(1)?.scope).toBe('one')
    expect(bgState.managedTabs.has(1)).toBe(false)
    await groupNewTab(3, { groupTask: 'two' })
    expect(bgState.managedTabs.get(3)?.id).toBe(second.id)
    forgetManagedTab(1)
    bgState.tabTasks.clear()
    await restoreManagedTabs()
    expect(bgState.tabTasks.has(1)).toBe(false)
  })

  it('replaces a generic label once with a verified task subject without moving existing tabs', async () => {
    const scope = 'private-scope'
    rememberTabTask(1, scope, 'private-subject')
    await groupNewTab(1, { groupTask: scope })
    const first = bgState.managedTabs.get(1)!
    expect(first.title).not.toContain('private')
    rememberTabTask(2, scope, '运营视图配置')
    await groupNewTab(2, { groupTask: scope })
    rememberTabTask(3, scope, '运营视图复验')
    await groupNewTab(3, { groupTask: scope })
    expect(groups.size).toBe(1)
    expect(groups.get(first.id)?.title).toBe('运营视图配置')
    for (const id of [1, 2, 3]) {
      expect(bgState.tabTasks.get(id)?.label).toBe('运营视图配置')
      expect(bgState.managedTabs.get(id)).toMatchObject({ id: first.id, title: '运营视图配置' })
    }
  })

  it('never creates a fallback group when a join fails and releases the window queue', async () => {
    await groupNewTab(1)
    group.mockRejectedValueOnce(new Error('Tabs cannot be edited right now'))
    await groupNewTab(2)
    await groupNewTab(3)
    expect(group).toHaveBeenCalledTimes(3)
    expect(groups.size).toBe(1)
    expect(tabs.get(2)?.groupId).toBe(-1)
    expect(tabs.get(3)?.groupId).toBe(tabs.get(1)?.groupId)
  })

  it('returns a borrowed tab if the debugger disappeared while the worker was asleep', async () => {
    await groupNewTab(4)
    const groupId = tabs.get(4)!.groupId
    await groupNewTab(1, { restoreIndex: true })
    expect(tabs.get(1)?.groupId).toBe(groupId)
    bgState.managedTabs.clear()
    await restoreAttachedTabsOnBoot()
    expect(tabs.get(1)).toMatchObject({ index: 0, groupId: -1 })
    expect(tabs.get(4)?.groupId).toBe(groupId)
    expect([...bgState.managedTabs.keys()]).toEqual([4])
  })

  it('keeps a failed return retryable when Chrome is busy dragging a tab', async () => {
    await groupNewTab(4)
    await groupNewTab(1, { restoreIndex: true })
    ungroup.mockRejectedValueOnce(new Error('Tabs cannot be edited right now'))
    await ungroupTabIfManaged(1)
    await ungroupTabIfManaged(1)
    expect(tabs.get(1)).toMatchObject({ index: 0, groupId: -1 })
    expect(tabs.get(4)?.groupId).toBeGreaterThanOrEqual(0)
  })

  it('rolls back only an unfinished group when labeling or attachment fails', async () => {
    update.mockRejectedValueOnce(new Error('Invalid color'))
    await groupNewTab(1)
    expect(groups.size).toBe(0)
    const attachment: AttachedTabRecord = { tabId: 2, attachedAt: 0, lastCommandAt: 0, childSessions: new Map() }
    bgState.attachedTabs.set(2, attachment)
    update.mockImplementationOnce(async (id, changes) => {
      bgState.attachedTabs.delete(2)
      return Object.assign(groups.get(id)!, changes)
    })
    await groupNewTab(2, { attachment })
    expect(groups.size).toBe(0)
    expect(bgState.managedTabs.size).toBe(0)
    expect(ungroup).toHaveBeenCalledTimes(2)
  })

  it('restores only unchanged memberships, never a same-named group or a pinned tab', async () => {
    await Promise.all([1, 2, 3].map(id => groupNewTab(id)))
    const first = bgState.managedTabs.get(1)!
    groups.set(999, { ...first, id: 999 })
    tabs.get(2)!.groupId = 999
    tabs.get(3)!.pinned = true
    bgState.managedTabs.clear()
    await restoreManagedTabs()
    expect([...bgState.managedTabs.keys()]).toEqual([1])
    await Promise.all([1, 2, 3].map(ungroupTabIfManaged))
    expect(ungroup).toHaveBeenCalledTimes(1)
    expect(ungroup).toHaveBeenCalledWith(1)
    expect(tabs.get(2)?.groupId).toBe(999)
  })

  it('preserves user recoloring, pinned tabs and matching unowned groups', async () => {
    await groupNewTab(1, { color: 'green' })
    const saved = bgState.managedTabs.get(1)!
    const changed = { ...groups.get(saved.id)!, color: 'pink' as const }
    groups.set(saved.id, changed)
    checkManagedGroup(changed as chrome.tabGroups.TabGroup)
    tabs.get(3)!.pinned = true
    await groupNewTab(2)
    await groupNewTab(3, { title: 'Pinned' })
    await ungroupTabIfManaged(1)
    expect(group).toHaveBeenCalledTimes(1)
    expect(ungroup).not.toHaveBeenCalled()
    expect(bgState.managedTabs.size).toBe(0)
  })

  it('upgrades a tab from the default browserpilot group to an explicit task group without stealing named or manual groups', async () => {
    // 1. Single tab in default `browserpilot` group renames in place (zero extra chrome.tabs.group call)
    await groupNewTab(1, { restoreIndex: true })
    const initialGroupId = tabs.get(1)!.groupId
    expect(groups.get(initialGroupId)?.title).toBe('browserpilot')
    expect(group).toHaveBeenCalledTimes(1)

    await groupNewTab(1, { title: '海外赞助配置', color: 'cyan' })
    expect(tabs.get(1)!.groupId).toBe(initialGroupId)
    expect(groups.get(initialGroupId)?.title).toBe('海外赞助配置')
    expect(groups.get(initialGroupId)?.color).toBe('cyan')
    expect(group).toHaveBeenCalledTimes(1)
    expect(bgState.managedTabs.get(1)?.originIndex).toBe(0)

    // Already in a named task group -> subsequent different title must NOT steal it
    await groupNewTab(1, { title: 'Other Task' })
    expect(groups.get(tabs.get(1)!.groupId)?.title).toBe('海外赞助配置')

    // 2. When default `browserpilot` group has multiple tabs, upgrading only moves the targeted tab
    await groupNewTab(2)
    await groupNewTab(3)
    const defaultId = tabs.get(2)!.groupId
    expect(tabs.get(3)!.groupId).toBe(defaultId)

    // Upgrading tab 2 into existing managed `海外赞助配置` joins tab 1's group and leaves tab 3 in `browserpilot`
    await groupNewTab(2, { title: '海外赞助配置' })
    expect(tabs.get(2)!.groupId).toBe(initialGroupId)
    expect(tabs.get(3)!.groupId).toBe(defaultId)
    expect(groups.get(defaultId)?.title).toBe('browserpilot')

    // Never hijacks an unowned manual group with the same name
    groups.set(777, { id: 777, windowId: 7, title: 'My Manual', color: 'purple' })
    await groupNewTab(3, { title: 'My Manual' })
    expect(tabs.get(3)!.groupId).toBe(defaultId)
  })

  it('restores original tab index safely on detach while avoiding pinned tabs and other tab groups', async () => {
    // Tabs at indices: 1(0), 2(1), 3(2), 4(3). Group tab 4 first so joining moves tab 1 to the end.
    await groupNewTab(4)
    await groupNewTab(1, { restoreIndex: true })
    expect(tabs.get(1)!.index).toBe(3)
    expect(bgState.managedTabs.get(1)?.originIndex).toBe(0)

    await ungroupTabIfManaged(1)
    expect(tabs.get(1)!.groupId).toBe(-1)
    expect(tabs.get(1)!.index).toBe(0)
    expect(move).toHaveBeenCalledWith(1, { index: 0 })

    // Pure boundary check: never enter pinned zone or split an existing group G=[20, 21]
    const layout = [
      { id: 10, index: 0, pinned: true, groupId: -1 },
      { id: 20, index: 1, pinned: false, groupId: 500 },
      { id: 21, index: 2, pinned: false, groupId: 500 },
      { id: 30, index: 3, pinned: false, groupId: -1 },
    ]
    // Origin 0 is pinned -> clamped to index 1 (just after pinned, before group 500)
    expect(computeSafeRestoreIndex(layout, 30, 0)).toBe(1)
    // Origin 2 would land strictly between 20 and 21 (inside group 500) -> shifts cleanly outside group 500
    const safeForSplit = computeSafeRestoreIndex(layout, 30, 2)
    expect(safeForSplit === 1 || safeForSplit === undefined).toBe(true)
  })

  it.each([[1, 2, 3], [3, 2, 1], [2, 1, 3]])('preserves tab order when releasing concurrent pages starting with %i', async (a, b, c) => {
    await groupNewTab(4)
    for (const id of [1, 2, 3]) await groupNewTab(id, { restoreIndex: true })
    for (const id of [a, b, c]) await ungroupTabIfManaged(id)
    expect([...tabs.values()].sort((x, y) => x.index - y.index).map(t => t.id)).toEqual([1, 2, 3, 4])
    expect(tabs.get(4)!.groupId).toBeGreaterThanOrEqual(0)
  })
})
