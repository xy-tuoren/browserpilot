import {
  CDP_PROTOCOL_VERSION,
  isRestrictedUrl,
  isUrlAllowedByDomainRules,
} from '@browserpilot/protocol'
import { restoreManagedTabs, ungroupTabIfManaged } from './tab-groups.js'
import { sendEvent } from './bridge.js'
import { interruptTasks, pendingApprovals } from './task-history.js'
import {
  bgState,
  broadcastUiUpdate,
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

/**
 * Persists lightweight attached-tab metadata to `chrome.storage.session` so MV3
 * Service Worker restarts preserve popup preferences and pinned state without
 * accidentally claiming tabs owned by Chrome DevTools or another extension.
 */
export async function persistAttachedTabs(): Promise<void> {
  if (!chrome.storage?.session) return
  try {
    const entries: PersistedAttachedTab[] = Array.from(bgState.attachedTabs.values()).map((r) => ({
      tabId: r.tabId,
      attachedAt: r.attachedAt,
      noGroup: r.noGroup,
      lastPinnedVar: r.lastPinnedVar,
    }))
    await chrome.storage.session.set({ [STORAGE_ATTACHED_KEY]: entries })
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
      const stored = await chrome.storage.session.get(STORAGE_ATTACHED_KEY).catch(() => ({}))
      const list = (stored as Record<string, unknown>)[STORAGE_ATTACHED_KEY]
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
        lastPinnedVar: saved?.lastPinnedVar,
        childSessions: new Map(),
        needsChildTargetRecovery: true,
      })
    }

    await detachDisallowedTabs()
    await persistAttachedTabs()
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

export async function ensureAttached(
  tabId: number,
  options?: { noGroup?: boolean },
): Promise<AttachedTabRecord> {
  await bgState.workerReady
  if (bgState.config.paused) {
    throw new Error('BrowserPilot is paused by user in the extension popup.')
  }
  const inflight = bgState.inFlightAttaches.get(tabId)
  if (inflight) return inflight

  const existing = bgState.attachedTabs.get(tabId)
  if (existing && !existing.needsChildTargetRecovery) return resumeAttachedTab(existing)

  const task = (async (): Promise<AttachedTabRecord> => {
    if (existing) return resumeAttachedTab(existing)
    const tab = await chrome.tabs.get(tabId)
    const url = tab.url || tab.pendingUrl || ''
    assertUrlAllowed(url)
    if (tab.pendingUrl) assertUrlAllowed(tab.pendingUrl)

    await removeForeignExtensionIframes(tabId)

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

    await setChildAutoAttach(tabId, true).catch(() => {})

    await persistAttachedTabs()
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
  void persistAttachedTabs()
  pushControlBanner(tabId, { active: false })
  updateBadge()
  broadcastUiUpdate()
  sendEvent('tab.detached', { tabId, reason: options?.userTakeover ? 'user_takeover' : 'requested' })
  logActivity('tab.detach', 'info', `Detached tab #${tabId}`, tabId)
  await ungroupTabIfManaged(tabId)
}
