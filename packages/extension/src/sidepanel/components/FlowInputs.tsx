import { render } from 'preact'
import { shortcutDateValue, type ExtensionLanguage } from '@browserpilot/protocol'
import { dateLabel, inputLabel } from '../shortcut-editor.js'
import { flowTitle } from '../flow-copy.js'
import type { FlowPreview } from '../flow-model.js'

/** A short-lived modal shared by slash commands, Run, Step through and Recheck.
 * Values never enter chat, the flow preview, or the panel's run history. */
export function askFlowInputs(flow: FlowPreview, names: string[], lang: ExtensionLanguage, recheck: boolean, sites: string[] = [], chosenPage?: string) {
  const zh = lang === 'zh'
  const now = new Date()
  const dates = new Map(flow.steps.flatMap(s => s.inputName && s.datePreset ? [[s.inputName, s.datePreset] as const] : []))
  const dialog = document.createElement('dialog')
  dialog.className = 'flow-dialog flow-inputs'
  dialog.setAttribute('aria-label', sites.length ? zh ? '确认目标网站' : 'Review destinations' : zh ? '本次运行参数' : 'Inputs for this run')
  document.body.append(dialog)
  return new Promise<Record<string, string> | null>(resolve => {
    let result: Record<string, string> | null = null
    dialog.addEventListener('close', () => {
      render(null, dialog)
      dialog.remove()
      resolve(result)
    }, { once: true })
    render(<form autoComplete="off" onSubmit={event => {
      event.preventDefault()
      const data = new FormData(event.currentTarget)
      result = Object.fromEntries(names.map(key => [key, String(data.get(key))]))
      dialog.close()
    }}>
      <header><h2>{flowTitle(flow, lang)}</h2></header>
      <div class="flow-dialog-body">
        {chosenPage && <p>{zh ? '在指定标签页运行' : 'Run in selected tab'} · <bdi>{chosenPage}</bdi></p>}
        {sites.length > 0 && <div class="flow-scope">
          <strong>{zh ? '将访问其他网站' : 'This flow visits another site'}</strong>
          <p>{sites.join(' → ')}</p>
        </div>}
        {dates.size > 0 && <div class="flow-dates">
          <p>{zh ? '按本机日期自动计算' : 'Based on the local date'}</p>
          {[...dates].map(([key, preset]) => {
            const date = shortcutDateValue(preset, now)
            return <div key={key}>
              <bdi>{inputLabel(key, zh)} · {dateLabel(preset, zh)}</bdi>
              <time dateTime={date}>{date}</time>
            </div>
          })}
        </div>}
        {names.length > 0 && <p>{zh ? '手动填写的内容仅本次使用。' : 'Manual inputs are used for this run only.'}</p>}
        {names.map(key => <label key={key}>{inputLabel(key, zh)}
          <input name={key} required maxLength={4096} pattern=".*\S.*" autoComplete="off" />
        </label>)}
      </div>
      <footer>
        <button type="button" class="flow-cancel" onClick={() => dialog.close()}>{zh ? '取消' : 'Cancel'}</button>
        <button type="submit" class="primary">{recheck ? zh ? '复查' : 'Recheck' : zh ? '运行' : 'Run'}</button>
      </footer>
    </form>, dialog)
    dialog.showModal()
  })
}
