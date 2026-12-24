import { colorForGroupName, DEFAULT_TAB_GROUP_TITLE, type TabGroupColor } from '@browserpilot/protocol'
import { bgState, type AttachedTabRecord, type ManagedTabGroup } from './state.js'

const STORAGE_KEY = 'browserpilot_managed_tab_groups_v1'
const { managedTabs } = bgState
const pending = new Map<number, Promise<void>>()

// Serialize the entire lookup/create/join transaction per window, including
// detach. A second caller must see the first group's assigned ID and title.
async function inWindow(windowId: number, operation: () => Promise<void>): Promise<void> {
  const previous = pending.get(windowId) ?? Promise.resolve()
  const task = previous.then(operation).catch(() => {
    // Grouping is cosmetic. A closing window or active tab drag must not
    // interrupt the browser action or trigger a second group creation.
  })
  pending.set(windowId, task)
  await task
  if (pending.get(windowId) === task) pending.delete(windowId)
}

function matches(group: chrome.tabGroups.TabGroup, saved: ManagedTabGroup): boolean {
  return group.id === saved.id && group.windowId === saved.windowId &&
    group.title === saved.title && group.color === saved.color
}

async function persist(): Promise<void> {
  await chrome.storage?.session?.set({ [STORAGE_KEY]: Array.from(managedTabs.entries()) }).catch(() => {})
}

export async function restoreManagedTabs(): Promise<void> {
  if (!chrome.storage?.session) return
  const saved = (await chrome.storage.session.get(STORAGE_KEY))[STORAGE_KEY]
  if (!Array.isArray(saved) || !saved.length) return
  const [tabs, groups] = await Promise.all([chrome.tabs.query({}), chrome.tabGroups.query({})])
  const byTab = new Map(tabs.map(tab => [tab.id, tab]))
  const byGroup = new Map(groups.map(group => [group.id, group]))
  for (const entry of saved) {
    if (!Array.isArray(entry)) continue
    const [tabId, membership] = entry
    const tab = byTab.get(tabId)
    const group = tab && byGroup.get(tab.groupId)
    if (tab && !tab.pinned && group && membership && matches(group, membership)) {
      managedTabs.set(tabId, membership)
    }
  }
  await persist()
}

export function forgetManagedTab(tabId: number): void {
  if (managedTabs.delete(tabId)) void persist()
}

export function checkManagedGroup(group: chrome.tabGroups.TabGroup, removed = false): void {
  let changed = false
  for (const [tabId, membership] of managedTabs) {
    if (membership.id === group.id && (removed || !matches(group, membership))) {
      managedTabs.delete(tabId)
      changed = true
    }
  }
  if (changed) void persist()
}

/**
 * Computes a safe destination index for restoring an ungrouped tab back toward its
 * pre-grouping `originIndex` without entering the pinned section or splitting any
 * existing Chrome Tab Group (which would cause Chrome to absorb the tab into that group).
 */
export function computeSafeRestoreIndex(
  windowTabs: ReadonlyArray<{ id?: number; index?: number; pinned?: boolean; groupId?: number }>,
  tabId: number,
  originIndex: number,
): number | undefined {
  const ordered = [...windowTabs]
    .filter((t) => typeof t.id === 'number' && typeof t.index === 'number')
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  const current = ordered.find((t) => t.id === tabId)
  if (!current || current.pinned || (current.groupId ?? -1) >= 0) return undefined
  const others = ordered.filter((t) => t.id !== tabId)
  const pinnedCount = others.filter((t) => t.pinned).length
  let target = Math.max(pinnedCount, Math.min(originIndex, others.length))

  const left = others[target - 1]
  const right = others[target]
  if (left && right && (left.groupId ?? -1) >= 0 && left.groupId === right.groupId) {
    const gid = left.groupId
    let start = target - 1
    while (start > pinnedCount && others[start - 1]?.groupId === gid) start--
    let end = target
    while (end < others.length && others[end]?.groupId === gid) end++
    target = target - start <= end - target ? Math.max(pinnedCount, start) : end
  }

  return current.index === target ? undefined : target
}

/** Groups an ungrouped AI-controlled tab (newly opened, popup, or newly attached existing tab). */
export async function groupNewTab(
  tabId: number,
  options: { title?: string; color?: TabGroupColor; attachment?: AttachedTabRecord; restoreIndex?: boolean } = {},
): Promise<void> {
  if (!bgState.config.groupTabs || !chrome.tabGroups?.query) return
  const initial = await chrome.tabs.get(tabId).catch(() => null)
  if (!initial || initial.pinned) return
  const { windowId } = initial
  const title = options.title?.trim() || DEFAULT_TAB_GROUP_TITLE
  const canGroup = () => bgState.config.groupTabs && !bgState.config.paused &&
    (!options.attachment || (!options.attachment.detaching && bgState.attachedTabs.get(tabId) === options.attachment))

  if (initial.groupId >= 0) {
    const currentSaved = managedTabs.get(tabId)
    // Upgrade a tab currently sitting in our unmodified default `browserpilot` group
    // when a follow-up command supplies an explicit named task group.
    if (
      currentSaved &&
      currentSaved.title === DEFAULT_TAB_GROUP_TITLE &&
      currentSaved.id === initial.groupId &&
      currentSaved.windowId === windowId &&
      title !== DEFAULT_TAB_GROUP_TITLE
    ) {
      await inWindow(windowId, async () => {
        const saved = managedTabs.get(tabId)
        if (!saved || saved.title !== DEFAULT_TAB_GROUP_TITLE || saved.windowId !== windowId) return
        const [tab, curGroup] = await Promise.all([
          chrome.tabs.get(tabId).catch(() => null),
          chrome.tabGroups.get(saved.id).catch(() => null),
        ])
        if (!canGroup() || !tab || tab.pinned || tab.windowId !== windowId || tab.groupId !== saved.id) return
        if (!curGroup || !matches(curGroup, saved)) return

        const groups = await chrome.tabGroups.query({ windowId })
        const sameName = groups.filter((group) => group.title === title)
        const known = sameName.find((group) => Array.from(managedTabs.values()).some((m) => matches(group, m)))
        // Never hijack or duplicate a user-owned group with the same name.
        if (!known && sameName.length) return

        const color = (known?.color as TabGroupColor | undefined) ?? options.color ?? colorForGroupName(title)
        const originField = saved.originIndex !== undefined ? { originIndex: saved.originIndex } : {}
        const peers = (await chrome.tabs.query({ windowId, groupId: saved.id })).filter(
          (t) => t.windowId === windowId && t.groupId === saved.id,
        )

        if (!known && peers.length === 1 && peers[0].id === tabId) {
          // Only tab in the default group: rename in place with zero tab movement.
          const nextMembership: ManagedTabGroup = { id: saved.id, windowId, title, color, ...originField }
          managedTabs.set(tabId, nextMembership)
          try {
            await chrome.tabGroups.update(saved.id, { title, color })
          } catch {
            managedTabs.set(tabId, saved)
            return
          }
          await persist()
          return
        }

        if (known) {
          const nextMembership: ManagedTabGroup = { id: known.id, windowId, title, color, ...originField }
          managedTabs.set(tabId, nextMembership)
          try {
            await chrome.tabs.group({ groupId: known.id, tabIds: [tabId] })
          } catch {
            managedTabs.set(tabId, saved)
            return
          }
          await persist()
          return
        }

        const id = await chrome.tabs.group({ createProperties: { windowId }, tabIds: [tabId] })
        try {
          await chrome.tabGroups.update(id, { title, color })
        } catch {
          const group = await chrome.tabGroups.get(id).catch(() => null)
          if (group && !group.title && (await chrome.tabs.get(tabId)).groupId === id) {
            await chrome.tabs.group({ groupId: saved.id, tabIds: [tabId] }).catch(() => chrome.tabs.ungroup(tabId))
          }
          return
        }
        const nextMembership: ManagedTabGroup = { id, windowId, title, color, ...originField }
        const [current, group] = await Promise.all([chrome.tabs.get(tabId), chrome.tabGroups.get(id)])
        if (current.groupId !== id || !matches(group, nextMembership)) return
        if (!canGroup()) {
          await chrome.tabs.ungroup(tabId)
          return
        }
        managedTabs.set(tabId, nextMembership)
        await persist()
      })
      return
    }

    // If Chrome natively inherited our managed opener's group onto an AI-triggered popup,
    // record membership so detachTab cleanly ungroups it too. Never touch other groups.
    const inherited = Array.from(managedTabs.values()).find(
      (saved) => saved.id === initial.groupId && saved.windowId === windowId && saved.title === title,
    )
    if (!inherited) return
    const group = await chrome.tabGroups.get(initial.groupId).catch(() => null)
    if (group && matches(group, inherited)) {
      const { id, windowId: gw, title: gt, color: gc } = inherited
      managedTabs.set(tabId, { id, windowId: gw, title: gt, color: gc })
      await persist()
    }
    return
  }

  await inWindow(windowId, async () => {
    const groups = await chrome.tabGroups.query({ windowId })
    const sameName = groups.filter(group => group.title === title)
    const known = sameName.find(group => Array.from(managedTabs.values()).some(saved => matches(group, saved)))
    // A same-named manual or restored Chrome group is not ours to use. Avoid
    // creating an indistinguishable duplicate and leave this tab ungrouped.
    if (!known && sameName.length) return
    const tab = await chrome.tabs.get(tabId)
    if (!canGroup() || tab.pinned || tab.groupId >= 0 || tab.windowId !== windowId) return
    const originIndex = options.restoreIndex && typeof tab.index === 'number' ? tab.index : undefined
    const color = known?.color ?? options.color ?? colorForGroupName(title)
    const id = known
      ? await chrome.tabs.group({ groupId: known.id, tabIds: [tabId] })
      : await chrome.tabs.group({ createProperties: { windowId }, tabIds: [tabId] })
    try {
      if (!known) await chrome.tabGroups.update(id, { title, color })
    } catch {
      // Only undo a group we just created, never move a tab the user took over.
      const group = await chrome.tabGroups.get(id).catch(() => null)
      if (group && !group.title && (await chrome.tabs.get(tabId)).groupId === id) await chrome.tabs.ungroup(tabId)
      return
    }
    const membership: ManagedTabGroup = {
      id,
      windowId,
      title,
      color,
      ...(originIndex !== undefined ? { originIndex } : {}),
    }
    const [current, group] = await Promise.all([chrome.tabs.get(tabId), chrome.tabGroups.get(id)])
    if (current.groupId !== id || !matches(group, membership)) return
    if (!canGroup()) {
      await chrome.tabs.ungroup(tabId)
      return
    }
    managedTabs.set(tabId, membership)
    await persist()
  })
}

export async function ungroupInheritedManagedGroup(tabId: number, parentGroup: ManagedTabGroup): Promise<void> {
  await inWindow(parentGroup.windowId, async () => {
    const [tab, group] = await Promise.all([
      chrome.tabs.get(tabId).catch(() => null),
      chrome.tabGroups.get(parentGroup.id).catch(() => null),
    ])
    if (tab && !tab.pinned && tab.groupId === parentGroup.id && tab.windowId === parentGroup.windowId &&
        group && matches(group, parentGroup)) {
      await chrome.tabs.ungroup(tabId)
    }
  })
}

export async function ungroupTabIfManaged(tabId: number): Promise<void> {
  const saved = managedTabs.get(tabId)
  if (!saved) return
  await inWindow(saved.windowId, async () => {
    if (managedTabs.get(tabId) !== saved) return
    let ungrouped = false
    try {
      const [tab, group] = await Promise.all([chrome.tabs.get(tabId), chrome.tabGroups.get(saved.id)])
      if (!tab.pinned && tab.groupId === saved.id && tab.windowId === saved.windowId &&
          matches(group, saved) && managedTabs.get(tabId) === saved) {
        await chrome.tabs.ungroup(tabId)
        ungrouped = true
      }
    } finally {
      forgetManagedTab(tabId)
    }
    if (ungrouped && saved.originIndex !== undefined && typeof chrome.tabs.move === 'function') {
      try {
        const windowTabs = (await chrome.tabs.query({ windowId: saved.windowId })).filter(
          (t) => t.windowId === saved.windowId,
        )
        const safeIndex = computeSafeRestoreIndex(windowTabs, tabId, saved.originIndex)
        if (safeIndex !== undefined) {
          await chrome.tabs.move(tabId, { index: safeIndex })
          const moved = await chrome.tabs.get(tabId).catch(() => null)
          if (moved && !moved.pinned && moved.groupId >= 0) {
            await chrome.tabs.ungroup(tabId).catch(() => {})
          }
        }
      } catch {
        // Restoring original position is best-effort; never fail detach.
      }
    }
  })
}
