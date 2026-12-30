import {
  compressRecordedSteps,
  isRestrictedUrl,
  type ExtensionConfig,
  type RecordedStep,
} from '@browserpilot/protocol'
import {
  connectBridge,
  detectBrowserBrand,
  disconnectTransport,
  forwardDebuggerEvent,
  resetBridgeBackoff,
  scheduleConnect,
  sendEvent,
  sendToBridge,
  setBridgeRpcExecutor,
} from './bg/bridge.js'
import { executeBridgeMethod, sendTabMessageEnsureInjected } from './bg/rpc.js'
import { normalizeDomainPattern, setSiteAccess } from './site-rules.js'
import { clearTasks, interruptTasks, restoreTasks, saveTask } from './bg/task-history.js'
import {
  bgState,
  broadcastBannerToAttachedTabs,
  broadcastUiUpdate,
  CONTEXT_MENU_PIN_ID,
  getContextMenuPinTitle,
  getExtensionState,
  KEEPALIVE_ALARM,
  loadConfig,
  logActivity,
  pushControlBanner,
  controlPreferences,
  registerStateHooks,
  saveConfig,
  updateBadge,
} from './bg/state.js'
import {
  assertUrlAllowed,
  autoReleaseTabs,
  detachDisallowedTabs,
  detachTab,
  ensureAttached,
  forgetPageMark,
  syncAttachedTabs,
  releaseIdleTabs,
  restoreAttachedTabsOnBoot,
  scheduleIdleReleaseSweep,
} from './bg/tabs.js'
import {
  checkManagedGroup,
  forgetManagedTab,
  groupNewTab,
  rememberTabTask,
  respectManualMove,
  ungroupInheritedManagedGroup,
  releaseBorrowedTab,
} from './bg/tab-groups.js'

// Wire state hooks and RPC executor (zero circular runtime dependencies)
registerStateHooks({
  emitEvent: sendEvent,
  onTransportConfigChanged: () => {
    disconnectTransport()
    scheduleConnect(100)
  },
  onDomainRulesChanged: detachDisallowedTabs,
})
setBridgeRpcExecutor(executeBridgeMethod)

/** A restricted or inaccessible active tab never authorizes using a different page. */
async function resolveTargetContentTab(): Promise<chrome.tabs.Tab | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => [])
  if (tab?.id === undefined || !tab.url || isRestrictedUrl(tab.url) || isRestrictedUrl(tab.pendingUrl)) return undefined
  return tab
}

// ============================================================================
// Chrome Event Listeners (CDP events, Detach, Popups, Context Menu, Downloads, UI IPC)
// ============================================================================

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId
  if (tabId === undefined) return
  const p = (params as Record<string, unknown>) ?? {}

  if (method === 'Runtime.consoleAPICalled' && p.type === 'error') {
    const args = (p.args as Array<{ value?: unknown; description?: string }> | undefined) ?? []
    const text = args.map((a) => (a.value !== undefined ? String(a.value) : a.description || '')).join(' ').slice(0, 300)
    bgState.recentErrors.push({ timestamp: Date.now(), tabId, text })
    if (bgState.recentErrors.length > 100) bgState.recentErrors.splice(0, bgState.recentErrors.length - 100)
    broadcastUiUpdate()
  } else if (method === 'Runtime.exceptionThrown') {
    const d = (p.exceptionDetails ?? {}) as { text?: string; url?: string; exception?: { description?: string } }
    bgState.recentErrors.push({
      timestamp: Date.now(),
      tabId,
      text: (d.exception?.description || d.text || 'Uncaught exception').slice(0, 300),
      url: d.url,
    })
    if (bgState.recentErrors.length > 100) bgState.recentErrors.splice(0, bgState.recentErrors.length - 100)
    broadcastUiUpdate()
  } else if (method === 'Network.requestWillBeSent') {
    const req = (p.request ?? {}) as { url?: string; method?: string }
    if (typeof p.requestId === 'string' && req.url) {
      bgState.pendingRequestsByTab.set(`${tabId}:${p.requestId}`, { url: req.url, method: req.method || 'GET' })
      if (bgState.pendingRequestsByTab.size > 500) {
        const firstKey = bgState.pendingRequestsByTab.keys().next().value
        if (firstKey) bgState.pendingRequestsByTab.delete(firstKey)
      }
    }
  } else if (method === 'Network.responseReceived') {
    const res = (p.response ?? {}) as { status?: number; url?: string }
    if (typeof res.status === 'number' && res.status >= 400) {
      const reqInfo = typeof p.requestId === 'string' ? bgState.pendingRequestsByTab.get(`${tabId}:${p.requestId}`) : undefined
      bgState.recentFailedRequests.push({
        timestamp: Date.now(),
        tabId,
        method: reqInfo?.method || 'GET',
        status: res.status,
        url: res.url || reqInfo?.url || '',
      })
      if (bgState.recentFailedRequests.length > 100) bgState.recentFailedRequests.splice(0, bgState.recentFailedRequests.length - 100)
      broadcastUiUpdate()
    }
  } else if (method === 'Network.loadingFailed') {
    const reqInfo = typeof p.requestId === 'string' ? bgState.pendingRequestsByTab.get(`${tabId}:${p.requestId}`) : undefined
    bgState.recentFailedRequests.push({
      timestamp: Date.now(),
      tabId,
      method: reqInfo?.method || 'GET',
      url: reqInfo?.url || '',
      errorText: String(p.errorText || 'Failed'),
    })
    if (bgState.recentFailedRequests.length > 100) bgState.recentFailedRequests.splice(0, bgState.recentFailedRequests.length - 100)
    broadcastUiUpdate()
  }

  forwardDebuggerEvent(source, method, p)
})

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId
  if (tabId === undefined) return
  bgState.attachedTabs.delete(tabId)
  void interruptTasks(tabId)
  void syncAttachedTabs()
  if (reason !== 'target_closed') {
    pushControlBanner(tabId, { active: false })
    void releaseBorrowedTab(tabId)
  }
  updateBadge()
  broadcastUiUpdate()
  sendEvent('tab.detached', { tabId, reason })
  logActivity('tab.detached', 'info', `Tab #${tabId} detached (${reason})`, tabId)
})

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id === undefined || bgState.transportMode === 'disconnected' || bgState.attachedTabs.size === 0) return
  sendEvent('tab.created', {
    tabId: tab.id,
    ...(tab.openerTabId !== undefined ? { openerTabId: tab.openerTabId } : {}),
    url: tab.url || tab.pendingUrl || '',
    title: tab.title || '',
  })
})

chrome.tabs.onRemoved.addListener((tabId) => {
  void forgetPageMark(tabId)
  forgetManagedTab(tabId)
  bgState.takenOverTabs.delete(tabId)
  if (bgState.attachedTabs.has(tabId)) {
    bgState.attachedTabs.delete(tabId)
    void interruptTasks(tabId)
    void syncAttachedTabs()
    updateBadge()
    broadcastUiUpdate()
  }
  if (bgState.codegen.active && bgState.codegen.tabId === tabId) {
    bgState.codegen.active = false
    bgState.codegen.assertMode = false
    broadcastUiUpdate()
  }
  sendEvent('tab.removed', { tabId })
})

// A user's changes take precedence over our original grouping decision.
chrome.tabs.onDetached.addListener(tabId => respectManualMove(tabId))
chrome.tabGroups?.onUpdated.addListener(group => {
  checkManagedGroup(group)
  if (bgState.attachedTabs.size) broadcastUiUpdate()
})
chrome.tabGroups?.onRemoved.addListener(group => checkManagedGroup(group, true))
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.pinned || (changeInfo.groupId !== undefined && changeInfo.groupId !== bgState.managedTabs.get(tabId)?.id)) {
    respectManualMove(tabId)
  }
  if (changeInfo.groupId !== undefined && bgState.attachedTabs.has(tabId)) broadcastUiUpdate()
  if (changeInfo.status === 'complete') {
    const task = bgState.tabTasks.get(tabId)
    if (task?.scope && !task.source && !bgState.manuallyMovedTabs.has(tabId)) {
      rememberTabTask(tabId, task.scope, undefined, tab.title)
      if (bgState.attachedTabs.has(tabId)) broadcastUiUpdate()
    }
  }
  if (changeInfo.title && bgState.attachedTabs.has(tabId)) updateBadge()
  if (changeInfo.url && bgState.attachedTabs.has(tabId)) {
    try {
      assertUrlAllowed(changeInfo.url)
    } catch {
      void detachTab(tabId)
    }
  }
  if (!bgState.codegen.active || bgState.codegen.tabId !== tabId) return
  if (changeInfo.url && !isRestrictedUrl(changeInfo.url) && changeInfo.url !== 'about:blank') {
    bgState.codegen.steps.push({
      timestamp: Date.now(),
      action: 'navigate',
      url: changeInfo.url,
    })
    broadcastUiUpdate()
  }
  if (changeInfo.status === 'complete' && tab.url && !isRestrictedUrl(tab.url)) {
    void chrome.tabs
      .sendMessage(tabId, {
        type: 'browserpilot:set-codegen',
        active: true,
        assertMode: bgState.codegen.assertMode,
      })
      .catch(() => {})
  }
})

const POPUP_AUTO_ATTACH_WINDOW_MS = 10_000
const POPUP_GROUP_GESTURE_MS = 1_500

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  const opener = bgState.attachedTabs.get(details.sourceTabId)
  if (!opener || opener.detaching || !bgState.config.autoAttach || bgState.config.paused) return
  // Only auto-attach popups/new tabs spawned while AI was actively commanding the opener tab
  // so manually clicking links later in an idle previously-attached tab never snowballs attaches.
  if (Date.now() - opener.lastCommandAt > POPUP_AUTO_ATTACH_WINDOW_MS) return
  // A snapshot or a background status poll is not a reason to group the
  // next link a human opens. Only a recent dispatched gesture qualifies.
  const fromAgent = Date.now() - (opener.lastInputAt ?? 0) <= POPUP_GROUP_GESTURE_MS
  const parentGroup = bgState.managedTabs.get(details.sourceTabId)
  void ensureAttached(details.tabId, {
    noGroup: opener.noGroup,
    groupTask: fromAgent ? opener.groupTask : undefined,
    groupTaskLabel: fromAgent ? opener.groupTaskLabel : undefined,
    openSession: fromAgent ? opener.openSession : undefined,
  })
    .then(async (attachment) => {
      if (fromAgent && !opener.noGroup) {
        await groupNewTab(details.tabId, {
          title: parentGroup?.slot ? undefined : parentGroup?.title, color: parentGroup?.color, attachment,
        })
      } else if (parentGroup) {
        // Chrome automatically inherits the opener's Tab Group for target=_blank links;
        // release manually opened human popups from the AI's managed group.
        await ungroupInheritedManagedGroup(details.tabId, parentGroup)
      }
      sendEvent('popup.opened', {
        openerTabId: details.sourceTabId,
        tabId: details.tabId,
        url: details.url,
      })
    })
    .catch(() => {})
})

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {})
  void loadConfig()
    .catch(() => {})
    .finally(() => {
      chrome.contextMenus.removeAll(() => {
        void chrome.runtime.lastError
        chrome.contextMenus.create(
          {
            id: CONTEXT_MENU_PIN_ID,
            title: getContextMenuPinTitle(bgState.config.language),
            contexts: ['all'],
          },
          () => {
            void chrome.runtime.lastError
          },
        )
      })
    })

  // Remove any orphaned #__browserpilot_ui_host capsules left in active loaded http(s) tabs before extension reload
  // without waking discarded Memory-Saver tabs or injecting full scripts into unrelated pages
  void chrome.tabs
    .query({ url: ['http://*/*', 'https://*/*'] })
    .then(async (tabs) => {
      for (const t of tabs) {
        if (t.id !== undefined && !t.discarded && t.status === 'complete' && !isRestrictedUrl(t.url)) {
          await chrome.scripting
            .executeScript({
              target: { tabId: t.id },
              func: () => {
                document.getElementById('__browserpilot_ui_host')?.remove()
              },
            })
            .catch(() => {})
        }
      }
      broadcastBannerToAttachedTabs()
    })
    .catch(() => {})
})

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_PIN_ID || !tab?.id) return
  const tabId = tab.id
  void (async () => {
    const lang = bgState.config.language === 'en' ? 'en' : 'zh'
    const resp = (await chrome.tabs
      .sendMessage(tabId, { type: 'browserpilot:pin-last-right-clicked', language: lang })
      .catch(async () => {
        await chrome.scripting.executeScript({ target: { tabId }, files: ['content-script.js'] }).catch(() => {})
        return (await chrome.tabs
          .sendMessage(tabId, { type: 'browserpilot:pin-last-right-clicked', language: lang })
          .catch(() => null)) as { globalVar?: string; selector?: string } | null
      })) as {
      globalVar?: string
      selector?: string
    } | null
    if (resp?.globalVar) {
      const rec = await ensureAttached(tabId).catch(() => null)
      if (rec) rec.lastPinnedVar = resp.globalVar
      bgState.lastPinnedElement = { tabId, selector: resp.selector, timestamp: Date.now() }
      logActivity('element.pin', 'ok', `${resp.globalVar} (${resp.selector ?? ''})`, tabId)
      sendEvent('element.pinned', { tabId, ...resp, url: tab.url })
    }
  })()
})

if (chrome.downloads?.onCreated) {
  const toDownloadEntry = (d: chrome.downloads.DownloadItem) => ({
    id: String(d.id),
    url: d.finalUrl || d.url || '',
    suggestedFilename: d.filename ? d.filename.split(/[\\/]/).pop() || d.filename : 'download.bin',
    filePath: d.filename || undefined,
    state: d.state === 'complete' ? 'completed' : d.state === 'interrupted' ? 'canceled' : 'in_progress',
    receivedBytes: d.bytesReceived ?? 0,
    totalBytes: d.totalBytes && d.totalBytes > 0 ? d.totalBytes : undefined,
    startedAt: d.startTime ? Date.parse(d.startTime) : Date.now(),
    completedAt: d.endTime ? Date.parse(d.endTime) : undefined,
  })

  chrome.downloads.onCreated.addListener((item) => {
    sendEvent('download.updated', { download: toDownloadEntry(item) })
  })

  chrome.downloads.onChanged.addListener((delta) => {
    void chrome.downloads
      .search({ id: delta.id })
      .then(([item]) => {
        if (item) {
          sendEvent('download.updated', { download: toDownloadEntry(item) })
          if (item.state === 'complete') {
            logActivity('download.complete', 'ok', item.filename || item.url)
          }
        }
      })
      .catch(() => {})
  })
}

// Popup, Side Panel & Content Script IPC
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false
  const safeRespond = (payload: unknown): void => {
    try {
      sendResponse(payload)
    } catch {}
  }

  if (msg.type === 'browserpilot:get-tab-banner' || msg.type === 'browserpilot:toggle-pause' ||
      msg.type === 'browserpilot:stop-this-tab') {
    const tid = _sender.tab?.id
    void (async () => {
      await bgState.workerReady
      const attached = tid !== undefined && bgState.attachedTabs.has(tid)
      if (msg.type === 'browserpilot:get-tab-banner') {
        const isCodegenTab = tid !== undefined && bgState.codegen.active && bgState.codegen.tabId === tid
        return {
          active: attached,
          attached,
          pageMark: tid !== undefined ? bgState.attachedTabs.get(tid)?.pageMark : undefined,
          ...controlPreferences(),
          paused: bgState.config.paused,
          status: 'Active',
          mode: tid !== undefined && bgState.attachedTabs.get(tid)?.handoffActive ? 'handoff' : 'working',
          codegenActive: isCodegenTab,
          codegenAssertMode: isCodegenTab && bgState.codegen.assertMode,
        }
      }
      // A stale bar on a detached page cannot change global pause state.
      if (tid === undefined || !attached) return { ok: false, attached: false }
      if (msg.type === 'browserpilot:stop-this-tab') {
        await detachTab(tid, { userTakeover: true })
        const stillAttached = bgState.attachedTabs.has(tid)
        return { ok: !stillAttached, attached: stillAttached }
      }
      // New controls send the intended state so double clicks and retries cannot
      // invert it. Older, already-open tabs sent only the toggle message.
      const paused = typeof msg.paused === 'boolean' ? msg.paused : !bgState.config.paused
      const config = await saveConfig({ paused })
      return { ok: config.paused === paused, paused: config.paused }
    })().then(safeRespond, () => safeRespond({ ok: false }))
    return true
  }
  if (msg.type === 'browserpilot:get-state') {
    void getExtensionState()
      .then((st) => safeRespond(st))
      .catch(() => safeRespond(null))
    return true
  }
  if (msg.type === 'browserpilot:update-config') {
    void saveConfig(msg.patch as Partial<ExtensionConfig>)
      .then((cfg) => {
        scheduleIdleReleaseSweep()
        safeRespond({ ok: true, config: cfg })
      })
      .catch(() => safeRespond({ ok: false }))
    return true
  }
  if (msg.type === 'browserpilot:take-over-tab') {
    const id = msg.tabId
    if (_sender.id !== chrome.runtime.id || _sender.tab || !Number.isInteger(id) ||
        !msg.clientId || msg.clientId !== bgState.runtimeDaemon?.clientId) {
      safeRespond({ ok: false })
      return false
    }
    void detachTab(id, { userTakeover: true })
      .then(() => safeRespond({ ok: !bgState.attachedTabs.has(id) && !bgState.inFlightAttaches.has(id) }))
      .catch(() => safeRespond({ ok: false }))
    return true
  }
  if (msg.type === 'browserpilot:detach-tab') {
    void detachTab(Number(msg.tabId))
      .then(() => safeRespond({ ok: true }))
      .catch(() => safeRespond({ ok: false }))
    return true
  }
  if (msg.type === 'browserpilot:detach-all') {
    void Promise.all(Array.from(bgState.attachedTabs.keys()).map((id) => detachTab(id)))
      .then(() => safeRespond({ ok: true }))
      .catch(() => safeRespond({ ok: false }))
    return true
  }
  if (msg.type === 'browserpilot:reconnect') {
    resetBridgeBackoff()
    disconnectTransport()
    void connectBridge()
      .then(() => safeRespond({ ok: true }))
      .catch(() => safeRespond({ ok: false }))
    return true
  }
  if (msg.type === 'browserpilot:open-sidepanel') {
    void chrome.windows
      .getCurrent()
      .then((win) => {
        if (win.id !== undefined && chrome.sidePanel?.open) {
          return chrome.sidePanel.open({ windowId: win.id })
        }
      })
      .then(() => safeRespond({ ok: true }))
      .catch(() => safeRespond({ ok: false }))
    return true
  }
  if (msg.type === 'browserpilot:start-picker') {
    const lang = bgState.config.language === 'en' ? 'en' : 'zh'
    void resolveTargetContentTab()
      .then((tab) => {
        if (tab?.id === undefined) throw new Error('No accessible active tab')
        return sendTabMessageEnsureInjected(tab.id, { type: 'browserpilot:start-picker', language: lang })
      })
      .then(() => safeRespond({ ok: true }))
      .catch(() => safeRespond({ ok: false }))
    return true
  }
  if (msg.type === 'browserpilot:picked-element') {
    if (_sender.tab?.id !== undefined) {
      bgState.lastPinnedElement = {
        tabId: _sender.tab.id,
        selector: typeof msg.selector === 'string' ? msg.selector : undefined,
        text: typeof msg.text === 'string' ? msg.text : undefined,
        timestamp: Date.now(),
      }
    }
    logActivity('element.picked', 'ok', `${msg.selector} (${msg.text ?? ''})`, _sender.tab?.id)
    sendEvent('element.picked', { tabId: _sender.tab?.id, ...msg })
    safeRespond({ ok: true })
    return false
  }
  if (msg.type === 'browserpilot:get-daemon-connection') {
    // Only allow privileged extension views (Side Panel / Popup), never web page content scripts
    if (_sender.id !== chrome.runtime.id || _sender.tab) {
      safeRespond(null)
      return false
    }
    if (!bgState.bridgeReady) {
      safeRespond(null)
      return false
    }
    if (bgState.runtimeDaemon) {
      safeRespond({ ...bgState.runtimeDaemon, browser: detectBrowserBrand(), profile: bgState.config.profileLabel })
      return false
    }
    try {
      const u = new URL(bgState.config.daemonUrl)
      const proto = u.protocol === 'wss:' ? 'https:' : 'http:'
      const token = bgState.config.authToken || u.searchParams.get('token') || ''
      safeRespond(token ? { httpUrl: `${proto}//${u.host}`, token } : null)
    } catch {
      safeRespond(null)
    }
    return false
  }
  if (msg.type === 'browserpilot:get-active-tab-context') {
    void resolveTargetContentTab()
      .then((tab) => {
        if (!tab?.id) {
          safeRespond(null)
          return
        }
        const pinned =
          bgState.lastPinnedElement && bgState.lastPinnedElement.tabId === tab.id ? bgState.lastPinnedElement : null
        safeRespond({
          tabId: tab.id,
          title: tab.title || '',
          url: tab.url || '',
          ...(pinned?.selector ? { pinnedSelector: pinned.selector } : {}),
          ...(pinned?.text ? { pinnedText: pinned.text } : {}),
        })
      })
      .catch(() => safeRespond(null))
    return true
  }
  if (msg.type === 'browserpilot:codegen-start' || msg.type === 'browserpilot:codegen-stop' ||
      msg.type === 'browserpilot:codegen-assert') {
    const action = msg.type.slice('browserpilot:codegen-'.length)
    void (async () => {
      const tab = action === 'start' ? await resolveTargetContentTab() : undefined
      if (action === 'start' && tab?.id === undefined) throw new Error('No accessible active tab')
      return executeBridgeMethod('extension.codegen', { action, tabId: tab?.id })
    })()
      .then((result) => safeRespond({ ok: true, ...(result as Record<string, unknown>) }))
      .catch((err) => safeRespond({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    return true
  }
  if (msg.type === 'browserpilot:codegen-delete-step') {
    const idx = Number(msg.index)
    const compressed = compressRecordedSteps(bgState.codegen.steps)
    if (Number.isInteger(idx) && idx >= 0 && idx < compressed.length) {
      compressed.splice(idx, 1)
      bgState.codegen.steps = compressed
      broadcastUiUpdate()
    }
    safeRespond({ ok: true })
    return false
  }
  if (msg.type === 'browserpilot:codegen-clear') {
    bgState.codegen.steps = []
    bgState.codegen.assertMode = false
    broadcastUiUpdate()
    safeRespond({ ok: true })
    return false
  }
  if (msg.type === 'browserpilot:auto-release-tabs') {
    if (_sender.id !== chrome.runtime.id || _sender.tab) {
      safeRespond({ ok: false })
      return false
    }
    const rawIds = Array.isArray(msg.tabIds) ? (msg.tabIds as unknown[]).map(Number).filter(Number.isInteger) : []
    const requestedAt = typeof msg.requestedAt === 'number' && Number.isFinite(msg.requestedAt) ? msg.requestedAt : undefined
    void (async () => {
      await bgState.workerReady
      const released = await autoReleaseTabs(rawIds, requestedAt)
      safeRespond({ ok: true, released })
    })().catch(() => safeRespond({ ok: false }))
    return true
  }
  if (msg.type === 'browserpilot:task-history') {
    if (_sender.id !== chrome.runtime.id || _sender.tab || _sender.url !== chrome.runtime.getURL('sidepanel.html')) {
      safeRespond({ ok: false })
      return false
    }
    void (async () => {
      await bgState.workerReady
      if (msg.clear === true) await clearTasks(msg.conversationId)
      else if (msg.task?.source === 'chat' || msg.task?.source === 'flow') await saveTask(msg.task, msg.replaceId)
      broadcastUiUpdate()
      safeRespond({ ok: true })
    })().catch(() => safeRespond({ ok: false }))
    return true
  }
  if (msg.type === 'browserpilot:clear-activity') {
    bgState.recentActivity = []
    broadcastUiUpdate()
    safeRespond({ ok: true })
    return false
  }
  if (msg.type === 'browserpilot:set-site-access') {
    void (async () => {
      await bgState.workerReady
      const tab = await resolveTargetContentTab()
      const site = tab?.url ? new URL(tab.url) : null
      if (!site || !/^https?:$/.test(site.protocol) || !tab?.id || tab.id !== msg.tabId || site.hostname !== msg.hostname ||
          (tab.pendingUrl && new URL(tab.pendingUrl).hostname !== site.hostname) || typeof msg.enabled !== 'boolean') {
        return { ok: false, changed: true }
      }
      const domainRules = setSiteAccess(site, bgState.config.domainRules, msg.enabled)
      if (!domainRules) return { ok: false, changed: true }
      await saveConfig({ domainRules })
      return { ok: true }
    })().then(safeRespond).catch(() => safeRespond({ ok: false }))
    return true
  }
  if (msg.type === 'browserpilot:edit-site-rule') {
    void (async () => {
      await bgState.workerReady
      const { list, domain, remove } = msg
      if ((list !== 'blockedDomains' && list !== 'allowedDomains' && list !== 'trustedDomains') ||
          typeof domain !== 'string' || typeof remove !== 'boolean') return { ok: false }
      if (!remove && (list === 'trustedDomains' || normalizeDomainPattern(domain) !== domain)) return { ok: false }
      // Re-read the current lists so an old panel cannot overwrite a newer trust decision.
      const rules = bgState.config.domainRules
      const entries = rules[list as keyof typeof rules] ?? []
      const updated = remove ? entries.filter(d => d !== domain) : [...new Set([...entries, domain])]
      await saveConfig({ domainRules: { ...rules, [list]: updated } })
      return { ok: true }
    })().then(safeRespond).catch(() => safeRespond({ ok: false }))
    return true
  }
  if (msg.type === 'browserpilot:organize-tabs') {
    void executeBridgeMethod('tabs.organize', {
      strategy: msg.strategy === 'topic' ? 'topic' : 'domain',
      minGroupSize: typeof msg.minGroupSize === 'number' ? msg.minGroupSize : 2,
    })
      .then((res) => safeRespond({ ok: true, ...(res as Record<string, unknown>) }))
      .catch((err) => safeRespond({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    return true
  }
  if (msg.type === 'browserpilot:recorded-step' && msg.step) {
    const tid = _sender.tab?.id
    if (bgState.codegen.active && tid !== undefined && tid === bgState.codegen.tabId) {
      const step = msg.step as RecordedStep
      bgState.codegen.steps.push(step)
      if (String(step.action).startsWith('assert_')) {
        bgState.codegen.assertMode = false
      }
      broadcastUiUpdate()
    }
    safeRespond({ ok: true })
    return false
  }
  return false
})

// MV3 Keepalive Alarm (Chrome 120+ enforces >= 0.5 min minimum period)
void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 }).catch(() => {})
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    if (bgState.transportMode === 'disconnected') {
      void connectBridge()
    } else {
      sendToBridge({ type: 'ping', ts: Date.now() })
    }
    void releaseIdleTabs()
  }
})

// Boot sequence (restores debugger-attached tabs seamlessly across MV3 SW sleep/wake cycles)
void chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {})
bgState.workerReady = Promise.all([loadConfig().then(restoreAttachedTabsOnBoot), restoreTasks()]).then(() => {}).catch(() => {})
void bgState.workerReady.then(() => {
  scheduleIdleReleaseSweep()
  updateBadge()
  broadcastBannerToAttachedTabs()
  void connectBridge()
})
