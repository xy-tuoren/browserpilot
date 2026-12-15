import {
  buildBatchSteps,
  isUrlAllowedByDomainRules,
  matchesDomainPattern,
  WORKFLOW_VERSION,
  formatStepsAsCode,
  type ApprovalMode,
  type CodegenFormat,
  type ExtensionLanguage,
  type ExtensionState,
} from '@browserpilot/protocol'
import { MESSAGES, resolveLang } from './i18n.js'
import { daemonFetchJson, getActiveTabContext, safeSendMessage } from './sidepanel/api.js'
import { SidePanelChatController } from './sidepanel/chat.js'
import { displayLabel, pageLabel } from './page-label.js'
import { actionLabel } from './sidepanel/flow-copy.js'
import { closeAllCustomSelects, enhanceCustomSelect } from './sidepanel/components/CustomSelect.js'
import { SidePanelWorkflowsController } from './sidepanel/manage.js'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
let state: ExtensionState | null = null
let activeTab: 'chat' | 'activity' | 'workflows' | 'security' = 'chat'
let flowsSubTab: 'shortcuts' | 'record' = 'shortcuts'
let codeFormat: CodegenFormat = 'playwright'

enhanceCustomSelect(document.getElementById('chat-agent') as HTMLSelectElement | null, {
  variant: 'agent',
  minMenuWidth: 236,
})
enhanceCustomSelect(document.getElementById('chat-history') as HTMLSelectElement | null, {
  variant: 'ghost',
  minMenuWidth: 248,
})
enhanceCustomSelect(document.getElementById('wf-agent-proto') as HTMLSelectElement | null, {
  variant: 'form',
  align: 'right',
  minMenuWidth: 132,
})

const workflowsCtrl = new SidePanelWorkflowsController(
  () => void chatCtrl.refreshShortcuts(),
  () => void chatCtrl.loadAgentsAndShortcuts(true),
  () => {
    activeTab = 'workflows'
    flowsSubTab = 'record'
    if (state) render(state)
  },
)
const chatCtrl = new SidePanelChatController(workflowsCtrl.flows, () => {
  $('tab-security').click()
  const drawer = $<HTMLDetailsElement>('sec-agents-drawer')
  drawer.open = true
  drawer.querySelector('summary')?.focus({ preventScroll: true })
  drawer.scrollIntoView({ block: 'start' })
})
workflowsCtrl.flows.show = () => {
  activeTab = 'workflows'
  flowsSubTab = 'shortcuts'
  if (state) render(state)
  $('sp-main').scrollTop = 0
}
chatCtrl.init()
workflowsCtrl.init()

function downloadFlowJson(name: string, steps: Array<Record<string, unknown>>): void {
  const payload = JSON.stringify({ version: WORKFLOW_VERSION, name, steps }, null, 2) + '\n'
  const blob = new Blob([payload], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `browserpilot-flow-${Date.now()}.json`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function fmtTime(ts: number): string {
  return new Date(ts).toTimeString().slice(0, 8)
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

const SUN_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="4.93" y1="4.93" x2="7.05" y2="7.05"/><line x1="16.95" y1="16.95" x2="19.07" y2="19.07"/><line x1="2" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="22" y2="12"/><line x1="4.93" y1="19.07" x2="7.05" y2="16.95"/><line x1="16.95" y1="7.05" x2="19.07" y2="4.93"/></svg>'
const MOON_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>'
const PAUSE_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><line x1="9" y1="5" x2="9" y2="19"/><line x1="15" y1="5" x2="15" y2="19"/></svg>'
const PLAY_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>'

function setButtonLabel(el: HTMLElement, text: string): void {
  const span = el.querySelector('.btn-label')
  if (span) span.textContent = text
  else el.textContent = text
}

function renderRecordPanel(next: ExtensionState): void {
  const lang = resolveLang(next.config.language)
  const t = MESSAGES[lang]
  const cg = next.codegen ?? { active: false, assertMode: false, steps: [] }

  const toggleBtn = $('rec-toggle')
  toggleBtn.textContent = cg.active ? t.recordStop : t.recordStart
  toggleBtn.className = cg.active ? 'danger' : 'primary'

  const assertBtn = $('rec-assert') as HTMLButtonElement
  assertBtn.disabled = !cg.active
  assertBtn.textContent = cg.assertMode ? t.recordAssertWait : t.recordAssert
  assertBtn.classList.toggle('active-pill', Boolean(cg.assertMode))

  $('rec-clear').textContent = t.recordClear
  $('rec-save-sc').textContent = t.saveAsShortcut
  $('rec-export').textContent = t.exportFlow
  $<HTMLInputElement>('rec-sc-name').placeholder = t.shortcutNamePh
  $('rec-sc-confirm').textContent = t.save
  $('rec-code-heading').textContent = t.recordCodeHeading
  $('rec-format').textContent = { playwright: 'Playwright', browserpilot: 'BrowserPilot', skill: 'Skill', batch: 'Batch' }[codeFormat]
  $('rec-steps-heading').textContent = `${t.recordHeading} (${cg.steps.length})`
  $('rec-copy').textContent = t.recordCopy

  for (const [id, format] of Object.entries({ pw: 'playwright', bp: 'browserpilot', skill: 'skill', batch: 'batch' })) {
    const button = $('fmt-' + id)
    button.classList.toggle('active-pill', codeFormat === format)
    button.setAttribute('aria-pressed', String(codeFormat === format))
  }

  const stepActionsEl = $('rec-step-actions')
  const codeBlockEl = $<HTMLDetailsElement>('rec-code-block')
  const codeEl = $('rec-code')
  const stepsEl = $('rec-steps')
  stepsEl.innerHTML = ''

  if (cg.steps.length === 0) {
    codeBlockEl.open = false
    codeEl.textContent = ''
    stepActionsEl.style.display = 'none'
    codeBlockEl.style.display = 'none'
    stepsEl.className = 'empty-box'
    stepsEl.textContent = t.recordEmpty
    return
  }

  stepActionsEl.style.display = 'flex'
  codeBlockEl.style.display = ''
  stepsEl.className = ''
  if (codeBlockEl.open) codeEl.textContent = formatStepsAsCode(cg.steps, codeFormat)

  cg.steps.forEach((step, idx) => {
    const card = document.createElement('div')
    card.className = 'timeline-row'
    const summary =
      step.action === 'navigate'
        ? step.url
        : step.action === 'press_key'
          ? step.key || ''
          : step.value !== undefined
            ? `${step.target || ''} = "${step.value}"`
            : step.target || ''
    const remove = lang === 'zh' ? `删除第 ${idx + 1} 步` : `Delete step ${idx + 1}`
    card.innerHTML =
      `<span class="marker">${idx + 1}</span><div><strong>${escapeHtml(actionLabel(step.action, lang))}</strong>` +
      (summary ? `<div class="detail">${escapeHtml(summary)}</div>` : '') +
      `</div><button class="step-del" data-del="${idx}" aria-label="${remove}" title="${remove}">×</button>`
    stepsEl.appendChild(card)
  })

  stepsEl.querySelectorAll<HTMLButtonElement>('.step-del').forEach((btn) => {
    btn.addEventListener('click', () => {
      void safeSendMessage({ type: 'browserpilot:codegen-delete-step', index: Number(btn.dataset.del) }).then(() =>
        refresh(),
      )
    })
  })
}

function renderDomainChips(
  containerId: string,
  domains: string[],
  kind: 'blocked' | 'allowed' | 'trusted',
  emptyText: string,
): void {
  const box = $(containerId)
  box.innerHTML = ''
  if (!domains.length) {
    box.innerHTML = `<span class="muted">${escapeHtml(emptyText)}</span>`
    return
  }
  for (const domain of domains) {
    const chip = document.createElement('span')
    chip.className = `chip ${kind}`
    const remove = document.createElement('button')
    remove.dataset.remove = domain
    remove.title = (resolveLang(state?.config.language) === 'zh' ? '移除 ' : 'Remove ') + domain
    remove.setAttribute('aria-label', remove.title)
    remove.textContent = '×'
    chip.append(domain, remove)
    box.appendChild(chip)
  }
  box.querySelectorAll<HTMLButtonElement>('button[data-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state) return
      const target = btn.dataset.remove
      const current = state.config.domainRules
      const nextRules =
        kind === 'blocked'
          ? { ...current, blockedDomains: current.blockedDomains.filter((d) => d !== target) }
          : kind === 'trusted'
            ? { ...current, trustedDomains: (current.trustedDomains ?? []).filter((d) => d !== target) }
            : { ...current, allowedDomains: current.allowedDomains.filter((d) => d !== target) }
      void safeSendMessage({ type: 'browserpilot:update-config', patch: { domainRules: nextRules } }).then(() =>
        refresh(),
      )
    })
  })
}

// The summary reflects this profile's rules, even when the daemon is offline.
let activeSite: URL | null = null
let siteRevision = 0
async function refreshSite(): Promise<void> {
  if (activeTab !== 'security') return
  const revision = ++siteRevision
  const tab = await getActiveTabContext()
  if (revision !== siteRevision || activeTab !== 'security') return
  activeSite = tab?.url && /^https?:\/\//i.test(tab.url) && URL.canParse(tab.url) ? new URL(tab.url) : null
  if (state) renderSitePolicy(state)
}

function renderSitePolicy(next: ExtensionState): void {
  const zh = resolveLang(next.config.language) === 'zh'
  const { domainRules, approvalMode } = next.config
  const access = $('sec-access')
  const url = activeSite?.href
  const allowed = url && isUrlAllowedByDomainRules(url, domainRules)
  const trusted = url && domainRules.trustedDomains?.some((p) => matchesDomainPattern(url, p))
  $('sec-current-heading').textContent = zh ? '当前站点规则' : 'Current site rules'
  $('sec-host').textContent = activeSite?.hostname || (zh ? '请切换到普通网页' : 'Switch to a web page')
  access.className = allowed ? 'ok' : 'error'
  access.textContent = !activeSite ? '' : allowed ? (zh ? '允许接管' : 'Allowed') : (zh ? '禁止接管' : 'Blocked')
  $('sec-policy').textContent = !allowed ? '' : trusted ? (zh ? '已信任，跳过网页操作确认' : 'Trusted · skips page approvals')
    : approvalMode === 'strict' ? (zh ? '写入操作均需确认' : 'Confirm all write actions')
      : approvalMode === 'high-risk' ? (zh ? '仅高危操作需要确认' : 'Confirm high-risk actions')
        : (zh ? '网页操作确认已关闭' : 'Page approvals off')
  $<HTMLButtonElement>('sec-block-current').disabled = !allowed
}

chrome.tabs?.onActivated?.addListener(() => void refreshSite())
chrome.tabs?.onUpdated?.addListener((_id, change, tab) => {
  if (tab.active && (change.url || change.status === 'complete')) void refreshSite()
})
chrome.windows?.onFocusChanged?.addListener(() => void refreshSite())

function renderSecurityPanel(next: ExtensionState): void {
  const lang = resolveLang(next.config.language)
  const t = MESSAGES[lang]
  const mode: ApprovalMode = next.config.approvalMode ?? 'off'

  renderSitePolicy(next)
  $('sec-prefs-heading').textContent = lang === 'zh' ? '外观与偏好' : 'Appearance and preferences'
  $('sp-lbl-lang').textContent = lang === 'zh' ? '界面语言' : 'Language'
  $('sp-lbl-auto-attach').textContent = t.autoAttach
  $('sp-row-auto-attach').title = t.autoAttachTip
  $('sp-lbl-highlights').textContent = t.highlights
  $('sp-row-highlights').title = t.highlightsTip
  $('sp-lbl-cursor').textContent = t.ghostCursor
  $('sp-row-cursor').title = t.ghostCursorTip
  $('sp-lbl-groups').textContent = t.groupTabs
  $('sp-row-groups').title = t.groupTabsTip
  $<HTMLInputElement>('sp-opt-auto-attach').checked = next.config.autoAttach
  $<HTMLInputElement>('sp-opt-highlights').checked = next.config.showHighlights
  $<HTMLInputElement>('sp-opt-cursor').checked = next.config.showGhostCursor
  $<HTMLInputElement>('sp-opt-groups').checked = next.config.groupTabs

  $('sp-lbl-agents').textContent = t.localAgentsHeading
  $('sp-lbl-advanced').textContent = lang === 'zh' ? '本地服务与连接' : 'Local connection'
  $('sp-lbl-daemon-url').textContent = t.daemonUrlLabel
  $('sp-lbl-auth-token').textContent = t.authTokenLabel
  const daemonInp = $<HTMLInputElement>('sp-inp-daemon-url')
  const tokenInp = $<HTMLInputElement>('sp-inp-auth-token')
  tokenInp.placeholder = t.authTokenPlaceholder
  if (document.activeElement !== daemonInp) daemonInp.value = next.config.daemonUrl
  if (document.activeElement !== tokenInp) tokenInp.value = next.config.authToken
  $('sp-conn-save').textContent = t.save
  $('sp-reconnect').textContent = t.reconnect
  $('sp-lbl-ext-id').textContent = t.extIdLabel
  $('sp-ext-id').textContent = next.extensionId

  $('sec-approval-heading').textContent = t.securityApprovalHeading
  $('appr-off').textContent = t.approvalOff
  $('appr-high').textContent = t.approvalHighRisk
  $('appr-strict').textContent = t.approvalStrict
  $('appr-off').classList.toggle('active-pill', mode === 'off')
  $('appr-high').classList.toggle('active-pill', mode === 'high-risk')
  $('appr-strict').classList.toggle('active-pill', mode === 'strict')
  document.querySelectorAll('#security-section .seg-btn').forEach((el) => el.setAttribute('aria-pressed', String(el.classList.contains('active-pill'))))
  $('sec-approval-desc').textContent =
    mode === 'strict' ? t.approvalDescStrict : mode === 'high-risk' ? t.approvalDescHighRisk : t.approvalDescOff

  $('sec-site-access-heading').textContent = t.siteAccessHeading
  $('sec-profile-heading').textContent = t.profileLabelHeading
  const profInput = $<HTMLInputElement>('sec-profile-input')
  profInput.placeholder = t.profileLabelPlaceholder
  if (document.activeElement !== profInput) {
    profInput.value = next.config.profileLabel ?? ''
  }
  $('sec-profile-save').textContent = t.save

  $('sec-blocked-heading').textContent = t.blockedHeading
  $('sec-allowed-heading').textContent = t.allowedHeading
  $('sec-trusted-heading').textContent = t.trustedHeading
  const trustedDomains = next.config.domainRules.trustedDomains ?? []
  $('sec-blocked-count').textContent = String(next.config.domainRules.blockedDomains.length)
  $('sec-allowed-count').textContent = String(next.config.domainRules.allowedDomains.length || (lang === 'zh' ? '未限制' : 'Unrestricted'))
  $('sec-trusted-count').textContent = String(trustedDomains.length)
  const trustedHint = $('sec-trusted-hint')
  trustedHint.textContent = t.trustedHint
  trustedHint.style.display = trustedDomains.length ? 'none' : ''
  $<HTMLInputElement>('sec-blocked-input').placeholder = t.domainInputPlaceholder
  $<HTMLInputElement>('sec-allowed-input').placeholder = t.domainInputPlaceholder
  $('sec-blocked-add').textContent = t.addDomain
  $('sec-allowed-add').textContent = t.addDomain
  $('sec-block-current').textContent = t.blockCurrentSite
  $('sec-allowed-hint').textContent = t.allowedDomainsHint

  renderDomainChips('sec-blocked-chips', next.config.domainRules.blockedDomains, 'blocked', t.noDomainsConfigured)
  renderDomainChips('sec-allowed-chips', next.config.domainRules.allowedDomains, 'allowed', t.noDomainsConfigured)
  renderDomainChips('sec-trusted-chips', trustedDomains, 'trusted', t.noDomainsConfigured)
}

function render(next: ExtensionState): void {
  state = next
  const lang = resolveLang(next.config.language)
  const t = MESSAGES[lang]
  const isDark = next.config.theme !== 'light'
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light'
  document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN'
  document.title = t.companionTitle

  $('sp-title').textContent = 'BrowserPilot'
  $('sp-title').title = t.companionTitle
  $('sp-lang').textContent = lang === 'zh' ? 'EN' : '中文'
  $('sp-lang').title = t.langToggleTitle
  const themeBtn = $('sp-theme')
  themeBtn.innerHTML = isDark ? SUN_ICON_SVG : MOON_ICON_SVG
  themeBtn.title = `${t.themeTitle} (${isDark ? t.themeDark : t.themeLight})`
  themeBtn.setAttribute('aria-label', themeBtn.title)

  const pickBtn = $('sp-pick')
  setButtonLabel(pickBtn, t.pickElement)
  pickBtn.title = t.pickElement
  pickBtn.setAttribute('aria-label', t.pickElement)
  $('sp-more').setAttribute('aria-label', lang === 'zh' ? '更多操作' : 'More actions')
  $('chat-input').setAttribute('aria-label', lang === 'zh' ? '输入指令' : 'Message')
  setButtonLabel($('chat-refresh-agents'), t.chatRefreshAgents)
  setButtonLabel($('sp-menu-reconnect'), t.reconnect)
  const detachBtn = $<HTMLButtonElement>('sp-detach-all')
  detachBtn.disabled = next.attachedTabs.length === 0
  setButtonLabel(detachBtn, lang === 'zh' ? '断开全部受控页' : 'Detach all controlled tabs')
  detachBtn.title = t.detachAll

  $('tab-chat').textContent = t.tabChat
  $('lbl-tab-activity').textContent = t.tabActivity
  const tabFlowsEl = $('tab-workflows')
  $('lbl-tab-workflows').textContent = t.tabWorkflows
  const isRecording = Boolean(next.codegen?.active)
  tabFlowsEl.classList.toggle('has-dot', isRecording)
  tabFlowsEl.classList.toggle('dot-rec', isRecording)

  $('wf-sub-shortcuts').textContent = t.wfSaved
  const subRecordEl = $('wf-sub-record')
  $('lbl-wf-record').textContent = t.tabRecord
  subRecordEl.classList.toggle('has-dot', isRecording)
  subRecordEl.classList.toggle('dot-rec', isRecording)

  $('lbl-tab-security').textContent = t.tabSecurity
  $('sp-tabs-count').textContent = String(next.attachedTabs.length)
  $('tabs-heading').textContent = t.activeTabsHeading
  $('sp-organize-tabs').textContent = t.organizeTabs
  $('act-clear').textContent = t.clearActivity

  const errs = next.recentErrors ?? []
  const nets = next.recentFailedRequests ?? []
  chatCtrl.onStateChanged(lang, next.connected, { errors: errs, failedRequests: nets })
  workflowsCtrl.setLanguage(lang)
  workflowsCtrl.flows.setPaused(next.config.paused)

  const paused = next.config.paused
  const status = paused ? 'paused' : next.connected ? 'on' : ''
  $('sp-dot').className = 'dot ' + status
  const statusEl = $('sp-status')
  statusEl.textContent = paused ? t.statusPaused : !next.connected ? t.statusOffline
    : next.transport === 'native' ? t.statusNative : t.statusWs
  statusEl.className = 'status ' + status
  const pauseBtn = $('sp-pause')
  if (pauseBtn.dataset.paused !== String(paused)) {
    pauseBtn.dataset.paused = String(paused)
    pauseBtn.innerHTML = (paused ? PLAY_ICON_SVG : PAUSE_ICON_SVG) + '<span class="btn-label"></span>'
  }
  setButtonLabel(pauseBtn, paused ? t.resume : t.pause)
  pauseBtn.classList.toggle('warn', paused)
  pauseBtn.hidden = !next.connected && !paused

  const isChatTab = activeTab === 'chat'
  const isActivityTab = activeTab === 'activity'
  const isWorkflowsTab = activeTab === 'workflows'
  const isSecurityTab = activeTab === 'security'

  $('tab-chat').classList.toggle('active', isChatTab)
  $('tab-activity').classList.toggle('active', isActivityTab)
  $('tab-workflows').classList.toggle('active', isWorkflowsTab)
  $('tab-security').classList.toggle('active', isSecurityTab)

  $('wf-sub-shortcuts').classList.toggle('active-pill', flowsSubTab === 'shortcuts')
  $('wf-sub-record').classList.toggle('active-pill', flowsSubTab === 'record')
  document.querySelectorAll('.tabs .tab-btn').forEach((el) => el.setAttribute('aria-pressed', String(el.classList.contains('active'))))
  $('wf-sub-shortcuts').setAttribute('aria-pressed', String(flowsSubTab === 'shortcuts'))
  $('wf-sub-record').setAttribute('aria-pressed', String(flowsSubTab === 'record'))
  $('wf-shortcuts-pane').style.display = flowsSubTab === 'shortcuts' ? '' : 'none'
  $('wf-record-pane').style.display = flowsSubTab === 'record' ? '' : 'none'
  const viewingFlows = isWorkflowsTab && flowsSubTab === 'shortcuts'
  $('wf-run-strip').hidden = viewingFlows
  workflowsCtrl.flows.setVisible(viewingFlows)

  $('sp-main').classList.toggle('chat-mode', isChatTab)
  $('chat-section').style.display = isChatTab ? 'flex' : 'none'
  $('tabs-section').style.display = isActivityTab ? '' : 'none'
  $('feed-section').style.display = isActivityTab ? '' : 'none'
  $('workflows-section').style.display = isWorkflowsTab ? '' : 'none'
  $('security-section').style.display = isSecurityTab ? '' : 'none'

  if (isChatTab) {
    return
  }
  if (isWorkflowsTab) {
    if (flowsSubTab === 'record') {
      renderRecordPanel(next)
    }
    return
  }
  if (isSecurityTab) {
    renderSecurityPanel(next)
    return
  }

  $('sp-organize-tabs').hidden = !next.attachedTabs.length
  const tabsEl = $('sp-tabs')
  tabsEl.innerHTML = ''
  if (next.attachedTabs.length === 0) {
    tabsEl.className = 'empty-box'
    tabsEl.textContent = t.noTabsShort
  } else {
    tabsEl.className = ''
    for (const tab of next.attachedTabs) {
      const card = document.createElement('div')
      card.className = 'card'
      const title = tab.title === tab.url ? t.untitled : displayLabel(tab.title) || t.untitled
      card.innerHTML = `<div class="entry-head"><span>${escapeHtml(title)}</span><span class="ok">CDP</span></div><div class="detail">${escapeHtml(pageLabel(tab.url))}</div>`
      tabsEl.appendChild(card)
    }
  }

  const heading = $('feed-heading')
  const feedEl = $('sp-feed')
  feedEl.innerHTML = ''
  heading.textContent = t.activityHeading
  const entries = [...next.recentActivity].reverse()
  if (!entries.length) {
    feedEl.className = 'empty-box'
    feedEl.textContent = t.waitingCommands
    return
  }
  feedEl.className = ''
  for (const item of entries) {
    const card = document.createElement('div')
    card.className = 'timeline-row'
    const dur = item.durationMs !== undefined ? ` (${item.durationMs}ms)` : ''
    const action = actionLabel(item.action, lang)
    const detail = item.detail
    const mark = item.status === 'ok' ? '✓' : item.status === 'error' ? '!' : 'i'
    const statusText = item.status === 'ok' ? (lang === 'zh' ? '成功' : 'Success')
      : item.status === 'error' ? (lang === 'zh' ? '失败' : 'Failed') : (lang === 'zh' ? '信息' : 'Info')
    card.innerHTML =
      `<span class="marker ${item.status}"><span class="sr-only">${statusText}</span><span aria-hidden="true">${mark}</span></span>` +
      `<div><strong>${escapeHtml(action)}</strong><span class="time">${dur}</span>` +
      (detail ? `<div class="detail">${escapeHtml(detail)}</div>` : '') +
      `</div><time class="time">${fmtTime(item.timestamp)}</time>`
    feedEl.appendChild(card)
  }
}

async function refresh(): Promise<void> {
  const s = await safeSendMessage<ExtensionState>({ type: 'browserpilot:get-state' })
  if (s) render(s)
}

$('tab-chat').addEventListener('click', () => {
  closeAllCustomSelects()
  activeTab = 'chat'
  if (state) render(state)
  chatCtrl.onTabActivated()
})
$('tab-activity').addEventListener('click', () => {
  closeAllCustomSelects()
  activeTab = 'activity'
  if (state) render(state)
})
$('tab-workflows').addEventListener('click', () => {
  closeAllCustomSelects()
  activeTab = 'workflows'
  if (state) render(state)
  if (flowsSubTab === 'shortcuts') void workflowsCtrl.refreshShortcuts()
})
$('wf-sub-shortcuts').addEventListener('click', () => {
  flowsSubTab = 'shortcuts'
  if (state) render(state)
  void workflowsCtrl.refreshShortcuts()
})
$('wf-sub-record').addEventListener('click', () => {
  flowsSubTab = 'record'
  if (state) render(state)
})
$('tab-security').addEventListener('click', () => {
  closeAllCustomSelects()
  activeTab = 'security'
  activeSite = null
  void refreshSite()
  if (state) render(state)
  const drawer = document.getElementById('sec-agents-drawer') as HTMLDetailsElement | null
  if (drawer?.open) void workflowsCtrl.refreshAgents()
})

async function sendRecordingCommand(action: 'start' | 'stop' | 'assert'): Promise<void> {
  const result = await safeSendMessage<{ ok: boolean }>({ type: `browserpilot:codegen-${action}` })
  const error = $('rec-error')
  error.textContent = result?.ok ? '' : MESSAGES[resolveLang(state?.config.language)].recordFailed
  error.style.display = result?.ok ? 'none' : 'block'
  await refresh()
}

$('rec-toggle').addEventListener('click', () => {
  void sendRecordingCommand(state?.codegen?.active ? 'stop' : 'start')
})
$('rec-assert').addEventListener('click', () => void sendRecordingCommand('assert'))
$('rec-code-block').addEventListener('toggle', () => {
  if (state && $<HTMLDetailsElement>('rec-code-block').open) renderRecordPanel(state)
})
$('rec-clear').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:codegen-clear' }).then(() => refresh())
})
$('fmt-pw').addEventListener('click', () => {
  codeFormat = 'playwright'
  if (state) render(state)
})
$('fmt-bp').addEventListener('click', () => {
  codeFormat = 'browserpilot'
  if (state) render(state)
})
$('fmt-skill').addEventListener('click', () => {
  codeFormat = 'skill'
  if (state) render(state)
})
$('fmt-batch').addEventListener('click', () => {
  codeFormat = 'batch'
  if (state) render(state)
})
$('rec-copy').addEventListener('click', () => {
  const steps = state?.codegen?.steps ?? []
  if (!steps.length) return
  const code = formatStepsAsCode(steps, codeFormat)
  void navigator.clipboard?.writeText(code)
  const lang = resolveLang(state?.config.language)
  $('rec-copy').textContent = MESSAGES[lang].copied
  setTimeout(() => {
    if (state) $('rec-copy').textContent = MESSAGES[resolveLang(state.config.language)].recordCopy
  }, 1100)
})

$('rec-export').addEventListener('click', () => {
  const steps = state?.codegen?.steps ?? []
  const lang = resolveLang(state?.config.language)
  if (!steps.length) {
    $('rec-export').textContent = MESSAGES[lang].noExportableSteps
    setTimeout(() => {
      if (state) $('rec-export').textContent = MESSAGES[resolveLang(state.config.language)].exportFlow
    }, 1200)
    return
  }
  downloadFlowJson('BrowserPilot Recorded Workflow', buildBatchSteps(steps))
  $('rec-export').textContent = MESSAGES[lang].exported
  setTimeout(() => {
    if (state) $('rec-export').textContent = MESSAGES[resolveLang(state.config.language)].exportFlow
  }, 1200)
})

function wireInlineSaveShortcut(opts: {
  openBtnId: string
  barId: string
  inputId: string
  confirmBtnId: string
  cancelBtnId: string
  errorId: string
  getSteps: () => Array<Record<string, unknown>>
  description: string
}): void {
  const showErr = (msg: string) => {
    const errEl = $(opts.errorId)
    errEl.textContent = msg
    errEl.style.display = msg ? 'block' : 'none'
  }
  const closeBar = () => {
    $(opts.barId).style.display = 'none'
    $<HTMLInputElement>(opts.inputId).value = ''
    showErr('')
  }

  $(opts.openBtnId).addEventListener('click', () => {
    const lang = resolveLang(state?.config.language)
    const steps = opts.getSteps()
    if (!steps.length) {
      $(opts.openBtnId).textContent = MESSAGES[lang].noExportableSteps
      setTimeout(() => {
        if (state) $(opts.openBtnId).textContent = MESSAGES[resolveLang(state.config.language)].saveAsShortcut
      }, 1200)
      return
    }
    const bar = $(opts.barId)
    const opening = bar.style.display !== 'flex'
    bar.style.display = opening ? 'flex' : 'none'
    showErr('')
    if (opening) $<HTMLInputElement>(opts.inputId).focus()
  })

  $(opts.cancelBtnId).addEventListener('click', closeBar)

  const submit = async () => {
    const lang = resolveLang(state?.config.language)
    const name = $<HTMLInputElement>(opts.inputId).value.trim()
    const steps = opts.getSteps()
    if (!name || !steps.length) {
      showErr(MESSAGES[lang].shortcutNamePh)
      return
    }
    showErr('')
    try {
      await daemonFetchJson('/api/shortcuts', {
        method: 'POST',
        body: { name, description: opts.description, steps },
      })
      closeBar()
      void chatCtrl.refreshShortcuts()
      void workflowsCtrl.refreshShortcuts()
      $(opts.openBtnId).textContent = MESSAGES[lang].shortcutSaved
      setTimeout(() => {
        if (state) $(opts.openBtnId).textContent = MESSAGES[resolveLang(state.config.language)].saveAsShortcut
      }, 1400)
    } catch (err) {
      showErr(err instanceof Error ? err.message : String(err))
    }
  }

  $(opts.confirmBtnId).addEventListener('click', () => void submit())
  $<HTMLInputElement>(opts.inputId).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      void submit()
    } else if (e.key === 'Escape') {
      closeBar()
    }
  })
}

wireInlineSaveShortcut({
  openBtnId: 'rec-save-sc',
  barId: 'rec-sc-bar',
  inputId: 'rec-sc-name',
  confirmBtnId: 'rec-sc-confirm',
  cancelBtnId: 'rec-sc-cancel',
  errorId: 'rec-sc-error',
  description: 'Saved from Side Panel Recorder',
  getSteps: () => buildBatchSteps(state?.codegen?.steps ?? []),
})

$('act-clear').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:clear-activity' }).then(() => refresh())
})

function setApprovalMode(mode: ApprovalMode): void {
  void safeSendMessage({ type: 'browserpilot:update-config', patch: { approvalMode: mode } }).then(() => refresh())
}
$('appr-off').addEventListener('click', () => setApprovalMode('off'))
$('appr-high').addEventListener('click', () => setApprovalMode('high-risk'))
$('appr-strict').addEventListener('click', () => setApprovalMode('strict'))

$('sec-profile-save').addEventListener('click', () => {
  const val = $<HTMLInputElement>('sec-profile-input').value.trim()
  const lang = resolveLang(state?.config.language)
  void safeSendMessage({ type: 'browserpilot:update-config', patch: { profileLabel: val } }).then(() => {
    $('sec-profile-save').textContent = MESSAGES[lang].saved
    setTimeout(() => {
      if (state) $('sec-profile-save').textContent = MESSAGES[resolveLang(state.config.language)].save
    }, 1000)
    void refresh()
  })
})

function addDomainRule(kind: 'blocked' | 'allowed', rawInput: string): void {
  if (!state) return
  const normalized = rawInput.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0]
  if (!normalized) return
  const rules = state.config.domainRules
  const list = kind === 'blocked' ? rules.blockedDomains : rules.allowedDomains
  if (list.includes(normalized)) return
  const nextRules =
    kind === 'blocked'
      ? { ...rules, blockedDomains: [...rules.blockedDomains, normalized] }
      : { ...rules, allowedDomains: [...rules.allowedDomains, normalized] }
  void safeSendMessage({ type: 'browserpilot:update-config', patch: { domainRules: nextRules } }).then(() => refresh())
}

$('sec-blocked-add').addEventListener('click', () => {
  const inp = $<HTMLInputElement>('sec-blocked-input')
  addDomainRule('blocked', inp.value)
  inp.value = ''
})
$('sec-allowed-add').addEventListener('click', () => {
  const inp = $<HTMLInputElement>('sec-allowed-input')
  addDomainRule('allowed', inp.value)
  inp.value = ''
})
$('sec-block-current').addEventListener('click', () => {
  const expected = activeSite?.hostname
  void safeSendMessage<{ hostname?: string | null }>({ type: 'browserpilot:get-active-domain' }).then((res) => {
    if (expected && res?.hostname === expected) addDomainRule('blocked', expected)
    else void refreshSite()
  })
})

$('sp-lang').addEventListener('click', () => {
  const curr = resolveLang(state?.config.language)
  const nextLang: ExtensionLanguage = curr === 'zh' ? 'en' : 'zh'
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { language: nextLang },
  }).then(() => refresh())
})

$('sp-theme').addEventListener('click', () => {
  if (!state) return
  const nextTheme = state.config.theme === 'light' ? 'dark' : 'light'
  document.documentElement.dataset.theme = nextTheme
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { theme: nextTheme },
  }).then(() => refresh())
})
$('sp-pick').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:start-picker' })
})
$('sp-pause').addEventListener('click', () => {
  if (!state) return
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { paused: !state.config.paused },
  }).then(() => refresh())
})
const detachDialog = $<HTMLDialogElement>('detach-dialog')
$('sp-detach-all').addEventListener('click', () => {
  const lang = resolveLang(state?.config.language)
  $('detach-title').textContent = lang === 'zh' ? '断开全部受控页？' : 'Detach all controlled tabs?'
  $('detach-detail').textContent = lang === 'zh'
    ? '正在运行的操作可能会中断。网页会保持打开。'
    : 'Running actions may be interrupted. Your tabs will stay open.'
  $('detach-cancel').textContent = lang === 'zh' ? '取消' : 'Cancel'
  $('detach-confirm').textContent = MESSAGES[lang].detachAll
  detachDialog.returnValue = ''
  detachDialog.showModal()
})
detachDialog.addEventListener('close', () => {
  $('sp-more').focus()
  if (detachDialog.returnValue === 'detach') {
    void safeSendMessage({ type: 'browserpilot:detach-all' }).then(() => refresh())
  }
})
$('sp-organize-tabs').addEventListener('click', () => {
  const lang = resolveLang(state?.config.language)
  void safeSendMessage({ type: 'browserpilot:organize-tabs', strategy: 'domain' }).then(() => {
    $('sp-organize-tabs').textContent = MESSAGES[lang].organizedTabs
    setTimeout(() => {
      if (state) $('sp-organize-tabs').textContent = MESSAGES[resolveLang(state.config.language)].organizeTabs
    }, 1200)
    void refresh()
  })
})

$('sp-menu').addEventListener('click', (event) => {
  if (event.target instanceof Element && event.target.closest('button') && $('sp-menu').matches(':popover-open')) {
    $('sp-menu').hidePopover()
  }
})
$('sp-menu-reconnect').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:reconnect' }).then(() => setTimeout(refresh, 350))
})
$('sp-opt-auto-attach').addEventListener('change', (e) => {
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { autoAttach: (e.target as HTMLInputElement).checked },
  }).then(() => refresh())
})
$('sp-opt-highlights').addEventListener('change', (e) => {
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { showHighlights: (e.target as HTMLInputElement).checked },
  }).then(() => refresh())
})
$('sp-opt-cursor').addEventListener('change', (e) => {
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { showGhostCursor: (e.target as HTMLInputElement).checked },
  }).then(() => refresh())
})
$('sp-opt-groups').addEventListener('change', (e) => {
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { groupTabs: (e.target as HTMLInputElement).checked },
  }).then(() => refresh())
})
$('sp-reconnect').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:reconnect' }).then(() => setTimeout(refresh, 350))
})
$('sp-conn-save').addEventListener('click', () => {
  const daemonUrl = $<HTMLInputElement>('sp-inp-daemon-url').value.trim()
  const authToken = $<HTMLInputElement>('sp-inp-auth-token').value.trim()
  const lang = resolveLang(state?.config.language)
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { daemonUrl, authToken },
  }).then(() => {
    $('sp-conn-save').textContent = `${MESSAGES[lang].saved} ✓`
    setTimeout(() => {
      if (state) $('sp-conn-save').textContent = MESSAGES[resolveLang(state.config.language)].save
    }, 1200)
    void refresh()
  })
})
$('sp-ext-id-row').addEventListener('click', () => {
  const extId = state?.extensionId
  if (!extId) return
  void navigator.clipboard?.writeText(extId).catch(() => {})
  const lang = resolveLang(state?.config.language)
  $('sp-lbl-ext-id').textContent = `${MESSAGES[lang].copied} ✓`
  setTimeout(() => {
    if (state) $('sp-lbl-ext-id').textContent = MESSAGES[resolveLang(state.config.language)].extIdLabel
  }, 1100)
})

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'browserpilot:state-update' && msg.state) {
    render(msg.state as ExtensionState)
  }
})

void refresh()
