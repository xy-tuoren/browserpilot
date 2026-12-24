import { render, type ComponentChildren } from 'preact'

interface Choice {
  id: string
  label: string
  hint?: string
  selected?: boolean
  danger?: boolean
}

/** Native modal focus trapping, Escape and return focus, including in a narrow side panel. */
export function choose(title: string, cancel: string, choices: Choice[], opts: {
  description?: string
  content?: ComponentChildren
  inline?: boolean
  className?: string
} = {}): Promise<string | undefined> {
  const dialog = document.createElement('dialog')
  dialog.className = 'flow-dialog panel-dialog ' + (opts.className || '')
  dialog.setAttribute('aria-label', title)
  document.body.append(dialog)
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      render(null, dialog)
      dialog.remove()
      resolve(dialog.returnValue || undefined)
    }, { once: true })
    const buttons = choices.map((item) =>
      <button type="button" key={item.id} data-choice={item.id}
        class={item.danger ? 'danger' : opts.inline ? 'primary' : 'choice'}
        onClick={() => dialog.close(item.id)}>
        <span><bdi>{item.label}</bdi>{item.hint && <small>{item.hint}</small>}</span>
        {item.selected && <span aria-hidden="true">✓</span>}
      </button>)
    render(<form method="dialog">
      <header><h2>{title}</h2></header>
      <div class="flow-dialog-body">
        {opts.description && <p>{opts.description}</p>}
        {opts.content}
        {!opts.inline && <div class="panel-choices">{buttons}</div>}
      </div>
      <footer>
        <button autoFocus type="button" class="flow-cancel" onClick={() => dialog.close()}>{cancel}</button>
        {opts.inline && buttons}
      </footer>
    </form>, dialog)
    dialog.showModal()
  })
}

export function confirmAction(zh: boolean, title: string, description: string, label: string) {
  return choose(title, zh ? '取消' : 'Cancel', [{ id: 'confirm', label, danger: true }], { description, inline: true })
}

export function positionMenu(menu: HTMLElement, button: HTMLElement, align: 'left' | 'right' = 'right') {
  menu.style.maxHeight = ''
  const rect = button.getBoundingClientRect()
  const pad = 8
  const room = window.innerHeight - rect.bottom - pad
  const flip = room < menu.offsetHeight + 4 && room < rect.top
  const left = align === 'right' ? rect.right - menu.offsetWidth : rect.left
  menu.style.left = Math.max(pad, Math.min(left, window.innerWidth - menu.offsetWidth - pad)) + 'px'
  menu.style.top = flip ? 'auto' : rect.bottom + 4 + 'px'
  menu.style.bottom = flip ? window.innerHeight - rect.top + 4 + 'px' : 'auto'
  menu.style.maxHeight = Math.max(50, (flip ? rect.top - pad : room) - 4) + 'px'
}
