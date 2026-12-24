import { useRef, useState } from 'preact/hooks'
import { isChatCommandName, type ChatShortcut, type ExtensionLanguage, type ReplayFlowStep } from '@browserpilot/protocol'
import { MESSAGES } from '../../i18n.js'
import type { ChatMessage } from '../chat-utils.js'
import { configureInputs, inputLabel, issueLabel, stepDescription, suggestShortcut } from '../shortcut-editor.js'

export type SaveChatShortcut = (msg: ChatMessage, name: string, title: string, steps: ReplayFlowStep[]) => Promise<void>

interface Props {
  msg: ChatMessage
  lang: ExtensionLanguage
  draft?: ChatShortcut
  existing: string[]
  save: SaveChatShortcut
  view: () => void
}

export function SaveShortcut({ msg, lang, draft, existing, save, view }: Props) {
  const zh = lang === 'zh'
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const [title, setTitle] = useState('')
  const [fixed, setFixed] = useState(new Map<string, string>())
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(msg.savedAs)
  const savedName = saved || msg.savedAs
  if (savedName) return <button type="button" class="chat-flow-saved" onClick={view}>
    {zh ? '已保存' : 'Saved'} <bdi>/{savedName}</bdi> <span aria-hidden="true">→</span>
  </button>
  if (!draft || 'issue' in draft) {
    if (!draft && !msg.creatingShortcut) return null
    return <div class="chat-flow-hint" role="status">{draft ? issueLabel(draft.issue, zh)
      : zh ? '本轮没有可保存的浏览器操作。' : 'No reusable browser actions in this turn.'}</div>
  }

  const { steps, checked } = draft
  const names = Array.from(new Set(steps.flatMap(step => step.inputName ? [step.inputName] : [])))
  const start = steps[0].action === 'navigate' ? undefined : steps.find(step => step.expectedOrigin)?.expectedOrigin
  const open = () => {
    const suggestion = suggestShortcut(steps, lang, existing)
    setName(suggestion.name)
    setTitle(suggestion.title)
    setFixed(new Map())
    setError('')
    dialog.current?.showModal()
    queueMicrotask(() => dialog.current?.querySelector('input')?.select())
  }
  const handleSave = async () => {
    if (busy) return
    const command = name.trim().replace(/^\//, '').toLowerCase()
    if (!title.trim() || !isChatCommandName(command)) {
      setError(zh ? '请填写名称。命令限英文、数字、下划线和短横线，首尾不能用短横线。' : 'Enter a title and a command using letters, numbers, underscores or internal hyphens.')
      return
    }
    let template
    try {
      template = configureInputs(steps, fixed)
    } catch {
      setError(zh ? '请填写有效的固定内容，避免保存敏感信息。' : 'Enter valid fixed text without sensitive information.')
      return
    }
    setBusy(true)
    setError('')
    try {
      await save(msg, command, title.trim(), template)
      dialog.current?.close()
      setSaved(command)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return <>
    <button type="button" class="chat-save-shortcut-btn" onClick={open} aria-haspopup="dialog">
      <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round" aria-hidden="true">
        <path d="M5 3h10a1 1 0 0 1 1 1v13l-6-3.7L4 17V4a1 1 0 0 1 1-1Z"/>
      </svg>
      {MESSAGES[lang].saveAsShortcut} ({steps.length})
    </button>
    <dialog ref={dialog} class="flow-dialog save-flow" aria-label={MESSAGES[lang].saveAsShortcut}
      onCancel={event => { if (busy) event.preventDefault() }} onClose={() => setFixed(new Map())}>
      <form onSubmit={event => { event.preventDefault(); void handleSave() }}>
        <header><h2>{MESSAGES[lang].saveAsShortcut}</h2>
          <span class="flow-proof">{checked ? zh ? '已核对最后一步' : 'Last step checked' : zh ? '结果未校验' : 'Result unchecked'}</span>
        </header>
        <div class="flow-dialog-body">
          <label>{zh ? '名称' : 'Title'}
            <input class="flow-name" required maxLength={64} value={title} disabled={busy}
              onInput={e => setTitle(e.currentTarget.value)} />
          </label>
          <label class="command-label">{zh ? '快捷命令（自动生成，可修改）' : 'Slash command (editable)'}
            <span class="flow-command"><span aria-hidden="true">/</span>
              <input autoComplete="off" spellcheck={false} required maxLength={48} value={name} disabled={busy}
                onInput={e => setName(e.currentTarget.value.replace(/^\//, ''))} />
            </span>
          </label>
          <div class="flow-draft">
            <strong>{zh ? '运行步骤' : 'Steps'} · {steps.length}</strong>
            <p>{steps[0].action === 'navigate' ? zh ? '在当前标签页打开起始页面。' : 'Opens the starting page in the current tab.'
              : start ? zh ? '请从原页面开始 · ' + start : 'Start on the original page · ' + start
              : zh ? '请从原页面开始。' : 'Start on the original page.'}</p>
            <ol>{steps.map((step, index) =>
              <li key={index}><span>{index + 1}</span><bdi>{stepDescription(step, lang)}</bdi></li>)}</ol>
          </div>
          {names.map(key => <div key={key} class="flow-param">
            <label><strong>{inputLabel(key, zh)}</strong>
              <select disabled={busy} value={fixed.has(key) ? 'fixed' : 'ask'} onChange={event => {
                const copy = new Map(fixed)
                if (event.currentTarget.value === 'ask') copy.delete(key)
                else copy.set(key, '')
                setFixed(copy)
              }}>
                <option value="ask">{zh ? '每次询问' : 'Ask each run'}</option>
                <option value="fixed">{zh ? '固定内容' : 'Fixed text'}</option>
              </select>
            </label>
            {fixed.has(key) && <input aria-label={inputLabel(key, zh)} required maxLength={4096} autoComplete="off" disabled={busy}
              placeholder={zh ? '明文保存在本机，请勿填写密码' : 'Stored locally in plain text. No passwords.'}
              value={fixed.get(key)} onInput={e => setFixed(new Map(fixed).set(key, e.currentTarget.value))} />}
          </div>)}
        </div>
        {error && <div class="flow-save-error" role="alert">{error}</div>}
        <footer>
          <button type="button" class="flow-cancel" disabled={busy} onClick={() => dialog.current?.close()}>{zh ? '取消' : 'Cancel'}</button>
          <button type="submit" class="primary" disabled={busy}>{busy ? zh ? '保存中…' : 'Saving…' : zh ? '保存' : 'Save'}</button>
        </footer>
      </form>
    </dialog>
  </>
}
