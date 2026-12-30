import type { ExtensionConfig, ExtensionState } from '@browserpilot/protocol'
import { mountGroupSetting } from '../group-settings.js'
import { MESSAGES, resolveLang } from '../i18n.js'
import { getSitePolicy, normalizeDomainPattern } from '../site-rules.js'
import { getActiveTabContext, safeSendMessage } from './api.js'

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const input = (id: string) => $<HTMLInputElement>(id)
const cues = {
  glow: 'showEdgeGlow', cursor: 'showGhostCursor', highlights: 'showHighlights',
  captions: 'showActionCaptions', animations: 'showAnimations',
} as const
const switches = { ...cues, 'auto-attach': 'autoAttach', 'auto-release': 'autoRelease' } as const
const choices = {
  approvalMode: { 'appr-off': 'off', 'appr-high': 'high-risk', 'appr-strict': 'strict' },
  theme: { 'theme-system': 'system', 'theme-light': 'light', 'theme-dark': 'dark' },
  language: { 'lang-zh': 'zh', 'lang-en': 'en' },
} as const
const lists = { blocked: 'blockedDomains', allowed: 'allowedDomains', trusted: 'trustedDomains' } as const
type List = keyof typeof lists
const listKinds = Object.keys(lists) as List[]

function setText(id: string, text: string): void {
  const el = $(id)
  if (el.textContent !== text) el.textContent = text
}

export function mountSettings(isActive: () => boolean, refresh: () => Promise<void>) {
  let state: ExtensionState | undefined
  let current: { site: URL; tabId: number } | null = null
  let siteRevision = 0
  let savingSite = false
  const siteSwitch = input('sec-site-enabled')
  const editPolicy = $('sec-policy-edit')
  const error = $('settings-error')
  const lang = () => resolveLang(state?.config.language)
  const zh = () => lang() === 'zh'

  // A disclosure near the bottom can otherwise open entirely below the fold.
  for (const section of document.querySelectorAll<HTMLDetailsElement>('#security-section details.setting')) {
    section.addEventListener('toggle', () => {
      if (!section.open || !isActive()) return
      const area = section.closest('main')!
      section.scrollIntoView({ block: section.offsetHeight > area.clientHeight ? 'start' : 'nearest' })
    })
  }

  function showError(text: string): void {
    error.textContent = text
    error.hidden = !text
    if (text) error.scrollIntoView({ block: 'nearest' })
  }

  async function request(message: object): Promise<boolean> {
    showError('')
    const result = await safeSendMessage<{ ok: boolean; changed?: boolean }>(message)
    await refresh()
    if (result?.ok) return true
    if (state) render(state)
    showError(result?.changed
      ? (zh() ? '当前网页或规则已变更，请检查后重试。' : 'The site or its rules changed. Review and try again.')
      : (zh() ? '未能更新设置，请重试。' : 'Could not update settings. Try again.'))
    return false
  }

  const save = (patch: Partial<ExtensionConfig>) => request({ type: 'browserpilot:update-config', patch })
  const renderGroupSetting = mountGroupSetting($<HTMLSelectElement>('sp-opt-groups'), save)

  function renderSite(): void {
    if (!state) return
    const { domainRules, approvalMode } = state.config
    const site = current?.site
    const policy = site && getSitePolicy(site, domainRules)
    const t = MESSAGES[lang()]
    const mode = approvalMode === 'strict' ? t.approvalStrict : approvalMode === 'high-risk' ? t.approvalHighRisk : t.approvalOff
    setText('sec-current-heading', zh() ? '当前网站' : 'Current site')
    setText('sec-access', zh() ? '允许 AI 操作' : 'Allow AI control')
    const host = $('sec-host')
    if (!site) {
      setText('sec-host', zh() ? '请切换到普通网页' : 'Switch to a web page')
    } else if (host.textContent !== site.hostname) {
      // Keep domain labels together on narrow screens without altering copied text.
      host.replaceChildren()
      for (const label of site.hostname.split(/(?<=\.)/)) host.append(label, document.createElement('wbr'))
    }
    siteSwitch.checked = !!policy?.allowed
    siteSwitch.disabled = savingSite || !site || !!policy?.wildcardBlock
    let hint = ''
    if (policy?.wildcardBlock) {
      hint = (zh() ? '已被规则禁止 · ' : 'Blocked by ') + policy.wildcardBlock
    } else if (policy?.outsideAllowlist) {
      hint = zh() ? '不在允许列表中，开启后将添加此网站。' : 'Turn on to add this site to the allowed list.'
    } else if (policy && !policy.allowed) {
      hint = zh() ? '已禁止 AI 操作此网站' : 'AI control is blocked on this site'
    } else if (policy?.trusted) {
      hint = zh() ? '已信任，重要操作仍需确认' : 'Trusted site · critical actions still ask'
    } else if (site) {
      hint = (zh() ? '沿用全局设置 · ' : 'Global setting · ') + mode
    }
    setText('sec-policy', hint)
    editPolicy.hidden = !(policy?.wildcardBlock || (policy?.allowed && policy.trusted))
    if (!editPolicy.hidden) {
      editPolicy.setAttribute('aria-controls', 'sec-rules')
      editPolicy.dataset.list = policy?.wildcardBlock ? 'blocked' : 'trusted'
      setText('sec-policy-edit', policy?.wildcardBlock ? (zh() ? '管理规则' : 'Edit rules') : (zh() ? '管理信任' : 'Manage'))
    }
  }

  const listTab = (kind: List) => $('sec-' + kind + '-heading')
  function selectList(active: List, focus = false): void {
    for (const kind of listKinds) {
      const selected = kind === active
      const tab = listTab(kind)
      tab.classList.toggle('active-pill', selected)
      tab.tabIndex = selected ? 0 : -1
      tab.setAttribute('aria-selected', String(selected))
      $('sec-' + kind + '-panel').hidden = !selected
    }
    if (focus) listTab(active).focus()
  }
  selectList('blocked')
  for (const [index, kind] of listKinds.entries()) {
    const tab = listTab(kind)
    tab.addEventListener('click', () => selectList(kind))
    tab.addEventListener('keydown', event => {
      const count = listKinds.length
      const next = event.key === 'ArrowRight' ? (index + 1) % count :
        event.key === 'ArrowLeft' ? (index + count - 1) % count :
        event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : null
      if (next === null) return
      event.preventDefault()
      selectList(listKinds[next], true)
    })
  }
  editPolicy.addEventListener('click', () => {
    if (editPolicy.hidden) return
    const section = $<HTMLDetailsElement>('sec-rules')
    section.open = true
    selectList(editPolicy.dataset.list === 'trusted' ? 'trusted' : 'blocked', true)
    section.scrollIntoView({ block: 'nearest' })
  })

  async function refreshSite(): Promise<void> {
    if (!isActive()) return
    const revision = ++siteRevision
    const tab = await getActiveTabContext()
    if (revision !== siteRevision || !isActive()) return
    current = tab?.tabId && tab.url && /^https?:\/\//i.test(tab.url) && URL.canParse(tab.url)
      ? { site: new URL(tab.url), tabId: tab.tabId } : null
    renderSite()
  }

  chrome.tabs?.onActivated?.addListener(() => void refreshSite())
  chrome.tabs?.onUpdated?.addListener((_id, change, tab) => {
    if (tab.active && (change.url || change.status === 'complete')) void refreshSite()
  })
  chrome.windows?.onFocusChanged?.addListener(() => void refreshSite())

  siteSwitch.addEventListener('change', async () => {
    if (!current || savingSite) return
    savingSite = true
    siteSwitch.disabled = true
    try {
      await request({
        type: 'browserpilot:set-site-access', hostname: current.site.hostname,
        tabId: current.tabId, enabled: siteSwitch.checked,
      })
    } finally {
      savingSite = false
      await refreshSite()
    }
  })

  for (const [id, key] of Object.entries(switches)) {
    const toggle = input('sp-opt-' + id)
    toggle.addEventListener('change', () => void save({ [key]: toggle.checked }))
  }
  for (const [key, options] of Object.entries(choices)) {
    for (const [id, value] of Object.entries(options)) {
      $(id).addEventListener('click', () => void save({ [key]: value }))
    }
  }

  function editRule(kind: List, domain: string, remove: boolean): Promise<boolean> {
    return request({ type: 'browserpilot:edit-site-rule', list: lists[kind], domain, remove })
  }

  for (const kind of ['blocked', 'allowed'] as const) {
    const field = input('sec-' + kind + '-input')
    field.addEventListener('input', () => field.setCustomValidity(''))
    $('sec-' + kind + '-form').addEventListener('submit', async event => {
      event.preventDefault()
      const value = field.value
      const domain = normalizeDomainPattern(value)
      const duplicate = domain && state?.config.domainRules[lists[kind]].includes(domain)
      if (!domain || duplicate) {
        field.setCustomValidity(duplicate
          ? (zh() ? '该网站已在列表中' : 'Already in this list')
          : (zh() ? '请输入域名或 *.example.com 格式的规则' : 'Enter a domain or a pattern like *.example.com'))
        field.reportValidity()
        return
      }
      if (await editRule(kind, domain, false) && field.value === value) field.value = ''
    })
  }

  function renderChips(kind: List, domains: string[]): void {
    const box = $('sec-' + kind + '-chips')
    const key = JSON.stringify([lang(), domains])
    if (box.dataset.key === key) return
    box.dataset.key = key
    box.replaceChildren()
    for (const domain of domains) {
      const chip = document.createElement('span')
      chip.className = 'chip ' + kind
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.dataset.remove = domain
      remove.title = (zh() ? '移除 ' : 'Remove ') + domain
      remove.setAttribute('aria-label', remove.title)
      remove.textContent = '×'
      remove.addEventListener('click', () => void editRule(kind, domain, true))
      chip.append(domain, remove)
      box.appendChild(chip)
    }
  }

  // Background activity can refresh the panel while the user edits connection fields.
  const drafts = new Set<string>()
  const fields = {
    'sec-profile-input': 'profileLabel',
    'sp-inp-daemon-url': 'daemonUrl',
    'sp-inp-auth-token': 'authToken',
  } as const
  for (const id of Object.keys(fields)) $(id).addEventListener('input', () => drafts.add(id))

  function feedback(id: string, message: string): void {
    const el = $(id)
    el.dataset.feedback = message
    el.textContent = message
    setTimeout(() => {
      delete el.dataset.feedback
      if (state) renderConnection(state)
    }, 1200)
  }

  function bindSave(button: string, ids: Array<keyof typeof fields>): void {
    $(button).addEventListener('click', async () => {
      const patch: Partial<ExtensionConfig> = {}
      for (const id of ids) patch[fields[id]] = input(id).value.trim()
      if (await save(patch)) {
        for (const id of ids) if (input(id).value.trim() === patch[fields[id]]) drafts.delete(id)
        feedback(button, MESSAGES[lang()].saved)
      }
    })
  }
  bindSave('sec-profile-save', ['sec-profile-input'])
  bindSave('sp-conn-save', ['sp-inp-daemon-url', 'sp-inp-auth-token'])
  $('sp-reconnect').addEventListener('click', () => void request({ type: 'browserpilot:reconnect' }))
  $('sp-ext-id-row').addEventListener('click', async () => {
    if (!state) return
    try {
      await navigator.clipboard.writeText(state.extensionId)
      feedback('sp-lbl-ext-id', MESSAGES[lang()].copied)
    } catch {
      showError(zh() ? '复制失败，请重试。' : 'Could not copy the ID. Try again.')
    }
  })

  function renderConnection(next: ExtensionState): void {
    const t = MESSAGES[lang()]
    setText('sp-lbl-agents', t.localAgentsHeading)
    setText('sp-lbl-advanced', zh() ? '高级设置' : 'Advanced settings')
    setText('sp-lbl-connection', zh() ? '本地服务与连接' : 'Local connection')
    setText('sec-connection-value', next.connected ? t.statusNative : next.connecting ? t.statusConnecting : t.statusOffline)
    setText('sec-profile-heading', t.profileLabelHeading)
    input('sec-profile-input').placeholder = t.profileLabelPlaceholder
    setText('sp-lbl-daemon-url', t.daemonUrlLabel)
    setText('sp-lbl-auth-token', t.authTokenLabel)
    input('sp-inp-auth-token').placeholder = t.authTokenPlaceholder
    for (const [id, key] of Object.entries(fields)) {
      if (!drafts.has(id) && document.activeElement !== input(id)) input(id).value = next.config[key] ?? ''
    }
    for (const id of ['sp-conn-save', 'sec-profile-save']) setText(id, $(id).dataset.feedback ?? t.save)
    setText('sp-reconnect', t.reconnect)
    setText('sp-lbl-ext-id', $('sp-lbl-ext-id').dataset.feedback ?? t.extIdLabel)
    $('sp-ext-id-row').title = zh() ? '复制扩展 ID' : 'Copy extension ID'
    setText('sp-ext-id', next.extensionId)
  }

  function render(next: ExtensionState): void {
    state = next
    const cn = zh()
    const t = MESSAGES[lang()]
    const config = next.config
    const mode = config.approvalMode ?? 'off'
    const { blockedDomains, allowedDomains, trustedDomains = [] } = config.domainRules
    renderSite()
    setText('sec-permissions-heading', cn ? '安全与权限' : 'Security & permissions')
    setText('sec-prefs-heading', cn ? '外观与偏好' : 'Appearance & preferences')
    setText('sec-more-heading', cn ? '更多' : 'More')
    setText('sec-approval-heading', t.securityApprovalHeading)
    setText('appr-off', t.approvalOff)
    setText('appr-high', t.approvalHighRisk)
    setText('appr-strict', t.approvalStrict)
    setText('sec-approval-desc', mode === 'strict' ? t.approvalDescStrict :
      mode === 'high-risk' ? t.approvalDescHighRisk : t.approvalDescOff)
    setText('sec-approval-required', cn ? '识别到付款、转账、下单或删除时，每次都要确认，包括已信任的网站。'
      : 'Detected payments, transfers, orders and deletions always require confirmation, even on trusted sites.')

    setText('sec-site-access-heading', t.siteAccessHeading)
    const domains = new Set([...blockedDomains, ...allowedDomains, ...trustedDomains].map(d => d.trim().toLowerCase()))
    const count = domains.size
    setText('sec-rules-count', !count ? (cn ? '暂无规则' : 'No rules')
      : cn ? count + ' 个网站' : count + (count === 1 ? ' site' : ' sites'))
    setText('sec-blocked-hint', cn ? 'AI 无法操作这些网站。禁止规则优先于允许和信任。'
      : 'AI cannot control these sites. Blocking overrides both access and trust.')
    setText('sec-allowed-hint', t.allowedDomainsHint)
    setText('sec-trusted-hint', t.trustedHint)
    for (const kind of ['allowed', 'blocked']) {
      input('sec-' + kind + '-input').placeholder = t.domainInputPlaceholder
      setText('sec-' + kind + '-add', t.addDomain)
    }
    const labels = { blocked: t.blockedHeading, allowed: t.allowedHeading, trusted: t.trustedHeading }
    for (const kind of listKinds) {
      const entries = config.domainRules[lists[kind]] ?? []
      setText('sec-' + kind + '-heading', labels[kind] + (entries.length ? ' ' + entries.length : ''))
      renderChips(kind, entries)
    }

    setText('sp-lbl-auto-attach', cn ? t.autoAttach : 'Auto-attach tabs')
    $('sp-row-auto-attach').title = t.autoAttachTip
    setText('sp-lbl-auto-release', cn ? '任务结束后自动释放控制' : 'Auto-release after tasks')
    $('sp-row-auto-release').title = t.autoReleaseTip
    setText('sp-lbl-groups', t.groupTabs)
    setText('sp-groups-hint', renderGroupSetting(config, t))
    setText('sp-lbl-lang', cn ? '界面语言' : 'Language')
    setText('sp-lbl-theme', cn ? '外观主题' : 'Theme')
    setText('theme-system', cn ? '跟随系统' : 'System')
    setText('theme-dark', t.themeDark)
    setText('theme-light', t.themeLight)
    for (const [key, options] of Object.entries(choices)) {
      const group = key as keyof typeof choices
      for (const [id, value] of Object.entries(options)) {
        const selected = value === (config[group] ?? (group === 'language' ? lang() : 'off'))
        $(id).classList.toggle('active-pill', selected)
        $(id).setAttribute('aria-pressed', String(selected))
        if (selected) setText('sec-' + (group === 'approvalMode' ? 'approval' : group) + '-value', $(id).textContent!)
      }
    }
    setText('sp-lbl-cues', cn ? '控制提示' : 'Control cues')
    setText('sp-lbl-glow', cn ? '页面边缘光晕' : 'Page edge glow')
    setText('sp-lbl-cursor', t.ghostCursor)
    setText('sp-lbl-highlights', t.highlights)
    setText('sp-lbl-captions', cn ? '操作文字提示' : 'Action captions')
    setText('sp-lbl-animations', cn ? '动画效果' : 'Animations')
    setText('sec-cues-hint', cn ? '控制期间始终保留暂停和接管按钮。' : 'Pause and take over remain available during control.')
    for (const [id, key] of Object.entries(switches)) input('sp-opt-' + id).checked = config[key] !== false
    const total = Object.keys(cues).length
    const enabled = Object.values(cues).filter(key => config[key] !== false).length
    setText('sec-cues-count', enabled === total ? (cn ? '全部开启' : 'All on') :
      enabled === 0 ? (cn ? '全部关闭' : 'All off') : (cn ? '已开启 ' : '') + enabled + ' / ' + total)
    renderConnection(next)
  }

  return {
    render,
    activate() {
      current = null
      showError('')
      void refreshSite()
    },
  }
}
