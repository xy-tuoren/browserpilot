import { Window } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  closeAllCustomSelects,
  enhanceCustomSelect,
  syncCustomSelect,
} from '../src/sidepanel/components/CustomSelect.js'
import { filterAgentsForPicker, splitAgentDisplayName } from '../src/sidepanel/chat-utils.js'

describe('CustomSelect unified dropdown', () => {
  let happyWin: Window
  const prevGlobals: Record<string, unknown> = {}

  beforeEach(() => {
    happyWin = new Window()
    for (const key of [
      'window',
      'document',
      'HTMLElement',
      'Node',
      'Element',
      'Event',
      'CustomEvent',
      'MouseEvent',
      'KeyboardEvent',
      'SVGElement',
      'MutationObserver',
    ]) {
      prevGlobals[key] = (globalThis as Record<string, unknown>)[key]
      ;(globalThis as Record<string, unknown>)[key] = (happyWin as unknown as Record<string, unknown>)[key]
    }
  })

  afterEach(async () => {
    closeAllCustomSelects()
    vi.restoreAllMocks()
    await happyWin.happyDOM.close()
    for (const [k, v] of Object.entries(prevGlobals)) {
      ;(globalThis as Record<string, unknown>)[k] = v
    }
  })

  it('splits agent names and protocol badges cleanly', () => {
    expect(splitAgentDisplayName('Antigravity (ACP)', 'acp')).toEqual({ label: 'Antigravity', badge: 'ACP' })
    expect(splitAgentDisplayName('Claude Code', 'jsonl')).toEqual({ label: 'Claude Code' })
    expect(splitAgentDisplayName('Claude Code (ACP)', 'acp')).toEqual({ label: 'Claude Code', badge: 'ACP' })
    expect(splitAgentDisplayName('My Custom', 'acp')).toEqual({ label: 'My Custom', badge: 'ACP' })
  })

  it('hides uninstalled optional ACP bridge presets while keeping installed ones', () => {
    const filtered = filterAgentsForPicker([
      { id: 'codex-cli', available: false },
      { id: 'agy-acp', available: true },
      { id: 'claude-code', available: true },
      { id: 'claude-acp', available: false },
      { id: 'codex-acp', available: false },
      { id: 'gemini-acp', available: false },
    ])
    expect(filtered.map((a) => a.id)).toEqual(['agy-acp', 'claude-code', 'codex-cli', 'gemini-acp'])

    const withInstalledBridge = filterAgentsForPicker([
      { id: 'claude-code', available: true },
      { id: 'claude-acp', available: true },
    ])
    expect(withInstalledBridge.map((a) => a.id)).toEqual(['claude-code', 'claude-acp'])
  })

  it('opens custom listbox, groups uninstalled items, skips disabled items, and dispatches change on selection', async () => {
    document.body.innerHTML = `<div class="wrap"><select id="agent-sel" aria-label="Agent"></select></div>`
    const select = document.getElementById('agent-sel') as HTMLSelectElement

    const addOpt = (val: string, label: string, opts?: { badge?: string; group?: string; disabled?: boolean; selected?: boolean }) => {
      const o = document.createElement('option')
      o.value = val
      o.textContent = label
      o.dataset.label = label
      if (opts?.badge) o.dataset.badge = opts.badge
      if (opts?.group) o.dataset.group = opts.group
      if (opts?.disabled) o.disabled = true
      if (opts?.selected) o.selected = true
      select.appendChild(o)
    }

    addOpt('antigravity', 'Antigravity', { badge: 'ACP', selected: true })
    addOpt('claude', 'Claude Code')
    addOpt('codex', 'Codex CLI', { group: '未安装', disabled: true })
    addOpt('gemini', 'Gemini CLI', { badge: 'ACP', group: '未安装', disabled: true })

    enhanceCustomSelect(select, { variant: 'agent', minMenuWidth: 230 })
    const onChange = vi.fn()
    select.addEventListener('change', onChange)

    const trigger = document.querySelector<HTMLButtonElement>('.bp-select-trigger')!
    expect(trigger).toBeTruthy()
    expect(trigger.querySelector('.bp-select-value')?.textContent).toBe('Antigravity')
    expect(trigger.querySelector('.bp-select-trigger-badge')?.textContent).toBe('ACP')

    // Open menu
    trigger.click()
    await vi.waitFor(() => expect(document.querySelector('.bp-select-menu')).toBeTruthy())

    // Single group header for uninstalled items
    const groups = document.querySelectorAll('.bp-select-group-head')
    expect(groups).toHaveLength(1)
    expect(groups[0].textContent?.trim()).toBe('未安装')

    // Clicking disabled option does not change selection or close menu
    const disabledOpt = document.querySelector<HTMLButtonElement>('[data-value="codex"]')!
    expect(disabledOpt.disabled).toBe(true)
    disabledOpt.click()
    expect(select.value).toBe('antigravity')
    expect(onChange).not.toHaveBeenCalled()

    // Clicking enabled option selects it, closes menu, and fires change
    const claudeOpt = document.querySelector<HTMLButtonElement>('[data-value="claude"]')!
    claudeOpt.click()
    await vi.waitFor(() => expect(document.querySelector('.bp-select-menu')).toBeNull())
    expect(select.value).toBe('claude')
    expect(onChange).toHaveBeenCalledOnce()
    expect(trigger.querySelector('.bp-select-value')?.textContent).toBe('Claude Code')
    expect(trigger.querySelector('.bp-select-trigger-badge')).toBeNull()
  })

  it('supports keyboard navigation (skipping disabled items), Escape close, and mutual exclusion across selects', async () => {
    document.body.innerHTML = `
      <select id="sel-a">
        <option value="a1" selected>One</option>
        <option value="a2" disabled>Disabled</option>
        <option value="a3">Three</option>
      </select>
      <select id="sel-b">
        <option value="b1" selected>Beta</option>
        <option value="b2">Gamma</option>
      </select>
    `
    const selA = document.getElementById('sel-a') as HTMLSelectElement
    const selB = document.getElementById('sel-b') as HTMLSelectElement
    enhanceCustomSelect(selA, { variant: 'form' })
    enhanceCustomSelect(selB, { variant: 'form' })

    const triggerA = document.querySelector<HTMLButtonElement>('[data-for-select="sel-a"]')!
    const triggerB = document.querySelector<HTMLButtonElement>('[data-for-select="sel-b"]')!

    // Open A via ArrowDown, move down skipping disabled 'a2' to 'a3', commit with Enter
    triggerA.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await vi.waitFor(() => expect(document.querySelector('[data-menu-for="sel-a"]')).toBeTruthy())
    triggerA.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await vi.waitFor(() =>
      expect(document.querySelector('[data-menu-for="sel-a"] [data-value="a3"]')?.classList.contains('is-focused')).toBe(
        true,
      ),
    )
    triggerA.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await vi.waitFor(() => expect(document.querySelector('[data-menu-for="sel-a"]')).toBeNull())
    expect(selA.value).toBe('a3')

    // Opening B closes A automatically
    triggerA.click()
    await vi.waitFor(() => expect(document.querySelector('[data-menu-for="sel-a"]')).toBeTruthy())
    triggerB.click()
    await vi.waitFor(() => {
      expect(document.querySelector('[data-menu-for="sel-a"]')).toBeNull()
      expect(document.querySelector('[data-menu-for="sel-b"]')).toBeTruthy()
    })

    // Escape closes B
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await vi.waitFor(() => expect(document.querySelector('[data-menu-for="sel-b"]')).toBeNull())

    // Programmatic update syncs cleanly
    selB.value = 'b2'
    syncCustomSelect(selB)
    await vi.waitFor(() => expect(triggerB.querySelector('.bp-select-value')?.textContent).toBe('Gamma'))
  })
})
