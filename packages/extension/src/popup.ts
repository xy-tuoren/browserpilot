import type { ExtensionLanguage, ExtensionState } from '@browserpilot/protocol'
import { MESSAGES, resolveLang } from './i18n.js'
import { resolveTheme, systemTheme } from './theme.js'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

let currentState: ExtensionState | null = null
let currentWindowId: number | undefined
let saveFeedbackTimer: ReturnType<typeof setTimeout> | null = null
let copyFeedbackTimer: ReturnType<typeof setTimeout> | null = null

void chrome.windows
  ?.getCurrent()
  .then((win) => {
    currentWindowId = win?.id
  })
  .catch(() => {})

function safeSendMessage<T = unknown>(message: unknown): Promise<T | null> {
  try {
    return Promise.resolve(chrome.runtime.sendMessage(message) as Promise<T>).catch(() => null)
  } catch {
    return Promise.resolve(null)
  }
}

function setButtonLabel(el: HTMLElement, text: string): void {
  const span = el.querySelector('.btn-label')
  if (span) span.textContent = text
  else el.textContent = text
}

const SUN_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>'
const MOON_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>'

function applyLabels(lang: ExtensionLanguage, isDark: boolean): void {
  const t = MESSAGES[lang]
  document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN'

  const langBtn = $('btn-lang')
  langBtn.textContent = lang === 'zh' ? 'EN' : '中文'
  langBtn.title = t.langToggleTitle

  const themeBtn = $('btn-theme')
  themeBtn.innerHTML = isDark ? SUN_ICON_SVG : MOON_ICON_SVG
  themeBtn.title = `${t.themeTitle} (${isDark ? t.themeDark : t.themeLight})`
  themeBtn.setAttribute('aria-label', themeBtn.title)

  setButtonLabel($('btn-sidepanel'), t.sidePanel)
  const reconnectBtn = $('btn-reconnect')
  if (reconnectBtn.querySelector('.btn-label')) {
    setButtonLabel(reconnectBtn, t.reconnect)
  } else {
    reconnectBtn.title = t.reconnect
    reconnectBtn.setAttribute('aria-label', t.reconnect)
  }
  $('lbl-settings').textContent = t.settingsTitle

  $('lbl-auto-attach').textContent = t.autoAttach
  $('row-auto-attach').title = t.autoAttachTip
  $('lbl-highlights').textContent = t.highlights
  $('row-highlights').title = t.highlightsTip
  $('lbl-cursor').textContent = t.ghostCursor
  $('row-cursor').title = t.ghostCursorTip
  $('lbl-groups').textContent = t.groupTabs
  $('row-groups').title = t.groupTabsTip

  $('lbl-attached-tabs').textContent = t.attachedTabs
  $('btn-detach-all').textContent = t.detachAll
  $('lbl-advanced').textContent = t.advancedTitle
  $('lbl-blocked-domains').textContent = t.blockedDomainsLabel
  $<HTMLInputElement>('inp-blocked-domains').placeholder = t.blockedDomainsPlaceholder
  $('lbl-daemon-url').textContent = t.daemonUrlLabel
  $('lbl-auth-token').textContent = t.authTokenLabel
  $<HTMLInputElement>('inp-auth-token').placeholder = t.authTokenPlaceholder
  if (!saveFeedbackTimer) {
    $('btn-save-settings').textContent = t.save
  }
  if (!copyFeedbackTimer) {
    $('lbl-ext-id').textContent = t.extIdLabel
  }
}

systemTheme?.addEventListener('change', () => {
  if (currentState?.config.theme === 'system') render(currentState)
})

function render(state: ExtensionState): void {
  currentState = state
  const lang = resolveLang(state.config.language)
  const t = MESSAGES[lang]
  const isDark = resolveTheme(state.config.theme) === 'dark'
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light'
  applyLabels(lang, isDark)

  const dot = $('status-dot')
  const badge = $('status-badge')
  const btnPause = $<HTMLButtonElement>('btn-pause')

  if (state.config.paused) {
    dot.className = 'dot paused'
    badge.className = 'status-text paused'
    badge.textContent = t.statusPaused
    setButtonLabel(btnPause, t.resume)
    btnPause.className = 'warn'
  } else if (state.connected) {
    dot.className = 'dot on'
    badge.className = 'status-text on'
    badge.textContent = state.transport === 'native' ? t.statusNative : t.statusWs
    setButtonLabel(btnPause, t.pause)
    btnPause.className = 'secondary'
  } else {
    dot.className = 'dot'
    badge.className = 'status-text'
    badge.textContent = t.statusOffline
    setButtonLabel(btnPause, t.pause)
    btnPause.className = 'secondary'
  }

  $<HTMLInputElement>('opt-auto-attach').checked = state.config.autoAttach
  $<HTMLInputElement>('opt-highlights').checked = state.config.showHighlights
  $<HTMLInputElement>('opt-cursor').checked = state.config.showGhostCursor
  $<HTMLInputElement>('opt-groups').checked = state.config.groupTabs

  const urlInput = $<HTMLInputElement>('inp-daemon-url')
  const tokenInput = $<HTMLInputElement>('inp-auth-token')
  const blockedInput = $<HTMLInputElement>('inp-blocked-domains')
  if (document.activeElement !== urlInput) urlInput.value = state.config.daemonUrl
  if (document.activeElement !== tokenInput) tokenInput.value = state.config.authToken
  if (document.activeElement !== blockedInput) {
    blockedInput.value = state.config.domainRules.blockedDomains.join(', ')
  }

  $('ext-id').textContent = state.extensionId
  $('tab-count').textContent = String(state.attachedTabs.length)
  $('btn-detach-all').style.display = state.attachedTabs.length > 0 ? '' : 'none'

  const emptyHint = document.getElementById('tabs-empty-hint')
  if (emptyHint) {
    emptyHint.textContent = lang === 'en' ? 'Auto on demand' : '按需自动接管'
    emptyHint.style.display = state.attachedTabs.length === 0 ? '' : 'none'
  }

  const list = $('tab-list')
  list.innerHTML = ''
  for (const tab of state.attachedTabs) {
    const item = document.createElement('div')
    item.className = 'tab-item'
    const info = document.createElement('div')
    info.className = 'tab-info'
    if (tab.groupTitle) {
      const gp = document.createElement('span')
      gp.className = 'tab-group-pill'
      gp.textContent = tab.groupTitle
      gp.title = tab.groupTitle
      info.appendChild(gp)
    }
    const meta = document.createElement('div')
    meta.className = 'tab-meta'
    meta.textContent = tab.title || tab.url || `${t.tabPrefix}${tab.tabId}`
    meta.title = `${tab.groupTitle ? `[${tab.groupTitle}] ` : ''}${tab.url}`
    info.appendChild(meta)
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'sm'
    btn.textContent = t.detach
    btn.addEventListener('click', () => {
      void safeSendMessage({ type: 'browserpilot:detach-tab', tabId: tab.tabId })
    })
    item.appendChild(info)
    item.appendChild(btn)
    list.appendChild(item)
  }
}

async function refresh(): Promise<void> {
  const state = await safeSendMessage<ExtensionState>({ type: 'browserpilot:get-state' })
  if (state) render(state)
}

function updateConfig(patch: Record<string, unknown>): void {
  void safeSendMessage({ type: 'browserpilot:update-config', patch }).then(() => refresh())
}

$('btn-lang').addEventListener('click', () => {
  const curr = resolveLang(currentState?.config.language)
  const next: ExtensionLanguage = curr === 'zh' ? 'en' : 'zh'
  updateConfig({ language: next })
})

$('btn-theme').addEventListener('click', () => {
  const isDark = resolveTheme(currentState?.config.theme) === 'dark'
  const nextTheme = isDark ? 'light' : 'dark'
  document.documentElement.dataset.theme = nextTheme
  updateConfig({ theme: nextTheme })
})

$('btn-pause').addEventListener('click', () => {
  if (!currentState) return
  updateConfig({ paused: !currentState.config.paused })
})

$('btn-sidepanel').addEventListener('click', () => {
  if (chrome.sidePanel?.open && currentWindowId !== undefined) {
    void chrome.sidePanel.open({ windowId: currentWindowId }).catch(() => {})
    return
  }
  void safeSendMessage({ type: 'browserpilot:open-sidepanel' })
})

$('btn-reconnect').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:reconnect' }).then(() => setTimeout(refresh, 400))
})

$('btn-detach-all').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:detach-all' }).then(() => refresh())
})

$('opt-auto-attach').addEventListener('change', (e) => {
  updateConfig({ autoAttach: (e.target as HTMLInputElement).checked })
})
$('opt-highlights').addEventListener('change', (e) => {
  updateConfig({ showHighlights: (e.target as HTMLInputElement).checked })
})
$('opt-cursor').addEventListener('change', (e) => {
  updateConfig({ showGhostCursor: (e.target as HTMLInputElement).checked })
})
$('opt-groups').addEventListener('change', (e) => {
  updateConfig({ groupTabs: (e.target as HTMLInputElement).checked })
})

$('btn-save-settings').addEventListener('click', () => {
  const daemonUrl = $<HTMLInputElement>('inp-daemon-url').value.trim()
  const authToken = $<HTMLInputElement>('inp-auth-token').value.trim()
  const blockedDomains = $<HTMLInputElement>('inp-blocked-domains')
    .value.split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  updateConfig({
    daemonUrl,
    authToken,
    domainRules: {
      blockedDomains,
      allowedDomains: currentState?.config.domainRules.allowedDomains ?? [],
    },
  })
  const lang = resolveLang(currentState?.config.language)
  $('btn-save-settings').textContent = `${MESSAGES[lang].saved} ✓`
  if (saveFeedbackTimer) clearTimeout(saveFeedbackTimer)
  saveFeedbackTimer = setTimeout(() => {
    saveFeedbackTimer = null
    const l = resolveLang(currentState?.config.language)
    $('btn-save-settings').textContent = MESSAGES[l].save
  }, 1400)
})

$('ext-id-row').addEventListener('click', () => {
  const extId = currentState?.extensionId
  if (!extId) return
  void navigator.clipboard?.writeText(extId).catch(() => {})
  const lang = resolveLang(currentState?.config.language)
  $('lbl-ext-id').textContent = `${MESSAGES[lang].copied} ✓`
  if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer)
  copyFeedbackTimer = setTimeout(() => {
    copyFeedbackTimer = null
    const l = resolveLang(currentState?.config.language)
    $('lbl-ext-id').textContent = MESSAGES[l].extIdLabel
  }, 1200)
})

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'browserpilot:state-update' && msg.state) {
    render(msg.state as ExtensionState)
  }
})

void refresh()
