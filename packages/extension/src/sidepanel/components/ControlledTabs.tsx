import { render } from 'preact'
import { useState } from 'preact/hooks'
import type { ActivityLogEntry, ExtensionLanguage, TabInfo } from '@browserpilot/protocol'
import { MESSAGES } from '../../i18n.js'
import { displayLabel, pageLabel } from '../../page-label.js'
import { getDaemonConnection, safeSendMessage } from '../api.js'
import { actionLabel } from '../flow-copy.js'

function ControlledTab({ tab, lang, running }: { tab: TabInfo; lang: ExtensionLanguage; running: () => boolean }) {
  const zh = lang === 'zh'
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const title = tab.title === tab.url ? '' : displayLabel(tab.title)
  const site = pageLabel(tab.url)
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
    if (running()) {
      document.getElementById('tab-activity')?.click()
      return
    }
    setBusy(true)
    try {
      const conn = await getDaemonConnection()
      if (!conn?.clientId) throw new Error()
      if (running()) {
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
    <button class="controlled-focus" onClick={() => void focus()} title={zh ? '定位网页' : 'Go to tab'}>
      <span><strong>{title || site || MESSAGES[lang].untitled}</strong>{title && <small>{site}</small>}</span>
      <span aria-hidden="true">↗</span>
    </button>
    <button disabled={busy} onClick={() => void takeOver()}>
      {running() ? zh ? '查看任务' : 'View task' : zh ? '接管' : 'Take over'}
    </button>
    {error && <small class="error" role="alert">{error}</small>}
  </div>
}

export function renderControlledTabs(el: HTMLElement, tabs: TabInfo[], lang: ExtensionLanguage, entries: ActivityLogEntry[], taskTarget: () => number | undefined) {
  const zh = lang === 'zh'
  // A standalone CLI action has no side panel run ID. Keep it independent
  // from the agent timeline, even when both clients used the same page.
  const standalone = entries.filter(e => !e.runId && e.tabId !== undefined && tabs.some(t => t.tabId === e.tabId)
    && !e.action.includes('.') && e.action !== 'batch' && actionLabel(e.action, lang) !== e.action).slice(-4).reverse()
  el.className = tabs.length ? '' : 'empty-box'
  render(tabs.length ? <>
    {tabs.map(t => <ControlledTab key={t.tabId} tab={t} lang={lang} running={() => taskTarget() === t.tabId} />)}
    {standalone.length > 0 && <div class="standalone-actions">
      <h2>{zh ? '近期浏览器操作' : 'Recent browser actions'}</h2>
      {standalone.map(entry => <div key={entry.id} class="standalone-row">
        <span>{actionLabel(entry.action, lang)}</span>
        <span class={entry.status}>{entry.status === 'error' ? zh ? '失败' : 'Failed' : zh ? '完成' : 'Done'}</span>
        <time>{new Date(entry.timestamp).toTimeString().slice(0, 8)}</time>
      </div>)}
    </div>}
  </> : <span>{MESSAGES[lang].noTabsShort}</span>, el)
}
