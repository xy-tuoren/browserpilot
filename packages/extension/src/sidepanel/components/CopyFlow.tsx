import { render } from 'preact'
import { useState } from 'preact/hooks'
import { isChatCommandName, type ShortcutDateField, type ShortcutDatePreset } from '@browserpilot/protocol'
import { FlowParameter } from './FlowParameter.js'
import { inputLabel } from '../shortcut-editor.js'
import { DaemonHttpError, daemonFetchJson, getActiveTabContext, getDaemonConnection } from '../api.js'
import { actionLabel, flowTitle } from '../flow-copy.js'
import { identifyPage, samePage, type FlowPreview, type FlowTarget, type PanelRun } from '../flow-model.js'
import type { ChatMessage } from '../chat-utils.js'
import type { PanelFlows } from '../flows.js'

const replaceable = ['click', 'dblclick', 'assert_visible', 'assert_text', 'assert_text_exact']
export const canReplace = (step?: { action: string }) => !!step && replaceable.includes(step.action)

// A proposal is a temporary UI affordance, never a command or a persisted control handle.
export const repairReviews = new WeakMap<ChatMessage, () => void>()
export function offerRepair(panel: PanelFlows, run: PanelRun, msg: ChatMessage) {
  const { flow } = run.original ?? run
  const page = run.checkedPage ?? run.target
  const index = run.recheckIndex ?? run.completed
  if (!flow.revision || !page.pageDigest || !canReplace(flow.steps[index]) || run.diagnostic?.problem === 'mismatch') return
  const lines = msg.text.trimEnd().split(/\r?\n/)
  if (lines.filter(line => line.startsWith('BP_TARGET:')).length !== 1) return
  const selector = /^BP_TARGET:\s*(.{1,160})$/.exec(lines.pop()!)?.[1].trim()
  if (!selector || !/^(?:#[a-zA-Z_][\w-]*|testid=[\w-]+|role=[a-z]+\[name="[^"<>\[\]\\\x00-\x1f]+"\])$/.test(selector)) return
  msg.text = lines.join('\n').trimEnd()
  repairReviews.set(msg, () => copyFlow(panel, flow, index, { selector, page }))
}

function suggestCommand(flow: FlowPreview, items: FlowPreview[]) {
  const stem = flow.name.slice(0, 36).replace(/-+$/, '') + '-copy'
  const used = new Set(items.map(item => item.name))
  let command = stem
  for (let n = 2; used.has(command); n++) command = stem + '-' + n
  return command
}

interface Props {
  flow: FlowPreview
  panel: PanelFlows
  dialog: HTMLDialogElement
  page?: FlowTarget
  index?: number
  proposal?: string
}

function CopyForm({ flow, panel, dialog, page, index, proposal }: Props) {
  const { lang } = panel
  const zh = lang === 'zh'
  const [command, setCommand] = useState(() => suggestCommand(flow, panel.items))
  const [title, setTitle] = useState(() => (flowTitle(flow, lang) + (zh ? ' 副本' : ' copy')).slice(0, 64))
  const [step, setStep] = useState(index ?? -1)
  const [selector, setSelector] = useState(proposal ?? '')
  const [current, setCurrent] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const fields = flow.steps.some(s => !s.inputName && (s.action === 'fill' || s.action === 'type'))
  const [ask, setAsk] = useState(fields)
  const [dates, setDates] = useState(new Map<number, ShortcutDatePreset | null>())
  const seen = new Set<string>()
  const inputs = flow.steps.flatMap((s, n) => {
    if (s.action !== 'fill' && s.action !== 'type') return []
    if (!s.inputName && !ask) return []
    if (s.inputName && seen.has(s.inputName)) return []
    if (s.inputName) seen.add(s.inputName)
    const name = s.inputName || s.detail?.replace(/^[.#]/, '')
    const preset = dates.has(n) ? dates.get(n) : s.datePreset
    const label = name ? inputLabel(name, zh) : zh ? '第 ' + (n + 1) + ' 步的输入' : 'Input at step ' + (n + 1)
    return [{ index: n, label, preset }]
  })
  const origin = flow.steps[0]?.destination
  const maySkip = !!origin && flow.steps.length > 1 &&
    flow.steps.slice(1).every(s => !s.destination && (!s.expectedOrigin || s.expectedOrigin === origin))
  const allowRepair = page?.pageDigest && flow.steps.some(canReplace)
  const submit = async () => {
    if (busy) return
    const newName = command.trim().toLowerCase()
    if (!isChatCommandName(newName) || !title.trim()) {
      setError(zh ? '请输入名称和有效的英文命令。' : 'Enter a title and a valid command.')
      return
    }
    setBusy(true)
    setError('')
    try {
      const connection = await getDaemonConnection()
      if (!connection) throw new Error()
      let repair
      if (step >= 0) {
        const active = await identifyPage(connection, await getActiveTabContext())
        if (panel.blocked || !page?.pageDigest || !samePage(active, page)) {
          setError(zh ? '请切回原来的网页，核对后再保存。' : 'Switch back to the original page before saving.')
          return
        }
        repair = { index: step, selector: selector.trim(), clientId: page.clientId, tabId: page.tabId, pageDigest: page.pageDigest }
      }
      const dateFields: ShortcutDateField[] = inputs.flatMap(({ index, preset }) =>
        (preset ?? null) === (flow.steps[index].datePreset ?? null) ? [] : [{ index, datePreset: preset ?? null }])
      const route = '/api/shortcuts/copy' + (dateFields.length ? '/dated' : '')
      const result = await daemonFetchJson<{ ok: boolean; name: string }>(route, {
        method: 'POST', connection, body: { name: flow.name, revision: flow.revision, newName,
          description: title.trim(), fromCurrentPage: current, askForValues: ask, repair,
          ...(dateFields.length && { dateFields }) },
      })
      if (!result.ok || result.name !== newName) throw new Error()
      dialog.close(newName)
    } catch (err) {
      const status = err instanceof DaemonHttpError ? err.status : undefined
      setError(status === 409 ? zh ? '命令已存在，请换一个。' : 'Command already exists. Choose another.'
        : status === 412 ? zh ? '页面或原流程已变化。请关闭后重新核对。' : 'The page or flow changed. Close and review it again.'
        : status === 422 ? zh ? '请指定一个可见且唯一的网页元素。' : 'Choose exactly one visible element.'
        : status === 400 ? zh ? '无法安全转换这些步骤，请检查输入字段和定位方式。' : 'Cannot safely convert these steps. Review the fields and locator.'
        : status === 404 ? zh ? '请更新本地服务后再试。' : 'Update the local service to use templates.'
        : zh ? '未确认保存结果，请刷新列表查看。' : 'Save unconfirmed. Refresh the list to check.')
    } finally {
      setBusy(false)
    }
  }
  return <form autoComplete="off" onSubmit={event => { event.preventDefault(); void submit() }}>
    <header><h2 id="copy-heading">{proposal ? zh ? '检查 AI 修复建议' : 'Review the AI suggestion'
      : zh ? '另存为模板' : 'Save as template'}</h2>
      <p>{zh ? '保留原命令 /' + flow.name + '，保存时不会运行。'
        : 'Keeps /' + flow.name + ' unchanged. No steps run.'}</p></header>
    <div class="flow-dialog-body">
      <label>{zh ? '名称' : 'Title'}<input required value={title} disabled={busy} maxLength={64}
        onInput={e => setTitle(e.currentTarget.value)} /></label>
      <label>{zh ? '新命令' : 'New command'}<span class="flow-command">/<input required disabled={busy} value={command}
        spellcheck={false} maxLength={48} onInput={e => setCommand(e.currentTarget.value.replace(/^\//, ''))} /></span></label>
      {fields && <div>
        <label class="copy-option"><input type="checkbox" checked={ask} disabled={busy}
          onChange={e => setAsk(e.currentTarget.checked)} />{zh ? '重新设置填写方式' : 'Replace fixed text with inputs'}</label>
        {!ask && <p>{zh ? '原有固定内容将明文复制到本机。' : 'Fixed text will be copied locally in plain text.'}</p>}
      </div>}
      {inputs.map(({ index, label, preset }) => <div key={index} class="flow-param">
        <FlowParameter label={label} zh={zh} busy={busy} value={preset ?? 'ask'} choose={mode => {
          if (mode !== 'fixed') setDates(previous => new Map(previous).set(index, mode === 'ask' ? null : mode))
        }} />
      </div>)}
      {maySkip && <div>
        <label class="copy-option"><input type="checkbox" class="copy-current" disabled={busy} checked={current}
          onChange={e => setCurrent(e.currentTarget.checked)} />{zh ? '从同一网站的当前页开始' : 'Start on the current page of this site'}</label>
        <p>{zh ? '跳过第 1 步打开网页，仅限 ' : 'Skip the first navigation. Only on '}<bdi>{origin}</bdi></p>
      </div>}
      {allowRepair && <>
        <label>{zh ? '修复目标元素（可选）' : 'Replace a target (optional)'}
          <select class="copy-step" disabled={busy} value={String(step)} onChange={e => {
            setStep(Number(e.currentTarget.value)); setSelector(''); setError('')
          }}>
            <option value="-1">{zh ? '保留所有目标' : 'Keep all targets'}</option>
            {flow.steps.map((s, n) => canReplace(s) && <option key={n} value={String(n)}>
              {n + 1} · {actionLabel(s.action, lang)} {s.detail}
            </option>)}
          </select>
        </label>
        {step >= 0 && <label>{zh ? '新定位方式' : 'New locator'}
          <input required class="copy-target" placeholder={'role=button[name="' + (zh ? '筛选' : 'Filter') + '"]'} disabled={busy}
            value={selector} maxLength={512} onInput={e => setSelector(e.currentTarget.value)} />
          <p>{zh ? '只在当前页面检查目标是否唯一且可见。' : 'Only verifies a unique visible match on the current page.'}</p>
        </label>}
      </>}
      {error && <div class="flow-save-error" role="alert">{error}</div>}
    </div>
    <footer>
      <button class="flow-cancel" type="button" disabled={busy} onClick={() => dialog.close()}>{zh ? '取消' : 'Cancel'}</button>
      <button class="primary copy-submit" type="submit" disabled={busy}>
        {busy ? zh ? '检查中…' : 'Checking…' : step < 0 ? zh ? '保存副本' : 'Save copy' : zh ? '检查并保存' : 'Check and save'}
      </button>
    </footer>
  </form>
}

export function copyFlow(panel: PanelFlows, flow: FlowPreview, index?: number, suggestion?: { selector: string; page: FlowTarget }) {
  if (!flow.revision || panel.busy || document.querySelector('.copy-flow')) return
  const dialog = document.createElement('dialog')
  dialog.className = 'flow-dialog copy-flow'
  dialog.setAttribute('aria-labelledby', 'copy-heading')
  document.body.append(dialog)
  dialog.addEventListener('cancel', event => {
    if (dialog.querySelector('.copy-submit:disabled')) event.preventDefault()
  })
  dialog.addEventListener('close', () => {
    const saved = dialog.returnValue
    render(null, dialog)
    dialog.remove()
    if (!saved) return
    panel.onChanged?.()
    panel.show?.()
    void panel.refresh().then(() => {
      document.querySelector<HTMLElement>('.flow-entry[data-command="' + saved + '"] summary')?.focus()
    })
  }, { once: true })
  render(<CopyForm flow={flow} panel={panel} dialog={dialog} page={suggestion?.page ?? panel.target}
    proposal={suggestion?.selector} index={index} />, dialog)
  dialog.showModal()
}
