import {
  CDP_PROTOCOL_VERSION,
  isRestrictedUrl,
  isUrlAllowedByDomainRules,
} from '@browserpilot/protocol'
import { releaseBorrowedTab, rememberTabTask, restoreManagedTabs } from './tab-groups.js'
import { sendEvent } from './bridge.js'
import { interruptTasks, pendingApprovals, recentTasks } from './task-history.js'
import {
  bgState,
  broadcastUiUpdate,
  getSingleTabInfo,
  logActivity,
  pushControlBanner,
  STORAGE_ATTACHED_KEY,
  updateBadge,
  type AttachedTabRecord,
} from './state.js'

interface PersistedAttachedTab {
  tabId: number
  attachedAt: number
  noGroup?: boolean
  groupTask?: string
  groupTaskLabel?: string
  openSession?: string | null
  lastPinnedVar?: string
}

export function assertUrlAllowed(url: string): void {
  if (isRestrictedUrl(url)) {
    throw new Error(`Cannot attach chrome.debugger to restricted URL: ${url}`)
  }
  if (/^https?:\/\//i.test(url) && !isUrlAllowedByDomainRules(url, bgState.config.domainRules)) {
    throw new Error(`Domain blocked by BrowserPilot domain rules: ${url}`)
  }
}

export async function assertTabAllowed(tabId: number): Promise<void> {
  const rules = bgState.config.domainRules
  if (rules.blockedDomains.length === 0 && rules.allowedDomains.length === 0) return
  const tab = await chrome.tabs.get(tabId)
  assertUrlAllowed(tab.url || '')
  // A navigation may already be in progress while Chrome still reports the old URL.
  if (tab.pendingUrl) assertUrlAllowed(tab.pendingUrl)
}

export async function detachDisallowedTabs(): Promise<void> {
  await Promise.all(Array.from(bgState.attachedTabs.keys()).map(async (tabId) => {
    try {
      await assertTabAllowed(tabId)
    } catch {
      await detachTab(tabId)
    }
  }))
}

// Reservations belong to the tab, even while detached. Only the visible
// number lives on an attachment, so a single controlled page stays uncluttered.
const PAGE_MARKS_KEY = 'browserpilot_page_marks_v1'
const pageMarks = new Map<number, string>()

export async function forgetPageMark(tabId: number): Promise<void> {
  if (pageMarks.delete(tabId)) {
    await chrome.storage?.session?.set({ [PAGE_MARKS_KEY]: [...pageMarks] }).catch(() => {})
  }
}

async function restorePageMarks(entries: unknown): Promise<void> {
  if (!Array.isArray(entries) || !entries.length) return
  // A tab may close while the worker is asleep. A reserved number never
  // authorizes an attachment, even if the tab is still open.
  const open = new Set((await chrome.tabs.query({})).map(tab => tab.id))
  const used = new Set(pageMarks.values())
  for (const entry of entries) {
    if (!Array.isArray(entry)) continue
    const [tabId, mark] = entry
    if (!Number.isInteger(tabId) || !open.has(tabId) || pageMarks.has(tabId) || typeof mark !== 'string' ||
        !/^(?:0[1-9]|[1-9]\d+)$/.test(mark) || used.has(mark)) continue
    pageMarks.set(tabId, mark)
    used.add(mark)
  }
}

/** A short page number links the floating control to the task list. Never
 * send group names, prompts, Chrome tab IDs or session keys to the page. */
export async function syncAttachedTabs(): Promise<void> {
  const active = [...bgState.attachedTabs.values()]
  const visible = active.length > 1
  const used = new Set(pageMarks.values())
  let next = 1
  for (const record of active) {
    let mark = visible ? pageMarks.get(record.tabId) : undefined
    if (visible && !mark) {
      do { mark = String(next++).padStart(2, '0') } while (used.has(mark))
      pageMarks.set(record.tabId, mark)
      used.add(mark)
    }
    if (record.pageMark === mark) continue
    record.pageMark = mark
    // Only change the marker. Re-sending a full banner would erase the
    // in-flight action or step count on a sibling page.
    void chrome.tabs.sendMessage(record.tabId, { type: 'browserpilot:page-mark', mark }).catch(() => {})
  }
  if (!chrome.storage?.session) return
  try {
    const entries: PersistedAttachedTab[] = active.map((r) => ({
      tabId: r.tabId,
      attachedAt: r.attachedAt,
      noGroup: r.noGroup,
      groupTask: r.groupTask,
      groupTaskLabel: r.groupTaskLabel,
      openSession: r.openSession,
      lastPinnedVar: r.lastPinnedVar,
    }))
    await chrome.storage.session.set({ [STORAGE_ATTACHED_KEY]: entries, [PAGE_MARKS_KEY]: [...pageMarks] })
  } catch {
    // Best-effort session storage persistence
  }
}

/**
 * Removes third-party chrome-extension:// iframes before attaching chrome.debugger
 * so password managers do not trigger Chromium's cross-extension attach error.
 */
async function removeForeignExtensionIframes(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (selfOrigin: string) => {
        for (const iframe of Array.from(document.querySelectorAll('iframe'))) {
          const src = iframe.getAttribute('src') || ''
          if (src.startsWith('chrome-extension://') && !src.startsWith(selfOrigin)) {
            iframe.remove()
          }
        }
      },
      args: [chrome.runtime.getURL('')],
    })
  } catch {
    // Expected on blank or restricted pages
  }
}

/**
 * Rebuilds `attachedTabs` after MV3 Service Worker sleep/wake cycles by reconciling
 * `chrome.storage.session` metadata and `chrome.debugger.getTargets()`, verifying
 * actual ownership via `chrome.debugger.sendCommand` so tabs owned by Chrome DevTools
 * or another extension are never misattributed to BrowserPilot.
 */
export async function restoreAttachedTabsOnBoot(): Promise<void> {
  await restoreManagedTabs().catch(() => {})
  if (typeof chrome.debugger?.getTargets !== 'function') return
  try {
    const savedByTabId = new Map<number, PersistedAttachedTab>()
    if (chrome.storage?.session) {
      const stored: Record<string, unknown> = await chrome.storage.session.get([STORAGE_ATTACHED_KEY, PAGE_MARKS_KEY]).catch(() => ({}))
      await restorePageMarks(stored[PAGE_MARKS_KEY]).catch(() => {})
      const list = stored[STORAGE_ATTACHED_KEY]
      if (Array.isArray(list)) {
        for (const item of list as PersistedAttachedTab[]) {
          if (typeof item?.tabId === 'number') {
            savedByTabId.set(item.tabId, item)
          }
        }
      }
    }

    const targets = await chrome.debugger.getTargets()
    for (const t of targets) {
      if (!t.attached || t.tabId === undefined || bgState.attachedTabs.has(t.tabId)) continue
      const saved = savedByTabId.get(t.tabId)
      const tab = await chrome.tabs.get(t.tabId).catch(() => null)
      if (!tab) continue
      // A tab can close or lose its debugger while the metadata is being read.
      // Verify ownership immediately before publishing the restored record.
      const ownedByUs = await chrome.debugger
        .sendCommand({ tabId: t.tabId }, 'Target.getTargetInfo')
        .then(() => true, () => false)
      if (!ownedByUs) continue

      bgState.attachedTabs.set(t.tabId, {
        tabId: t.tabId,
        attachedAt: saved?.attachedAt ?? Date.now(),
        restoredAt: Date.now(),
        lastCommandAt: 0,
        noGroup: saved?.noGroup,
        groupTask: saved?.groupTask,
        groupTaskLabel: saved?.groupTaskLabel,
        openSession: saved?.openSession,
        lastPinnedVar: saved?.lastPinnedVar,
        childSessions: new Map(),
        needsChildTargetRecovery: true,
      })
    }

    // A debugger can be detached while the worker is asleep. Reconcile only
    // after ownership checks, and leave all AI-created tabs in their groups.
    for (const [tabId, saved] of [...bgState.managedTabs].reverse()) {
      if (saved.originIndex !== undefined && !bgState.attachedTabs.has(tabId)) await releaseBorrowedTab(tabId)
    }
    await detachDisallowedTabs()
    await syncAttachedTabs()
  } catch {
    // Best-effort SW state restoration
  }
}

function setChildAutoAttach(tabId: number, autoAttach: boolean): Promise<unknown> {
  return chrome.debugger.sendCommand({ tabId }, 'Target.setAutoAttach', {
    autoAttach,
    waitForDebuggerOnStart: false,
    flatten: true,
  })
}

export function assertCurrentAttachment(record: AttachedTabRecord): void {
  if (record.detaching || bgState.attachedTabs.get(record.tabId) !== record) {
    throw new Error(`Tab ${record.tabId} detached while attaching`)
  }
  if (bgState.config.paused) throw new Error('BrowserPilot is paused by user in the extension popup.')
}

async function resumeAttachedTab(record: AttachedTabRecord): Promise<AttachedTabRecord> {
  const { tabId } = record
  await assertTabAllowed(tabId)
  assertCurrentAttachment(record)
  if (record.needsChildTargetRecovery) {
    // Chrome keeps the root debugger across a worker restart. Re-enabling an already
    // enabled auto-attach does not replay its children. Renew only the child sessions.
    await setChildAutoAttach(tabId, false)
    record.childSessions.clear()
    await assertTabAllowed(tabId)
    assertCurrentAttachment(record)
    await setChildAutoAttach(tabId, true)
    await assertTabAllowed(tabId)
    assertCurrentAttachment(record)
    record.needsChildTargetRecovery = false
  }

  record.lastCommandAt = Date.now()
  return record
}

function matchesIdlePage(tab: chrome.tabs.Tab, url: string): boolean {
  return tab.url === url && !tab.pendingUrl && tab.status === 'complete' && !tab.pinned && !tab.discarded
}

/** Borrow an idle page, or continue an earlier open from this session.
 * Never navigate a tab, drop its draft or use a partial match (including a different view). */
export async function reuseIdlePage(rawUrl: string, active: boolean, session: string | null, groupTask?: string, groupTaskLabel?: string) {
  if (!/^https?:\/\//i.test(rawUrl)) return
  const url = new URL(rawUrl)
  if (url.username || url.password) return
  await bgState.workerReady
  assertUrlAllowed(url.href)
  const pages = (await chrome.tabs.query({ currentWindow: true }))
    .filter((tab): tab is chrome.tabs.Tab & { id: number } => tab.id !== undefined && matchesIdlePage(tab, url.href))
  if (!pages.length) return
  const targets = await chrome.debugger.getTargets()
  const running = recentTasks().filter(task => task.status === 'running')
  const approvals = pendingApprovals()
  const available = pages.filter(({ id }) => {
    if (bgState.inFlightAttaches.has(id) || bgState.takenOverTabs.has(id) || running.some(task => task.tabId === id)) return false
    const owner = bgState.tabTasks.get(id)?.scope ?? bgState.managedTabs.get(id)?.groupTask
    if (owner !== undefined && owner !== (groupTask ?? '')) return false
    const rec = bgState.attachedTabs.get(id)
    if (rec) return rec.openSession === session && rec.groupTask === groupTask && canAutoReleaseTab(id, rec)
    return !(bgState.codegen.active && bgState.codegen.tabId === id) && !approvals.some(p => p.tabId === id) &&
      !targets.some(t => t.tabId === id && t.attached)
  })
  if (!available.length) return
  const prior = available.filter(t => bgState.attachedTabs.has(t.id))
  // Prefer a released page from this task to another unclaimed duplicate.
  const owned = available.filter(t => bgState.tabTasks.has(t.id) || bgState.managedTabs.has(t.id))
  const candidates = prior.length ? prior : owned.length ? owned : available
  const match = candidates.find(t => t.active) ?? (candidates.length === 1 ? candidates[0] : undefined)
  if (!match) {
    throw new Error('Multiple idle tabs match this URL. Select a tabId from browser_tabs or request a new copy with reuse:false (--new).')
  }
  const tabId = match.id
  const previous = bgState.attachedTabs.get(tabId)
  const record = previous ? await resumeAttachedTab(previous)
    : await ensureAttached(tabId, { openSession: session, groupTask, groupTaskLabel, reuse: { url: url.href, windowId: match.windowId } })
  try {
    if (active && !match.active) await chrome.tabs.update(tabId, { active: true })
    const current = await getSingleTabInfo(tabId)
    assertCurrentAttachment(record)
    if (!current || current.url !== url.href || current.windowId !== match.windowId || current.controlStatus !== 'ready') {
      throw new Error('The existing tab changed during attachment. Check the tab list before continuing.')
    }
    return { ...current, reused: true }
  } catch (error) {
    if (!previous && bgState.attachedTabs.get(tabId) === record) await detachTab(tabId)
    throw error
  }
}

export async function ensureAttached(
  tabId: number,
  options?: { noGroup?: boolean; groupTask?: string; groupTaskLabel?: string; openSession?: string | null; reuse?: { url: string; windowId: number } },
): Promise<AttachedTabRecord> {
  await bgState.workerReady
  if (bgState.config.paused) {
    throw new Error('BrowserPilot is paused by user in the extension popup.')
  }
  const inflight = bgState.inFlightAttaches.get(tabId)
  if (options?.reuse && (inflight || bgState.attachedTabs.has(tabId) || bgState.takenOverTabs.has(tabId))) {
    throw new Error('The matching tab is now in use. Check the tab list before continuing.')
  }
  if (inflight) return inflight

  const existing = bgState.attachedTabs.get(tabId)
  if (existing && !existing.needsChildTargetRecovery) return resumeAttachedTab(existing)

  const task = (async (): Promise<AttachedTabRecord> => {
    if (existing) return resumeAttachedTab(existing)
    const tab = await chrome.tabs.get(tabId)
    const url = tab.url || tab.pendingUrl || ''
    assertUrlAllowed(url)
    if (tab.pendingUrl) assertUrlAllowed(tab.pendingUrl)

    if (options?.reuse) {
      if (tab.windowId !== options.reuse.windowId || !matchesIdlePage(tab, options.reuse.url)) {
        throw new Error('The existing tab changed before attachment. Check the tab list before continuing.')
      }
    } else {
      await removeForeignExtensionIframes(tabId)
    }

    try {
      await chrome.debugger.attach({ tabId }, CDP_PROTOCOL_VERSION)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/another debugger is already attached/i.test(msg)) {
        throw new Error(
          `Another debugger (Chrome DevTools or another extension such as Playwriter) is already attached to tab #${tabId}. Close DevTools / detach the other extension on that tab, or open a new tab.`,
        )
      }
      if (!/already attached/i.test(msg)) {
        throw err
      }
    }

    const now = Date.now()
    const rec: AttachedTabRecord = {
      tabId,
      attachedAt: now,
      lastCommandAt: now,
      noGroup: options?.noGroup,
      groupTask: options?.groupTask,
      groupTaskLabel: options?.groupTaskLabel,
      openSession: options?.openSession,
      childSessions: new Map(),
    }
    bgState.takenOverTabs.delete(tabId)
    bgState.attachedTabs.set(tabId, rec)

    // Config or navigation can change while debugger.attach is pending.
    try {
      await assertTabAllowed(tabId)
    } catch (err) {
      await detachTab(tabId)
      throw err
    }

    if (rec.groupTask || options?.openSession !== undefined) {
      rememberTabTask(tabId, rec.groupTask, rec.groupTaskLabel, tab.title)
    }
    await setChildAutoAttach(tabId, true).catch(() => {})

    await syncAttachedTabs()
    if (rec.detaching || bgState.attachedTabs.get(tabId) !== rec) throw new Error(`Tab ${tabId} detached while attaching`)
    scheduleIdleReleaseSweep()
    updateBadge()
    broadcastUiUpdate()
    pushControlBanner(tabId, { active: true, status: 'Active' })
    sendEvent('tab.attached', { tabId, url, title: tab.title || '' })
    logActivity('tab.attach', 'ok', `${tab.title || url || `Tab #${tabId}`}`, tabId)
    return rec
  })()

  bgState.inFlightAttaches.set(tabId, task)
  try {
    return await task
  } finally {
    bgState.inFlightAttaches.delete(tabId)
  }
}

export const IDLE_AUTO_RELEASE_MS = 45_000
const IDLE_SWEEP_INTERVAL_MS = 15_000
let idleSweepTimer: ReturnType<typeof setTimeout> | null = null

function canAutoReleaseTab(tabId: number, rec: AttachedTabRecord): boolean {
  if (rec.detaching) return false
  if ((rec.activeCommands ?? 0) > 0) return false
  if (rec.handoffActive) return false
  if (bgState.codegen.active && bgState.codegen.tabId === tabId) return false
  if (pendingApprovals().some((item) => item.tabId === tabId)) return false
  return true
}

export function scheduleIdleReleaseSweep(): void {
  if (bgState.attachedTabs.size === 0 || bgState.config.autoRelease === false) {
    if (idleSweepTimer) {
      clearTimeout(idleSweepTimer)
      idleSweepTimer = null
    }
    return
  }
  if (idleSweepTimer) return
  idleSweepTimer = setTimeout(() => {
    idleSweepTimer = null
    void releaseIdleTabs().finally(() => {
      if (bgState.attachedTabs.size > 0) scheduleIdleReleaseSweep()
    })
  }, IDLE_SWEEP_INTERVAL_MS)
  ;(idleSweepTimer as { unref?: () => void }).unref?.()
}

/** Releases attached tabs that have had no commands or active handoff/approval for `idleMs`. */
export async function releaseIdleTabs(idleMs = IDLE_AUTO_RELEASE_MS): Promise<number[]> {
  if (bgState.config.autoRelease === false || bgState.config.paused) return []
  const now = Date.now()
  const released: number[] = []
  for (const [tabId, rec] of Array.from(bgState.attachedTabs.entries())) {
    if (!canAutoReleaseTab(tabId, rec)) continue
    const lastActiveAt = Math.max(rec.lastCommandAt || 0, rec.restoredAt || 0, rec.attachedAt || 0)
    if (now - lastActiveAt < idleMs) continue
    await detachTab(tabId)
    released.push(tabId)
  }
  if (bgState.attachedTabs.size === 0 && idleSweepTimer) {
    clearTimeout(idleSweepTimer)
    idleSweepTimer = null
  }
  return released
}

/** Releases specific tabs immediately after a Side Panel chat turn or shortcut run completes. */
export async function autoReleaseTabs(tabIds: number[], requestedAt?: number): Promise<number[]> {
  if (bgState.config.autoRelease === false || bgState.config.paused) return []
  const unique = Array.from(new Set(tabIds.filter((id) => Number.isInteger(id) && id >= 0)))
  const released: number[] = []
  for (const tabId of unique) {
    const rec = bgState.attachedTabs.get(tabId)
    if (!rec || !canAutoReleaseTab(tabId, rec)) continue
    if (requestedAt && (rec.lastCommandAt > requestedAt || rec.attachedAt > requestedAt)) continue
    await detachTab(tabId)
    released.push(tabId)
  }
  return released
}

export async function detachTab(tabId: number, options?: { userTakeover?: boolean }): Promise<void> {
  const rec = bgState.attachedTabs.get(tabId)
  if (!rec) return
  // Keep the record until Chrome acknowledges the detach. This also blocks incoming
  // commands from auto-attaching a second debugger during an in-page takeover.
  try {
    rec.detaching ??= chrome.debugger.detach({ tabId })
    await rec.detaching
  } catch (error) {
    delete rec.detaching
    if (options?.userTakeover && bgState.attachedTabs.get(tabId) === rec) throw error
  }
  // onDetach or a concurrent detach may already have cleaned up this attachment.
  if (bgState.attachedTabs.get(tabId) !== rec) return
  if (options?.userTakeover) bgState.takenOverTabs.add(tabId)
  bgState.attachedTabs.delete(tabId)
  void interruptTasks(tabId)
  void syncAttachedTabs()
  pushControlBanner(tabId, { active: false })
  updateBadge()
  broadcastUiUpdate()
  sendEvent('tab.detached', { tabId, reason: options?.userTakeover ? 'user_takeover' : 'requested' })
  logActivity('tab.detach', 'info', `Detached tab #${tabId}`, tabId)
  await releaseBorrowedTab(tabId)
}
