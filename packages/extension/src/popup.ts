import type { ExtensionLanguage, ExtensionState } from '@browserpilot/protocol'
import { mountGroupSetting } from './group-settings.js'
import { MESSAGES, resolveLang } from './i18n.js'
import { resolveTheme, systemTheme } from './theme.js'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

const dirty = new Set<HTMLInputElement>()
const advanced = {
  daemonUrl: $<HTMLInputElement>('inp-daemon-url'),
  authToken: $<HTMLInputElement>('inp-auth-token'),
  domains: $<HTMLInputElement>('inp-blocked-domains'),
}
const saveButton = $<HTMLButtonElement>('btn-save-settings')
const copyButton = $<HTMLButtonElement>('ext-id-row')
const feedback = $('popup-feedback')
const renderGroupSetting = mountGroupSetting($<HTMLSelectElement>('opt-groups'), updateConfig)
let currentState: ExtensionState | null = null
const language = () => resolveLang(currentState?.config.language)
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

  $('lbl-attached-tabs').textContent = t.attachedTabs
  $('btn-detach-all').textContent = t.detachAll
  $('lbl-advanced').textContent = t.advancedTitle
  $('lbl-blocked-domains').textContent = t.blockedDomainsLabel
  $<HTMLInputElement>('inp-blocked-domains').placeholder = t.blockedDomainsPlaceholder
  $('lbl-daemon-url').textContent = t.daemonUrlLabel
  $('lbl-auth-token').textContent = t.authTokenLabel
  $<HTMLInputElement>('inp-auth-token').placeholder = t.authTokenPlaceholder
  copyButton.title = lang === 'zh' ? '复制扩展 ID' : 'Copy extension ID'
  if (!saveFeedbackTimer && !saveButton.hasAttribute('aria-busy')) {
    saveButton.textContent = t.save
    saveButton.disabled = !dirty.size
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
    badge.textContent = t.statusNative
    setButtonLabel(btnPause, t.pause)
    btnPause.className = 'secondary'
  } else {
    dot.className = 'dot'
    badge.className = 'status-text'
    badge.textContent = state.connecting ? t.statusConnecting : t.statusOffline
    setButtonLabel(btnPause, t.pause)
    btnPause.className = 'secondary'
  }

  badge.title = state.connected && state.transport !== 'native' ? t.statusWs : badge.textContent
  $<HTMLInputElement>('opt-auto-attach').checked = state.config.autoAttach
  $<HTMLInputElement>('opt-highlights').checked = state.config.showHighlights
  $<HTMLInputElement>('opt-cursor').checked = state.config.showGhostCursor
  $('row-groups').title = renderGroupSetting(state.config, t)

  // A live tab update should never replace a field being edited, even after blur.
  const { daemonUrl, authToken, domains } = advanced
  if (!dirty.has(daemonUrl)) daemonUrl.value = state.config.daemonUrl
  if (!dirty.has(authToken)) authToken.value = state.config.authToken
  if (!dirty.has(domains)) domains.value = state.config.domainRules.blockedDomains.join(', ')

  $('ext-id').textContent = state.extensionId
  $('tab-count').textContent = String(state.attachedTabs.length)
  $('btn-detach-all').style.display = state.attachedTabs.length > 0 ? '' : 'none'

  const emptyHint = document.getElementById('tabs-empty-hint')
  if (emptyHint) {
    const attachHint = state.config.autoAttach
      ? lang === 'zh' ? '按需自动接管' : 'Auto on demand'
      : lang === 'zh' ? '按需接管已关闭' : 'Auto-attach off'
    emptyHint.textContent = state.connected && !state.config.paused ? attachHint : badge.textContent
    emptyHint.style.display = state.attachedTabs.length === 0 ? '' : 'none'
  }

  const list = $('tab-list')
  list.innerHTML = ''
  for (const tab of state.attachedTabs) {
    const item = document.createElement('div')
    item.className = 'tab-item'
    const info = document.createElement('div')
    info.className = 'tab-info'
    if (tab.pageMark) {
      const mark = document.createElement('span')
      mark.className = 'page-mark'
      mark.textContent = tab.pageMark
      mark.title = (lang === 'zh' ? '受控页面 ' : 'Controlled page ') + tab.pageMark
      info.appendChild(mark)
    }
    const label = tab.groupTitle ?? tab.taskLabel
    if (label) {
      const gp = document.createElement('span')
      gp.className = 'tab-group-pill'
      gp.textContent = label
      gp.title = label
      info.appendChild(gp)
    }
    const meta = document.createElement('div')
    meta.className = 'tab-meta'
    meta.textContent = tab.title || tab.url || `${t.tabPrefix}${tab.tabId}`
    meta.title = `${label ? `[${label}] ` : ''}${tab.url}`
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

async function updateConfig(patch: Record<string, unknown>): Promise<boolean> {
  feedback.textContent = ''
  const ack = await safeSendMessage<{ ok: boolean }>({ type: 'browserpilot:update-config', patch })
  if (!ack?.ok) {
    feedback.textContent = language() === 'zh' ? '设置未保存，请重试。' : 'Settings not saved. Try again.'
    if (currentState) render(currentState)
  }
  await refresh()
  return !!ack?.ok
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

$('btn-sidepanel').addEventListener('click', async () => {
  feedback.textContent = ''
  const opened = typeof chrome.sidePanel?.open === 'function' && currentWindowId !== undefined
    ? await chrome.sidePanel.open({ windowId: currentWindowId }).then(() => true, () => false)
    : (await safeSendMessage<{ ok: boolean }>({ type: 'browserpilot:open-sidepanel' }))?.ok
  if (!opened) feedback.textContent = language() === 'zh' ? '未能打开侧栏，请重试。' : 'Could not open the side panel. Try again.'
})

$('btn-reconnect').addEventListener('click', async () => {
  const retry = $<HTMLButtonElement>('btn-reconnect')
  feedback.textContent = ''
  retry.disabled = true
  retry.setAttribute('aria-busy', 'true')
  const result = await safeSendMessage<{ ok: boolean }>({ type: 'browserpilot:reconnect' })
  await refresh()
  retry.disabled = false
  retry.removeAttribute('aria-busy')
  if (!result?.ok) feedback.textContent = language() === 'zh' ? '重连失败，请检查本地服务。' : 'Reconnect failed. Check the local service.'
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

for (const field of Object.values(advanced)) {
  field.addEventListener('input', () => {
    dirty.add(field)
    if (saveFeedbackTimer) clearTimeout(saveFeedbackTimer)
    saveFeedbackTimer = null
    if (!saveButton.hasAttribute('aria-busy')) {
      saveButton.textContent = MESSAGES[language()].save
      saveButton.disabled = false
    }
  })
}

saveButton.addEventListener('click', async () => {
  const snapshot = [...dirty].map(field => ({ field, value: field.value }))
  if (!snapshot.length) return
  saveButton.disabled = true
  saveButton.setAttribute('aria-busy', 'true')
  saveButton.textContent = language() === 'zh' ? '正在保存…' : 'Saving…'
  const { daemonUrl, authToken, domains } = advanced
  const saved = await updateConfig({
    ...(dirty.has(daemonUrl) && { daemonUrl: daemonUrl.value.trim() }),
    ...(dirty.has(authToken) && { authToken: authToken.value.trim() }),
    ...(dirty.has(domains) && {
      domainRules: { blockedDomains: domains.value.split(',').map(s => s.trim()).filter(Boolean) },
    }),
  })
  if (saved) {
    for (const { field, value } of snapshot) if (field.value === value) dirty.delete(field)
  }
  saveButton.removeAttribute('aria-busy')
  saveButton.disabled = !dirty.size
  const t = MESSAGES[language()]
  saveButton.textContent = dirty.size ? t.save : t.saved + ' ✓'
  if (!dirty.size) {
    saveFeedbackTimer = setTimeout(() => {
      saveFeedbackTimer = null
      saveButton.textContent = MESSAGES[language()].save
    }, 1400)
  }
})

copyButton.addEventListener('click', async () => {
  const extId = currentState?.extensionId
  if (!extId) return
  if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer)
  copyFeedbackTimer = null
  $('lbl-ext-id').textContent = MESSAGES[language()].extIdLabel
  feedback.textContent = ''
  try {
    await navigator.clipboard.writeText(extId)
  } catch {
    feedback.textContent = language() === 'zh' ? '复制失败，请手动选择扩展 ID。' : 'Copy failed. Select the extension ID manually.'
    document.getSelection()?.selectAllChildren($('ext-id'))
    return
  }
  $('lbl-ext-id').textContent = MESSAGES[language()].copied + ' ✓'
  copyFeedbackTimer = setTimeout(() => {
    copyFeedbackTimer = null
    $('lbl-ext-id').textContent = MESSAGES[language()].extIdLabel
  }, 1200)
})

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'browserpilot:state-update' && msg.state) {
    render(msg.state as ExtensionState)
  }
})

void refresh()
