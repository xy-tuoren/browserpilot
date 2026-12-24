import { isRestrictedUrl } from '@browserpilot/protocol'
import { displayLabel } from '../page-label.js'

export type PlanTab = Pick<chrome.tabs.Tab, 'id' | 'windowId' | 'groupId' | 'pinned' | 'title' | 'url' | 'pendingUrl'>
interface PlannedGroup {
  host: string
  pages: { id: number; title: string; url: string }[]
}
export type GroupPlan = { windowId: number; groups: PlannedGroup[] }

/** Local, explicit grouping in the window containing this side panel.
 * No daemon or agent call, and no merging with existing (including AI) groups. */
export function planGroups(windowId: number, tabs: PlanTab[]): GroupPlan {
  const groups = new Map<string, PlannedGroup>()
  for (const tab of tabs) {
    if (tab.windowId !== windowId || tab.id === undefined || tab.pinned || tab.groupId !== -1 ||
        tab.pendingUrl || !tab.url || isRestrictedUrl(tab.url)) continue
    try {
      const url = new URL(tab.url)
      if (url.protocol !== 'https:' && url.protocol !== 'http:') continue
      const host = url.host
      const group = groups.get(host) || { host, pages: [] }
      group.pages.push({ id: tab.id, url: tab.url, title: displayLabel(tab.title) || host })
      groups.set(host, group)
    } catch { /* A loading or inaccessible page is never eligible. */ }
  }
  return { windowId, groups: Array.from(groups.values()).filter(group => group.pages.length > 1) }
}

export async function reviewWindow(): Promise<GroupPlan> {
  const current = await chrome.windows.getCurrent()
  if (current.id === undefined || !current.focused) throw new Error('Window changed')
  return planGroups(current.id, await chrome.tabs.query({ windowId: current.id }))
}

export async function applyPlan(plan: GroupPlan) {
  const changes: { id: number; title: string; color: string; tabIds: number[] }[] = []
  const pending = [...plan.groups]
  try {
    while (pending.length) {
      // Check all remaining pages, including location, pin and group membership,
      // again after each asynchronous operation. Never regroup a moved tab.
      const fresh = await reviewWindow()
      if (fresh.windowId !== plan.windowId || JSON.stringify(fresh.groups) !== JSON.stringify(pending)) break
      const group = pending[0]
      const tabIds = group.pages.map(page => page.id)
      const id = await chrome.tabs.group({ tabIds: tabIds as [number, ...number[]], createProperties: { windowId: plan.windowId } })
      const change = { id, title: '', color: '', tabIds }
      changes.push(change)
      const updated = await chrome.tabGroups.update(id, { title: group.host })
      change.title = group.host
      change.color = updated?.color || ''
      pending.shift()
    }
  } catch { /* Report partial success. Never retry a mutating call. */ }
  return { changes, complete: !pending.length }
}

export async function undoPlan(windowId: number, changes: Awaited<ReturnType<typeof applyPlan>>['changes']) {
  let undone = 0
  for (const { id, title, color, tabIds } of changes) {
    try {
      const group = await chrome.tabGroups.get(id)
      const current = await chrome.windows.getCurrent()
      if (!current.focused || current.id !== windowId || group.windowId !== windowId ||
          (group.title || '') !== title || group.color !== color || group.collapsed) continue
      const tabs = await chrome.tabs.query({ groupId: id })
      if (tabs.length !== tabIds.length || tabs.some(t => t.pinned || t.windowId !== windowId || t.id === undefined || !tabIds.includes(t.id))) continue
      await chrome.tabs.ungroup(tabIds as [number, ...number[]])
      undone++
    } catch { /* Removed or changed groups belong to the user. */ }
  }
  return undone
}
