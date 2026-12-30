import { colorForGroupName, DEFAULT_TAB_GROUP_TITLE, isTaskLabel, safeTaskLabel, type TabGroupColor } from '@browserpilot/protocol'
import { bgState, type AttachedTabRecord, type ManagedTabGroup } from './state.js'

const STORAGE_KEY = 'browserpilot_managed_tab_groups_v1'
const MOVED_KEY = 'browserpilot_manually_moved_tabs_v1'
const TASKS_KEY = 'browserpilot_tab_tasks_v1'
const { managedTabs, manuallyMovedTabs, tabTasks } = bgState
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

const taskColors: TabGroupColor[] = ['blue', 'purple', 'cyan', 'orange', 'pink', 'green', 'yellow', 'red', 'grey']

function taskLetter(slot: number): string {
  return String.fromCharCode(65 + (slot - 1) % 26) + (slot > 26 ? Math.ceil(slot / 26) : '')
}

// A page title or the first recognizable prompt may arrive after Chrome
// creates the group. Rename only a group whose metadata is still ours.
function updateTaskTitles(scope: string, title: string): void {
  const visited = new Set<number>()
  for (const saved of managedTabs.values()) {
    if (!saved.slot || saved.groupTask !== scope || saved.title === title || visited.has(saved.id)) continue
    visited.add(saved.id)
    void inWindow(saved.windowId, async () => {
      const groups = await chrome.tabGroups.query({ windowId: saved.windowId })
      const group = groups.find(g => g.id === saved.id)
      if (!group || groups.some(g => g.title === title) || !bgState.config.groupTabs) return
      const peers = [...managedTabs].filter(([, m]) => m.id === saved.id)
      if (!peers.length || peers.some(([id, m]) => !m.slot || !matches(group, m) || tabTasks.get(id)?.label !== title)) return
      // onUpdated can run before the acknowledgement. Record our own edit first.
      for (const [, m] of peers) m.title = title
      try {
        await chrome.tabGroups.update(saved.id, { title })
      } catch {
        for (const [, m] of peers) m.title = group.title!
      }
      await persist()
    })
  }
}

// Keep task affinity independent of the debugger and Chrome's visible groups.
// Detach, manually moving a tab, or disabling groups must not expose its draft
// to the next task that happens to request the same URL.
export function rememberTabTask(tabId: number, scope = '', label?: string, pageTitle?: string): void {
  const current = tabTasks.get(tabId)
  if (current?.scope && current.scope !== scope) return
  const tasks = [...tabTasks.values()]
  const prior = current?.scope === scope ? current : tasks.find(t => t.scope === scope)
  const chat = !!scope && isTaskLabel(label)
  const subject = !scope ? undefined : chat ? label : safeTaskLabel(pageTitle, bgState.config.language)
  if (prior && (!subject || prior.source === 'chat' || (!chat && prior.source === 'page'))) {
    if (prior !== current) {
      tabTasks.set(tabId, prior)
      void persist()
    }
    return
  }
  const used = new Set(tasks.map(t => t.slot))
  let slot = prior?.slot ?? 1
  if (!prior) while (used.has(slot)) slot++
  const letter = taskLetter(slot)
  const fallback = bgState.config.language === 'en' ? 'AI task ' : 'AI 任务 '
  const name = scope ? subject ?? fallback + letter : DEFAULT_TAB_GROUP_TITLE
  const duplicate = tasks.some(t => t.scope !== scope && t.label === name)
  const task = {
    scope, slot, label: duplicate ? name + ' · ' + letter : name,
    source: chat ? 'chat' as const : subject ? 'page' as const : undefined,
  }
  tabTasks.set(tabId, task)
  if (prior) {
    for (const [id, other] of tabTasks) if (other.scope === scope) tabTasks.set(id, task)
    updateTaskTitles(scope, task.label)
  }
  void persist()
}

/** A released group still contains the original task's pages. Only that
 * task can join it. Decide under the window lock to serialize parallel opens. */
function automaticGroup(groups: chrome.tabGroups.TabGroup[], tabId: number, scope?: string) {
  const live = new Map(groups.map(group => [group.id, group]))
  const used = new Set<number>()
  for (const saved of managedTabs.values()) {
    const group = live.get(saved.id)
    const slot = saved.slot ?? (saved.title === DEFAULT_TAB_GROUP_TITLE ? 1 : undefined)
    if (!slot || !group || !matches(group, saved)) continue
    used.add(slot)
    if (saved.groupTask === scope) return { group, slot, title: saved.title, color: saved.color }
  }
  let slot = 1
  while (used.has(slot)) slot++
  const title = tabTasks.get(tabId)?.label ?? DEFAULT_TAB_GROUP_TITLE
  return { group: undefined, slot, title, color: taskColors[(slot - 1) % taskColors.length] }
}

async function persist(): Promise<void> {
  await chrome.storage?.session?.set({
    [STORAGE_KEY]: Array.from(managedTabs.entries()),
    [MOVED_KEY]: Array.from(manuallyMovedTabs),
    [TASKS_KEY]: Array.from(tabTasks.entries()),
  }).catch(() => {})
}

export async function restoreManagedTabs(): Promise<void> {
  if (!chrome.storage?.session) return
  const data = await chrome.storage.session.get([STORAGE_KEY, MOVED_KEY, TASKS_KEY])
  const saved = Array.isArray(data[STORAGE_KEY]) ? data[STORAGE_KEY] : []
  const moved = Array.isArray(data[MOVED_KEY]) ? data[MOVED_KEY] : []
  const tasks = Array.isArray(data[TASKS_KEY]) ? data[TASKS_KEY] : []
  if (!saved.length && !moved.length && !tasks.length) return
  const [tabs, groups] = await Promise.all([chrome.tabs.query({}), chrome.tabGroups.query({})])
  const byTab = new Map(tabs.map(tab => [tab.id, tab]))
  const byGroup = new Map(groups.map(group => [group.id, group]))
  for (const entry of tasks) {
    if (!Array.isArray(entry)) continue
    const [id, task] = entry
    if (byTab.has(id) && typeof task?.scope === 'string' && typeof task.label === 'string' &&
        Number.isSafeInteger(task.slot) && task.slot > 0) tabTasks.set(id, task)
  }
  for (const id of moved) if (Number.isInteger(id) && byTab.has(id)) manuallyMovedTabs.add(id)
  for (const entry of saved) {
    if (!Array.isArray(entry)) continue
    const [tabId, membership] = entry
    const tab = byTab.get(tabId)
    const group = tab && byGroup.get(tab.groupId)
    if (tab && !tab.pinned && group && membership && matches(group, membership)) {
      managedTabs.set(tabId, membership)
    } else if (tab && membership) {
      manuallyMovedTabs.add(tabId)
    }
  }
  await persist()
}

export function forgetManagedTab(tabId: number): void {
  const removed = managedTabs.delete(tabId)
  const forgotten = tabTasks.delete(tabId)
  if (manuallyMovedTabs.delete(tabId) || removed || forgotten) void persist()
}

export function respectManualMove(tabId: number): void {
  if (!managedTabs.delete(tabId)) return
  manuallyMovedTabs.add(tabId)
  void persist()
}

export function checkManagedGroup(group: chrome.tabGroups.TabGroup, removed = false): void {
  let changed = false
  for (const [tabId, membership] of managedTabs) {
    if (membership.id === group.id && (removed || !matches(group, membership))) {
      managedTabs.delete(tabId)
      manuallyMovedTabs.add(tabId)
      changed = true
    }
  }
  if (changed) void persist()
}

function borrowedPositions(tabs: chrome.tabs.Tab[]): Map<number, number> {
  const positions = new Map<number, number>()
  for (const tab of tabs) {
    if (tab.id === undefined) continue
    const saved = managedTabs.get(tab.id)
    if (saved?.originIndex !== undefined && saved.id === tab.groupId && saved.windowId === tab.windowId) {
      positions.set(tab.id, saved.originIndex)
    }
  }
  return positions
}

/** Reconstruct the pre-grouping order before moving another page. */
function originalIndex(tabs: chrome.tabs.Tab[], index: number): number {
  const borrowed = borrowedPositions(tabs)
  let rank = tabs.filter(t => t.index < index && !borrowed.has(t.id!)).length
  for (const slot of [...borrowed.values()].sort((a, b) => a - b)) if (slot <= rank) rank++
  return rank
}

/** Rank each safe insertion point by the number of stationary tabs before it.
 * Chrome may join from either side of a group. Other temporary members will
 * move again, so counting them here would reverse the order on release. */
export function computeSafeRestoreIndex(
  windowTabs: ReadonlyArray<{ id?: number; index?: number; pinned?: boolean; groupId?: number }>,
  tabId: number,
  originIndex: number,
  borrowed: ReadonlyMap<number, number> = new Map(),
): number | undefined {
  const current = windowTabs.find(t => t.id === tabId)
  if (!current || current.pinned || (current.groupId ?? -1) >= 0) return undefined
  const others = windowTabs
    .filter(t => t.id !== tabId && t.id !== undefined && t.index !== undefined)
    .sort((a, b) => a.index! - b.index!)
  const desired = originIndex - [...borrowed.values()].filter(i => i < originIndex).length
  let rank = 0
  let best = Infinity
  let target = current.index
  for (let i = 0; i <= others.length; i++) {
    const left = others[i - 1]
    const right = others[i]
    const splitsGroup = left && (left.groupId ?? -1) >= 0 && left.groupId === right?.groupId
    const distance = Math.abs(rank - desired)
    if (!right?.pinned && !splitsGroup && (distance < best || (distance === best && i === current.index))) {
      target = i
      best = distance
    }
    if (right && !borrowed.has(right.id!)) rank++
  }
  return current.index === target ? undefined : target
}

/** Reading a page can require a debugger attachment. Wait for actual input,
 * navigation or debugging before borrowing it, once per attachment. */
export function groupOnControl(record: AttachedTabRecord): Promise<void> | undefined {
  if (!bgState.config.groupTabs || bgState.config.groupExistingTabs !== true ||
      record.noGroup || record.detaching || managedTabs.has(record.tabId) || manuallyMovedTabs.has(record.tabId)) return
  return record.controlGrouping ??= groupNewTab(record.tabId, { attachment: record, restoreIndex: true })
}

/** Groups an ungrouped AI-controlled tab (newly opened, popup, or newly attached existing tab). */
export async function groupNewTab(
  tabId: number,
  options: { title?: string; color?: TabGroupColor; groupTask?: string; attachment?: AttachedTabRecord; restoreIndex?: boolean } = {},
): Promise<void> {
  if (!bgState.config.groupTabs || !chrome.tabGroups?.query) return
  const initial = await chrome.tabs.get(tabId).catch(() => null)
  if (!initial || initial.pinned) return
  const { windowId } = initial
  const requested = options.title?.trim() || DEFAULT_TAB_GROUP_TITLE
  const groupTask = options.groupTask ?? options.attachment?.groupTask
  rememberTabTask(tabId, groupTask, options.attachment?.groupTaskLabel, initial.title)
  const automatic = requested === DEFAULT_TAB_GROUP_TITLE
  const canGroup = () => bgState.config.groupTabs && !bgState.config.paused &&
    (!automatic || !manuallyMovedTabs.has(tabId)) &&
    (!automatic || !options.restoreIndex || bgState.config.groupExistingTabs === true) &&
    (!options.attachment || (!options.attachment.noGroup && !options.attachment.detaching &&
      bgState.attachedTabs.get(tabId) === options.attachment))

  if (initial.groupId >= 0) {
    const title = requested
    const currentSaved = managedTabs.get(tabId)
    // Upgrade a tab currently sitting in our unmodified default `browserpilot` group
    // when a follow-up command supplies an explicit named task group.
    if (
      currentSaved &&
      (currentSaved.slot || currentSaved.title === DEFAULT_TAB_GROUP_TITLE) &&
      currentSaved.id === initial.groupId &&
      currentSaved.windowId === windowId &&
      !automatic && currentSaved.title !== title
    ) {
      await inWindow(windowId, async () => {
        const saved = managedTabs.get(tabId)
        if (!saved || (!saved.slot && saved.title !== DEFAULT_TAB_GROUP_TITLE) || saved.windowId !== windowId) return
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

        // This transition is ours. Do not mark it as a user opt-out.
        managedTabs.delete(tabId)
        const id = await chrome.tabs.group({ createProperties: { windowId }, tabIds: [tabId] })
          .catch(error => { managedTabs.set(tabId, saved); throw error })
        try {
          await chrome.tabGroups.update(id, { title, color })
        } catch {
          const group = await chrome.tabGroups.get(id).catch(() => null)
          if (group && !group.title && (await chrome.tabs.get(tabId)).groupId === id) {
            await chrome.tabs.group({ groupId: saved.id, tabIds: [tabId] })
              .then(() => managedTabs.set(tabId, saved), () => chrome.tabs.ungroup(tabId))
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

    // Never lose a borrowed tab's original position on a repeated attach.
    if (currentSaved || options.restoreIndex) return
    // An AI popup may already have inherited its opener's group.
    const inherited = Array.from(managedTabs.values()).find(
      (saved) => saved.id === initial.groupId && saved.windowId === windowId &&
        (saved.title === title || (automatic && saved.slot)),
    )
    if (!inherited) return
    const group = await chrome.tabGroups.get(initial.groupId).catch(() => null)
    if (group && matches(group, inherited)) {
      const { id, windowId: gw, title: gt, color: gc } = inherited
      managedTabs.set(tabId, { id, windowId: gw, title: gt, color: gc, slot: inherited.slot,
        groupTask: groupTask ?? inherited.groupTask })
      await persist()
    }
    return
  }

  await inWindow(windowId, async () => {
    const groups = await chrome.tabGroups.query({ windowId })
    const planned = automatic ? automaticGroup(groups, tabId, groupTask) : undefined
    const title = planned?.title ?? requested
    const sameName = groups.filter(group => group.title === title)
    const known = planned ? planned.group : sameName.find(group => Array.from(managedTabs.values()).some(saved => matches(group, saved)))
    // A same-named manual or restored Chrome group is not ours to use. Avoid
    // creating an indistinguishable duplicate and leave this tab ungrouped.
    if (!known && sameName.length) return
    const layout = options.restoreIndex ? await chrome.tabs.query({ windowId }) : undefined
    const tab = layout ? layout.find(t => t.id === tabId) : await chrome.tabs.get(tabId)
    if (!canGroup() || !tab || tab.pinned || tab.groupId >= 0 || tab.windowId !== windowId) return
    const originIndex = layout ? originalIndex(layout, tab.index) : undefined
    const preferred = planned && options.color === colorForGroupName(DEFAULT_TAB_GROUP_TITLE) ? undefined : options.color
    const color = known?.color ?? preferred ?? planned?.color ?? colorForGroupName(title)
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
      ...(planned && { slot: planned.slot, groupTask }),
      ...(originIndex !== undefined ? { originIndex } : {}),
    }
    const [current, group] = await Promise.all([chrome.tabs.get(tabId), chrome.tabGroups.get(id)])
    if (current.groupId !== id || !matches(group, membership)) return
    if (!canGroup()) {
      await chrome.tabs.ungroup(tabId)
      return
    }
    managedTabs.set(tabId, membership)
    const task = tabTasks.get(tabId)
    if (planned && task?.scope && task.label !== title) updateTaskTitles(task.scope, task.label)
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

/** Only borrowed tabs have a return position. AI-created tabs keep their
 * membership after the debugger is released, including across worker restarts. */
export async function releaseBorrowedTab(tabId: number): Promise<void> {
  if (managedTabs.get(tabId)?.originIndex !== undefined) await ungroupTabIfManaged(tabId)
}

export async function ungroupTabIfManaged(tabId: number): Promise<void> {
  const saved = managedTabs.get(tabId)
  if (!saved) return
  await inWindow(saved.windowId, async () => {
    if (managedTabs.get(tabId) !== saved) return
    const [tab, group] = await Promise.all([chrome.tabs.get(tabId), chrome.tabGroups.get(saved.id)])
    if (managedTabs.get(tabId) !== saved || bgState.attachedTabs.has(tabId)) return
    if (tab.pinned || tab.groupId !== saved.id || tab.windowId !== saved.windowId || !matches(group, saved)) {
      respectManualMove(tabId)
      return
    }
    // Drop ownership before Chrome emits our own group-change events.
    managedTabs.delete(tabId)
    try {
      await chrome.tabs.ungroup(tabId)
    } catch {
      // Chrome can reject edits during a drag. Keep the return position for
      // another release or worker recovery only while ownership still matches.
      const current = await chrome.tabs.get(tabId).catch(() => null)
      if (current && current.groupId === saved.id && current.windowId === saved.windowId && !current.pinned) managedTabs.set(tabId, saved)
      else if (current) manuallyMovedTabs.add(tabId)
      await persist()
      return
    }
    await persist()
    if (saved.originIndex !== undefined && typeof chrome.tabs.move === 'function') {
      try {
        const windowTabs = (await chrome.tabs.query({ windowId: saved.windowId })).filter(
          (t) => t.windowId === saved.windowId,
        )
        const safeIndex = computeSafeRestoreIndex(windowTabs, tabId, saved.originIndex, borrowedPositions(windowTabs))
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
