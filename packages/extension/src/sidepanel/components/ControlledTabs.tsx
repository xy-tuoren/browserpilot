import { render } from 'preact'
import { useState } from 'preact/hooks'
import type { ActivityLogEntry, ExtensionLanguage, ExtensionState } from '@browserpilot/protocol'
import { MESSAGES } from '../../i18n.js'
import { displayLabel, pageLabel } from '../../page-label.js'
import { getDaemonConnection, safeSendMessage } from '../api.js'
import { actionLabel, flowTitle } from '../flow-copy.js'
import type { PanelFlows } from '../flows.js'

type ControlledPage = ExtensionState['attachedTabs'][number]

function groupPages(tabs: ControlledPage[], localTask: (id: number) => string | undefined, zh: boolean) {
  const groups = new Map<string, ControlledPage[]>()
  for (const tab of tabs) {
    // Titles can repeat across tasks. Only fall back to Chrome's actual group
    // for pages from a worker that doesn't know their task.
    const key = tab.taskKey ? 'task-' + tab.taskKey
      : tab.groupId != null && tab.groupId >= 0 ? 'group-' + tab.windowId + '-' + tab.groupId : ''
    const pages = groups.get(key)
    if (pages) pages.push(tab)
    else groups.set(key, [tab])
  }
  return [...groups].map(([key, pages], i) => {
    if (!key) return { key, pages, label: groups.size === 1 ? '' : zh ? '其他页面' : 'Other pages' }
    const browserGroup = displayLabel(pages.find(t => t.groupTitle)?.groupTitle)
    // A manual group may include unrelated pages. A local chat on one page
    // should never rename the whole group.
    const label = pages[0].taskKey
      ? displayLabel(pages.find(t => t.taskLabel)?.taskLabel)
        || pages.map(t => localTask(t.tabId)).find(Boolean)
        || browserGroup || (zh ? '任务 ' : 'Task ') + (i + 1)
      : browserGroup || (zh ? '标签组 ' : 'Tab group ') + (i + 1)
    return { key, label, pages }
  })
}

export function PageMark({ tab, lang }: { tab?: ControlledPage; lang: ExtensionLanguage }) {
  if (!tab?.pageMark) return null
  const label = (lang === 'zh' ? '受控页面 ' : 'Controlled page ') + tab.pageMark
  return <span class="page-mark" aria-label={label} title={label}>{tab.pageMark}</span>
}

function ControlledTab({ tab, lang, task, latest, group }: {
  tab: ControlledPage; lang: ExtensionLanguage; task: () => string | undefined; latest?: string; group: string
}) {
  const zh = lang === 'zh'
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const title = tab.title === tab.url ? '' : displayLabel(tab.title)
  const site = pageLabel(tab.url)
  const name = title || site || MESSAGES[lang].untitled
  const localTask = task()
  const taskName = group || displayLabel(tab.taskLabel) || localTask
  const label = [taskName, tab.pageMark, name].filter(Boolean).join(' · ')
  const focusLabel = (zh ? '定位网页' : 'Go to tab') + ' · ' + label
  const control = localTask ? zh ? '查看任务' : 'View task' : zh ? '接管' : 'Take over'
  const context = [(!group && taskName) || latest, site !== name && site].filter(Boolean).join(' · ')
  const focus = async () => {
    try {
      const selected = await chrome.tabs.update(tab.tabId, { active: true })
      if (!selected) throw new Error()
      await chrome.windows.update(selected.windowId, { focused: true })
      setError('')
    } catch { setError(MESSAGES[lang].wfTargetMissing) }
  }
  const takeOver = async () => {
    if (busy) return
    if (task()) {
      document.getElementById('tab-activity')?.click()
      return
    }
    setBusy(true)
    try {
      const conn = await getDaemonConnection()
      if (!conn?.clientId) throw new Error()
      if (task()) {
        document.getElementById('tab-activity')?.click()
        return
      }
      const result = await safeSendMessage<{ ok: boolean }>({
        type: 'browserpilot:take-over-tab', clientId: conn.clientId, tabId: tab.tabId,
      })
      if (!result?.ok) throw new Error()
    } catch {
      setError(zh ? '无法确认接管。请检查页面及连接。' : 'Takeover not confirmed. Check the page and connection.')
    } finally { setBusy(false) }
  }
  return <div class="controlled-tab">
    <button class="controlled-focus" onClick={() => void focus()} title={focusLabel} aria-label={focusLabel}>
      <PageMark tab={tab} lang={lang} />
      <span class="controlled-page-info"><strong>{name}</strong>{context && <small>{context}</small>}</span>
      <span aria-hidden="true">↗</span>
    </button>
    <button disabled={busy} aria-label={control + ' · ' + label} onClick={() => void takeOver()}>
      {control}
    </button>
    {error && <small class="error" role="alert">{error}</small>}
  </div>
}

export function renderControlledTabs(el: HTMLElement, tabs: ControlledPage[], lang: ExtensionLanguage, entries: ActivityLogEntry[], panel: PanelFlows) {
  const zh = lang === 'zh'
  const task = (id: number) => {
    const flow = panel.current
    if (panel.busy && flow?.target.tabId === id) return flowTitle(flow.flow, lang)
    const chat = panel.agentTask
    if (panel.runningAgent && chat && (chat.tabId === id || entries.some(e => e.tabId === id && e.runId === chat.runId))) return chat.title
  }
  const latest = new Map<number, string>()
  for (const e of entries) {
    if (e.tabId == null) continue
    if (e.action === 'tab.attach' || e.action === 'tab.detach' || e.action === 'tab.detached') latest.delete(e.tabId)
    else if (!e.action.includes('.') && actionLabel(e.action, lang) !== e.action) latest.set(e.tabId, actionLabel(e.action, lang))
  }
  // A standalone CLI action has no side panel run ID. Keep it independent
  // from the agent timeline, even when both clients used the same page.
  const standalone = entries.filter(e => !e.runId && e.tabId !== undefined && tabs.some(t => t.tabId === e.tabId)
    && !e.action.includes('.') && e.action !== 'batch' && actionLabel(e.action, lang) !== e.action).slice(-4).reverse()
  el.className = tabs.length ? '' : 'empty-box'
  render(tabs.length ? <>
    {groupPages(tabs, task, zh).map(({ key, label, pages }) =>
      <section class="controlled-group" key={key} aria-label={label || undefined}>
        {label && <h3>
          <bdi title={label}>{label}</bdi>
          <span>{pages.length}{zh ? ' 页' : pages.length === 1 ? ' page' : ' pages'}</span>
        </h3>}
        {pages.map(t => <ControlledTab key={t.tabId} tab={t} lang={lang} task={() => task(t.tabId)}
          group={key && label} latest={latest.get(t.tabId)} />)}
      </section>)}
    {standalone.length > 0 && <div class="standalone-actions">
      <h2>{zh ? '近期浏览器操作' : 'Recent browser actions'}</h2>
      {standalone.map(entry => <div key={entry.id} class="standalone-row">
        <span><PageMark tab={tabs.find(t => t.tabId === entry.tabId)} lang={lang} /> {actionLabel(entry.action, lang)}</span>
        <span class={entry.status}>{entry.status === 'error' ? zh ? '失败' : 'Failed' : zh ? '完成' : 'Done'}</span>
        <time>{new Date(entry.timestamp).toTimeString().slice(0, 8)}</time>
      </div>)}
    </div>}
  </> : <span>{MESSAGES[lang].noTabsShort}</span>, el)
}
