import { render } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'

export interface CustomSelectOptionItem {
  index: number
  value: string
  label: string
  triggerLabel: string
  badge?: string
  group?: string
  dot?: 'on' | 'off'
  icon?: 'plus'
  dividerAfter?: boolean
  disabled: boolean
  selected: boolean
}

export interface CustomSelectOptions {
  variant?: 'agent' | 'ghost' | 'form' | 'history'
  align?: 'left' | 'right'
  minMenuWidth?: number
}

interface CustomSelectRecord {
  select: HTMLSelectElement
  mount: HTMLElement
  opts: CustomSelectOptions
  observer: MutationObserver | null
  sync: () => void
  close: () => void
}

const registry = new WeakMap<HTMLSelectElement, CustomSelectRecord>()
const activeRecords = new Set<CustomSelectRecord>()
const popoverListeners = new Set<(sourceId: string) => void>()

export function onPopoverOpened(listener: (sourceId: string) => void): () => void {
  popoverListeners.add(listener)
  return () => {
    popoverListeners.delete(listener)
  }
}

export function notifyPopoverOpened(sourceId: string): void {
  for (const listener of popoverListeners) {
    listener(sourceId)
  }
}

const CHEVRON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>'
const CHECK_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>'
const PLUS_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>'

function readSelectOptions(select: HTMLSelectElement): CustomSelectOptionItem[] {
  const items: CustomSelectOptionItem[] = []
  const opts = Array.from(select.options)
  for (let i = 0; i < opts.length; i++) {
    const opt = opts[i]
    const rawText = (opt.textContent ?? '').trim()
    const label = opt.dataset.label || rawText
    const triggerLabel = opt.dataset.triggerLabel || label
    const dotVal = opt.dataset.dot
    const iconVal = opt.dataset.icon
    items.push({
      index: i,
      value: opt.value,
      label,
      triggerLabel,
      badge: opt.dataset.badge || undefined,
      group: opt.dataset.group || undefined,
      dot: dotVal === 'on' || dotVal === 'off' ? dotVal : undefined,
      icon: iconVal === 'plus' ? 'plus' : undefined,
      dividerAfter: opt.dataset.dividerAfter === 'true',
      disabled: opt.disabled,
      selected: opt.selected || (select.selectedIndex === i && select.selectedIndex >= 0),
    })
  }
  return items
}

function findNextEnabledIndex(items: CustomSelectOptionItem[], start: number, dir: 1 | -1): number {
  const len = items.length
  if (!len) return -1
  let idx = start
  for (let step = 0; step < len; step++) {
    idx = (idx + dir + len) % len
    if (!items[idx].disabled) return idx
  }
  return -1
}

function findBoundaryEnabledIndex(items: CustomSelectOptionItem[], fromEnd: boolean): number {
  if (!items.length) return -1
  if (!fromEnd) {
    return items.findIndex((i) => !i.disabled)
  }
  for (let i = items.length - 1; i >= 0; i--) {
    if (!items[i].disabled) return i
  }
  return -1
}

interface WidgetProps {
  select: HTMLSelectElement
  opts: CustomSelectOptions
  revision: number
  sourceId: string
  registerClose: (fn: () => void) => void
}

function CustomSelectWidget({ select, opts, revision, sourceId, registerClose }: WidgetProps) {
  void revision
  const [open, setOpen] = useState(false)
  const [focusIdx, setFocusIdx] = useState(-1)
  const [menuStyle, setMenuStyle] = useState<Record<string, string>>({})
  const [openUp, setOpenUp] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const items = readSelectOptions(select)
  const selectedItem = items.find((i) => i.selected) ?? items[0] ?? null
  const isDisabled = select.disabled || items.length === 0
  const variant = opts.variant ?? 'form'
  const ariaLabel = select.getAttribute('aria-label') || undefined

  const closeMenu = () => {
    setOpen(false)
    setFocusIdx(-1)
  }

  useEffect(() => {
    registerClose(closeMenu)
  }, [registerClose])

  useEffect(() => {
    return onPopoverOpened((openedId) => {
      if (openedId !== sourceId) {
        closeMenu()
      }
    })
  }, [sourceId])

  const updateMenuPosition = () => {
    if (!triggerRef.current) return
    const rect = triggerRef.current.getBoundingClientRect()
    const vw = window.innerWidth || 360
    const vh = window.innerHeight || 700
    if (rect.bottom < 0 || rect.top > vh) {
      closeMenu()
      return
    }
    const pad = 10
    const gap = 5
    const desiredMinWidth = Math.max(rect.width, opts.minMenuWidth ?? 0)
    const width = Math.min(vw - pad * 2, desiredMinWidth)

    let left = opts.align === 'right' ? rect.right - width : rect.left
    if (left + width > vw - pad) left = vw - pad - width
    if (left < pad) left = pad

    const menuEl = menuRef.current
    const naturalHeight = menuEl ? Math.min(menuEl.scrollHeight + 2, 272) : 220
    const spaceBelow = vh - rect.bottom - pad - gap
    const spaceAbove = rect.top - pad - gap
    const shouldFlipUp = spaceBelow < Math.min(naturalHeight, 180) && spaceAbove > spaceBelow

    const maxHeight = Math.max(110, Math.min(272, shouldFlipUp ? spaceAbove : spaceBelow))
    setOpenUp(shouldFlipUp)
    setMenuStyle(
      shouldFlipUp
        ? {
            position: 'fixed',
            left: `${Math.round(left)}px`,
            bottom: `${Math.round(vh - rect.top + gap)}px`,
            width: `${Math.round(width)}px`,
            maxHeight: `${Math.round(maxHeight)}px`,
          }
        : {
            position: 'fixed',
            left: `${Math.round(left)}px`,
            top: `${Math.round(rect.bottom + gap)}px`,
            width: `${Math.round(width)}px`,
            maxHeight: `${Math.round(maxHeight)}px`,
          },
    )
  }

  useEffect(() => {
    if (!open) return
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null
      if (!target) return
      if (wrapRef.current?.contains(target)) return
      closeMenu()
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        closeMenu()
        triggerRef.current?.focus()
      }
    }
    const onScrollOrResize = (ev: Event) => {
      if (ev.type === 'scroll' && menuRef.current && ev.target instanceof Node && menuRef.current.contains(ev.target)) {
        return
      }
      updateMenuPosition()
    }
    document.addEventListener('mousedown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onScrollOrResize)
    window.addEventListener('scroll', onScrollOrResize, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onScrollOrResize)
      window.removeEventListener('scroll', onScrollOrResize, true)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    updateMenuPosition()
  }, [open, revision, opts.align, opts.minMenuWidth])

  useEffect(() => {
    if (!open || focusIdx < 0 || !menuRef.current) return
    const activeEl = menuRef.current.querySelector(`[data-opt-idx="${focusIdx}"]`) as HTMLElement | null
    activeEl?.scrollIntoView?.({ block: 'nearest' })
  }, [open, focusIdx])

  const openMenu = () => {
    if (isDisabled) return
    notifyPopoverOpened(sourceId)
    const initialIdx =
      selectedItem && !selectedItem.disabled ? selectedItem.index : findBoundaryEnabledIndex(items, false)
    setFocusIdx(initialIdx)
    setOpen(true)
  }

  const toggleMenu = () => {
    if (open) closeMenu()
    else openMenu()
  }

  const commitSelection = (item: CustomSelectOptionItem) => {
    if (item.disabled) return
    const changed = select.selectedIndex !== item.index || select.value !== item.value
    select.selectedIndex = item.index
    select.value = item.value
    closeMenu()
    triggerRef.current?.focus()
    if (changed) {
      select.dispatchEvent(new Event('change', { bubbles: true }))
    }
    syncCustomSelect(select)
  }

  const handleTriggerKeyDown = (ev: KeyboardEvent) => {
    if (isDisabled) return
    if (ev.key === 'ArrowDown') {
      ev.preventDefault()
      if (!open) {
        openMenu()
      } else {
        setFocusIdx((cur) => findNextEnabledIndex(items, cur < 0 ? -1 : cur, 1))
      }
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault()
      if (!open) {
        openMenu()
      } else {
        setFocusIdx((cur) => findNextEnabledIndex(items, cur < 0 ? 0 : cur, -1))
      }
    } else if (ev.key === 'Home' && open) {
      ev.preventDefault()
      setFocusIdx(findBoundaryEnabledIndex(items, false))
    } else if (ev.key === 'End' && open) {
      ev.preventDefault()
      setFocusIdx(findBoundaryEnabledIndex(items, true))
    } else if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault()
      if (!open) {
        openMenu()
      } else if (focusIdx >= 0 && items[focusIdx] && !items[focusIdx].disabled) {
        commitSelection(items[focusIdx])
      }
    } else if (ev.key === 'Escape' && open) {
      ev.preventDefault()
      closeMenu()
    }
  }

  let lastGroup: string | undefined

  return (
    <div ref={wrapRef} class={`bp-select bp-select--${variant}${open ? ' is-open' : ''}`}>
      <button
        ref={triggerRef}
        type="button"
        class="bp-select-trigger"
        disabled={isDisabled}
        aria-haspopup="listbox"
        aria-expanded={open ? 'true' : 'false'}
        aria-label={ariaLabel}
        title={variant === 'history' ? ariaLabel : undefined}
        data-for-select={select.id || undefined}
        onClick={(ev) => {
          ev.stopPropagation()
          toggleMenu()
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        {variant === 'history'
          ? <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M3 4v6h6M3 10a9 9 0 1 1 1.5 7M12 7v5l3 2" />
            </svg>
          : <><span class="bp-select-value-wrap">
          {selectedItem?.icon === 'plus' ? (
            <span class="bp-select-inline-icon" dangerouslySetInnerHTML={{ __html: PLUS_SVG }} />
          ) : null}
          <span class="bp-select-value">{selectedItem?.triggerLabel ?? ''}</span>
          {selectedItem?.badge ? <span class="bp-select-trigger-badge">{selectedItem.badge}</span> : null}
        </span>
        <span class="bp-select-chevron" dangerouslySetInnerHTML={{ __html: CHEVRON_SVG }} /></>}
      </button>

      {open ? (
        <div
          ref={menuRef}
          class={`bp-select-menu${openUp ? ' is-up' : ''}`}
          role="listbox"
          aria-label={ariaLabel}
          style={menuStyle}
          data-menu-for={select.id || undefined}
        >
          {items.map((item) => {
            const showGroupHeader = Boolean(item.group && item.group !== lastGroup)
            if (item.group) lastGroup = item.group
            const isFocused = focusIdx === item.index
            return (
              <div key={`${item.index}:${item.value}`}>
                {showGroupHeader ? (
                  <div class={`bp-select-group-head${item.index > 0 ? ' has-sep' : ''}`} role="presentation">
                    <span>{item.group}</span>
                  </div>
                ) : null}
                <button
                  type="button"
                  role="option"
                  data-opt-idx={item.index}
                  data-value={item.value}
                  aria-selected={item.selected ? 'true' : 'false'}
                  aria-disabled={item.disabled ? 'true' : 'false'}
                  disabled={item.disabled}
                  class={`bp-select-opt${item.selected ? ' is-selected' : ''}${isFocused ? ' is-focused' : ''}${item.disabled ? ' is-disabled' : ''}`}
                  onMouseEnter={() => {
                    if (!item.disabled) setFocusIdx(item.index)
                  }}
                  onClick={(ev) => {
                    ev.stopPropagation()
                    commitSelection(item)
                  }}
                >
                  {item.icon === 'plus' ? (
                    <span class="bp-select-opt-icon" dangerouslySetInnerHTML={{ __html: PLUS_SVG }} />
                  ) : item.dot ? (
                    <span class={`bp-select-dot is-${item.dot}`} aria-hidden="true" />
                  ) : null}
                  <span class="bp-select-opt-label">{item.label}</span>
                  {item.badge ? <span class="bp-select-opt-badge">{item.badge}</span> : null}
                  <span class="bp-select-check" dangerouslySetInnerHTML={{ __html: CHECK_SVG }} />
                </button>
                {item.dividerAfter ? <div class="bp-select-divider" role="separator" /> : null}
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

export function enhanceCustomSelect(select: HTMLSelectElement | null, opts: CustomSelectOptions = {}): void {
  if (!select) return
  if (registry.has(select)) {
    syncCustomSelect(select)
    return
  }

  const mount = document.createElement('div')
  mount.className = 'bp-select-host'
  // Transfer inline flex/width sizing cleanly so form rows preserve exact layout
  if (select.style.flex) mount.style.flex = select.style.flex
  if (select.style.maxWidth) mount.style.maxWidth = select.style.maxWidth
  if (select.style.minWidth) mount.style.minWidth = select.style.minWidth
  if (select.style.width) mount.style.width = select.style.width

  select.classList.add('bp-native-select')
  select.tabIndex = -1
  select.setAttribute('aria-hidden', 'true')
  select.insertAdjacentElement('afterend', mount)

  const sourceId = `bp-select:${select.id || Math.random().toString(36).slice(2, 8)}`
  let revision = 0
  let closeFn = () => {}

  const doRender = () => {
    revision += 1
    render(
      <CustomSelectWidget
        select={select}
        opts={opts}
        revision={revision}
        sourceId={sourceId}
        registerClose={(fn) => {
          closeFn = fn
        }}
      />,
      mount,
    )
  }

  let observer: MutationObserver | null = null
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(() => doRender())
    observer.observe(select, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'aria-label', 'selected', 'data-label', 'data-badge', 'data-group'],
    })
  }

  select.addEventListener('change', () => doRender())

  const record: CustomSelectRecord = {
    select,
    mount,
    opts,
    observer,
    sync: doRender,
    close: () => closeFn(),
  }
  registry.set(select, record)
  activeRecords.add(record)
  doRender()
}

export function syncCustomSelect(select: HTMLSelectElement | null): void {
  if (!select) return
  registry.get(select)?.sync()
}

export function closeAllCustomSelects(exceptSourceId?: string): void {
  if (exceptSourceId) {
    notifyPopoverOpened(exceptSourceId)
    return
  }
  for (const rec of activeRecords) {
    rec.close()
  }
}
