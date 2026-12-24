import { render } from 'preact'
import type { AgentPermissionMode, ExtensionLanguage } from '@browserpilot/protocol'
import { MESSAGES } from '../../i18n.js'
import { PERM_CHECK_SVG, PERM_ICONS, type ShortcutPreview } from '../chat-utils.js'

export interface PermissionMenuProps {
  lang: ExtensionLanguage
  open: boolean
  currentMode: AgentPermissionMode
  persistence: 'agent' | 'temporary' | 'failed'
  onSelect: (mode: AgentPermissionMode) => void
}

function PermissionMenu({ lang, open, currentMode, persistence, onSelect }: PermissionMenuProps) {
  if (!open) return null
  const t = MESSAGES[lang]
  const options: Array<{ mode: AgentPermissionMode; tone: string; title: string; badge: string; desc: string }> = [
    {
      mode: 'browser-only',
      tone: 'tone-browser',
      title: t.chatPermOptBrowser,
      badge: t.chatPermBadgeBrowser,
      desc: t.chatPermDescBrowser,
    },
    {
      mode: 'ask',
      tone: 'tone-ask',
      title: t.chatPermOptAsk,
      badge: t.chatPermBadgeAsk,
      desc: t.chatPermDescAsk,
    },
    {
      mode: 'auto',
      tone: 'tone-auto',
      title: t.chatPermOptAuto,
      badge: t.chatPermBadgeAuto,
      desc: t.chatPermDescAuto,
    },
  ]

  return (
    <>
      <div class="perm-menu-head">
        <span>{t.chatPermMenuHeading}</span>
        <kbd class="perm-menu-kbd">ESC</kbd>
      </div>
      <div class="perm-menu-scope" role={persistence === 'failed' ? 'alert' : 'note'}>
        {persistence === 'failed' ? t.chatPermSaveFailed :
          persistence === 'temporary' ? t.chatPermTemporary : t.chatPermScope}
        {' '}{lang === 'zh' ? '网页操作确认在设置中单独管理。' : 'Web actions use separate confirmation settings.'}
      </div>
      <div class="perm-menu-list">
        {options.map((opt) => {
          const isActive = currentMode === opt.mode
          return (
            <button
              key={opt.mode}
              type="button"
              role="option"
              aria-selected={isActive ? 'true' : 'false'}
              class={`perm-opt ${opt.tone}${isActive ? ' active' : ''}`}
              data-mode={opt.mode}
              onClick={(ev) => {
                ev.stopPropagation?.()
                onSelect(opt.mode)
              }}
            >
              <span class={`perm-opt-icon ${opt.tone}`} dangerouslySetInnerHTML={{ __html: PERM_ICONS[opt.mode] }} />
              <span class="perm-opt-body">
                <span class="perm-opt-title-row">
                  <span class="perm-opt-title">{opt.title}</span>
                  <span class={`perm-opt-badge ${opt.tone}`}>{opt.badge}</span>
                </span>
                <span class="perm-opt-desc">{opt.desc}</span>
              </span>
              <span class={`perm-opt-check ${opt.tone}`} dangerouslySetInnerHTML={{ __html: PERM_CHECK_SVG }} />
            </button>
          )
        })}
      </div>
    </>
  )
}

export function renderPermissionMenu(container: HTMLElement, props: PermissionMenuProps): void {
  container.style.display = props.open ? 'flex' : 'none'
  render(<PermissionMenu {...props} />, container)
}

export interface SlashPopoverProps {
  matches: ShortcutPreview[]
  onSelect: (name: string) => void
}

function SlashPopover({ matches, onSelect }: SlashPopoverProps) {
  if (!matches.length) return null
  return (
    <>
      {matches.map((sc) => (
        <button key={sc.name} class="slash-item" type="button" onClick={() => onSelect(sc.name)}>
          <span class="ok">/{sc.name}</span>
          {sc.description ? <span class="muted">{sc.description}</span> : null}
        </button>
      ))}
    </>
  )
}

export function renderSlashPopover(container: HTMLElement, props: SlashPopoverProps): void {
  container.style.display = props.matches.length > 0 ? 'flex' : 'none'
  render(<SlashPopover {...props} />, container)
}

export interface AttachmentChipsProps {
  lang: ExtensionLanguage
  pinnedSelector?: string | null
  onDismissPinned: () => void
}

function AttachmentChips({ lang, pinnedSelector, onDismissPinned }: AttachmentChipsProps) {
  if (!pinnedSelector) return null
  const t = MESSAGES[lang]
  const label = `${t.chatPinnedChip}: ${pinnedSelector.slice(0, 36)}`
  return (
    <span class="chip allowed">
      {`⌖ ${label} `}
      <button type="button" onClick={onDismissPinned}>
        ×
      </button>
    </span>
  )
}

export function renderAttachmentChips(container: HTMLElement, props: AttachmentChipsProps): void {
  container.style.display = props.pinnedSelector ? 'flex' : 'none'
  render(<AttachmentChips {...props} />, container)
}
