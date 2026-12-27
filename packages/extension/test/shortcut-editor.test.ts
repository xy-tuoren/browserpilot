import { describe, expect, it } from 'vitest'
import { bindShortcutInputs, isChatCommandName, type ReplayFlowStep } from '@browserpilot/protocol'
import { configureInputs, inputLabel, stepDescription, stepLocator, suggestShortcut } from '../src/sidepanel/shortcut-editor.js'
import { shortcutForMessage, type ChatMessage } from '../src/sidepanel/chat-utils.js'

describe('side panel shortcut editor', () => {
  it('explains checks, separates technical IDs, and keeps private selectors out of previews', () => {
    const target = { action: 'click', target: '#apply' }
    expect(stepDescription(target, 'zh')).toBe('点击页面元素')
    expect(stepLocator(target)).toBe('#apply')
    expect(stepDescription({ ...target, target: 'role=button[name="确认筛选"]' }, 'zh')).toBe('点击「确认筛选」')
    expect(stepDescription({ action: 'assert_visible', target: '#gate' }, 'en')).toBe('Check that the element is visible')
    expect(stepDescription({ action: 'assert_text', target: '#apply', value: '1' }, 'zh')).toBe('核对文字是否包含「1」')
    expect(stepDescription({ action: 'assert_text_exact', target: '#apply', value: '1' }, 'zh')).toBe('核对完整文字是否为「1」')
    expect(stepDescription({ action: 'assert_value', inputName: 'notes' }, 'zh')).toBe('核对「备注」的内容')
    expect(inputLabel('notes2', true)).toBe('备注 2')
    for (const locator of ['[data-user="test@somewhere.org"]', 'label=test@somewhere.org', '#token', 'text=https://example.com?id=123']) {
      expect(stepDescription({ ...target, target: locator }, 'en')).not.toMatch(/test@|token|example\.com/)
      expect(stepLocator({ ...target, target: locator })).toBeUndefined()
    }
  })

  it('suggests an editable project name without copying parameters and chooses an unused command', () => {
    const steps = [{ action: 'navigate', url: 'https://github.com/example/MSnip?section=notes' }]
    expect(suggestShortcut(steps, 'zh', [])).toEqual({ title: '打开 MSnip', name: 'msnip' })
    expect(suggestShortcut(steps, 'en', ['msnip', 'msnip-2'])).toEqual({ title: 'Open MSnip', name: 'msnip-3' })
    expect(stepDescription(steps[0], 'zh')).not.toContain('section')
    expect(isChatCommandName('my-search_2')).toBe(true)
    for (const bad of ['name-', '-name', 'Name', 'a b', '/', '中文', 'x'.repeat(49)]) expect(isChatCommandName(bad)).toBe(false)
  })

  it('updates a fixed input and its checks together while letting the other field vary', () => {
    const steps: ReplayFlowStep[] = [
      { action: 'fill', target: '#search', inputName: 'query' },
      { action: 'assert_value', target: '#search', inputName: 'query' },
      { action: 'type', target: '#date', inputName: 'date' },
    ]
    const daily = configureInputs(steps, new Map(), new Map([['query', 'today']]))
    expect(daily.slice(0, 2).map(s => s.datePreset)).toEqual(['today', 'today'])
    expect(daily[2]).toEqual(steps[2])
    expect(() => configureInputs(steps, new Map([['query', 'blue']]), new Map([['query', 'today']]))).toThrow()
    const fixed = configureInputs(steps, new Map([['query', 'blue']]))
    expect(fixed[0]).toEqual({ action: 'fill', target: '#search', value: 'blue' })
    expect(fixed[1].value).toBe('blue')
    expect(fixed[2]).toEqual(steps[2])
    expect(bindShortcutInputs(fixed, { date: 'Monday' })[2].text).toBe('Monday')
    expect(() => configureInputs(steps, new Map([['query', '   ']]))).toThrow()
    expect(() => configureInputs(steps, new Map([['query', 'Bearer credential']]))).toThrow()
    expect(steps[0].value).toBeUndefined()
  })

  it('refuses partial, ambiguous, unconfirmed and sensitive turns, even when earlier tools succeeded', () => {
    const msg: ChatMessage = {
      role: 'assistant', id: 'a', text: '', thinking: '', permissions: [],
      tools: [{ callId: 'n', name: 'browser_navigate', status: 'ok', input: { url: 'https://example.org', tabId: 2 } }],
    }
    const withTool = (name: string, input: unknown) => shortcutForMessage({
      ...msg, tools: [...msg.tools, { name, input, callId: 'b', status: 'ok' }],
    })
    expect(withTool('browser_click', { target: 'e1' })).toEqual({ issue: 'target' })
    expect(withTool('browser_click', { target: '#go', tabId: 3 })).toEqual({ issue: 'multiple-tabs' })
    expect(withTool('browser_fill', { target: '#password', value: 'test' })).toEqual({ issue: 'sensitive' })
    expect(withTool('browser_exec', { code: 'ignored' })).toEqual({ issue: 'unsupported' })
    expect(withTool('browser_click', { x: 1, y: 2 })).toEqual({ issue: 'unsupported' })
    expect(withTool('browser_snapshot', {})).toMatchObject({ checked: false, steps: [{ action: 'navigate' }] })
    expect(shortcutForMessage({ ...msg, interrupted: true })).toBeUndefined()
    expect(shortcutForMessage({ ...msg, shortcut: { issue: 'sensitive' } })).toEqual({ issue: 'sensitive' })
    expect(shortcutForMessage({ ...msg, tools: [{ ...msg.tools[0], status: 'error' }] })).toBeUndefined()
  })
})
