import { render } from 'preact'
import type { ExtensionLanguage } from '@browserpilot/protocol'
import { inputLabel } from '../shortcut-editor.js'
import { flowTitle } from '../flow-copy.js'
import type { FlowPreview } from '../flow-model.js'

/** A short-lived modal shared by slash commands, Run, Step through and Recheck.
 * Values never enter chat, the flow preview, or the panel's run history. */
export function askFlowInputs(flow: FlowPreview, names: string[], lang: ExtensionLanguage, recheck: boolean, sites: string[] = [], chosenPage?: string) {
  const zh = lang === 'zh'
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
        {names.length > 0 && <p>{zh ? '仅本次使用，不会写入快捷流。' : 'Used for this run only. Nothing is saved to the flow.'}</p>}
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
