import { computeStableDomSelector } from '@browserpilot/protocol'
import {
  getContentLanguage,
  getPickerHoverBox,
  isOverlayTarget,
  safeSendRuntimeMessage,
  showPickerHint,
  showToast,
} from './overlay.js'

let pickerActive = false
let lastRightClicked: Element | null = null
let pinCounter = 0

function stopPicker(): void {
  pickerActive = false
  showPickerHint(false)
  const box = getPickerHoverBox()
  if (box) box.style.display = 'none'
  document.removeEventListener('mousemove', onPickerMove, true)
  window.removeEventListener('click', onPickerClick, true)
  window.removeEventListener('keydown', onPickerKey, true)
}

function onPickerMove(e: MouseEvent): void {
  if (!pickerActive) return
  const box = getPickerHoverBox()
  if (!box) return
  const target = document.elementFromPoint(e.clientX, e.clientY)
  if (!target || isOverlayTarget(target)) {
    box.style.display = 'none'
    return
  }
  const r = target.getBoundingClientRect()
  box.style.display = 'block'
  box.style.left = `${r.left}px`
  box.style.top = `${r.top}px`
  box.style.width = `${r.width}px`
  box.style.height = `${r.height}px`
}

function onPickerClick(e: MouseEvent): void {
  if (!pickerActive || isOverlayTarget(e.target)) return
  e.preventDefault()
  e.stopPropagation()
  const target = document.elementFromPoint(e.clientX, e.clientY)
  stopPicker()
  if (!target) return
  const selector = computeStableDomSelector(target)
  const text = (target.textContent || '').trim().slice(0, 80)
  void navigator.clipboard?.writeText(selector).catch(() => {})
  showToast(getContentLanguage() === 'en' ? 'Element selected' : '已选取元素')
  void safeSendRuntimeMessage({
    type: 'browserpilot:picked-element',
    selector,
    tag: target.tagName.toLowerCase(),
    text,
  })
}

function onPickerKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    stopPicker()
    showToast(getContentLanguage() === 'en' ? 'Element picker cancelled' : '已取消选取元素')
  }
}

export function startElementPicker(): void {
  pickerActive = true
  showPickerHint(true)
  document.addEventListener('mousemove', onPickerMove, true)
  // Consume picker interactions before the document-level recorder can capture them.
  window.addEventListener('click', onPickerClick, true)
  window.addEventListener('keydown', onPickerKey, true)
}

export function recordContextMenuTarget(target: EventTarget | null): void {
  lastRightClicked = target && typeof target === 'object' && (target as Node).nodeType === 1 ? (target as Element) : null
}

export function pinLastRightClickedElement(): { ok: boolean; globalVar?: string; selector?: string } {
  if (!lastRightClicked) {
    return { ok: false }
  }
  pinCounter++
  const varName = `__browserpilotPinned${pinCounter}`
  ;(globalThis as Record<string, unknown>)[varName] = lastRightClicked
  const selector = computeStableDomSelector(lastRightClicked)
  void navigator.clipboard?.writeText(selector).catch(() => {})
  showToast(
    getContentLanguage() === 'en'
      ? `Pinned as ${varName} (${selector})`
      : `已固定为 ${varName}（${selector}）`,
  )
  return { ok: true, globalVar: `globalThis.${varName}`, selector }
}
