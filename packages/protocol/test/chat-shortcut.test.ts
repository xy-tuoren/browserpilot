import { describe, expect, it } from 'vitest'
import {
  bindShortcutInputs, chatToolStep, makeChatShortcut, reusableShortcut, shortcutPreview, validateShortcutTemplate, validateWorkflowSteps,
} from '../src/index.js'

describe('chat shortcut templates', () => {
  const open = { action: 'navigate', url: 'https://example.com/shop' }

  it('extends only validated templates across a reply without exposing or merging distinct field values', () => {
    const turn = (value: string) => [{ action: 'fill', target: '#notes', value }, { action: 'assert_value', target: '#notes', value }]
    const first = makeChatShortcut(turn('private note'), true)!
    if (!('steps' in first)) throw new Error('Missing initial template')
    const combined = makeChatShortcut(turn('different note'), true, first.steps)!
    expect(combined).toMatchObject({ checked: true })
    expect(JSON.stringify(combined)).not.toMatch(/private note|different note/)
    if (!('steps' in combined)) throw new Error('Missing combined template')
    expect(combined.steps.map(s => s.inputName)).toEqual(['notes', 'notes', 'notes2', 'notes2'])
    expect(first.steps).toHaveLength(2)
    expect(makeChatShortcut([{ action: 'click', target: '#send' }], true, first.steps)).toMatchObject({ checked: false })
    expect(makeChatShortcut([], true, first.steps)).toEqual(first)
    expect(makeChatShortcut([{ action: 'assert_value', target: '#notes', value: 'private note' }], true, first.steps))
      .toEqual({ issue: 'sensitive' })
    expect(makeChatShortcut(turn('ok'), true, Array(99).fill(open))).toEqual({ issue: 'unsupported' })
    expect(makeChatShortcut(turn('ok'), true, [{ action: 'click', target: '[e4]' }])).toEqual({ issue: 'target' })
  })

  it('copies an existing flow for the current site and asks for fixed fields without invalidating existing inputs', () => {
    const steps = [open, { action: 'fill', target: '#notes', value: 'private memo' },
      { action: 'assert_value', target: '#notes', value: 'private memo' },
      { action: 'fill', target: '#second', inputName: 'notes' }]
    const result = reusableShortcut(steps, { fromCurrentPage: true, askForValues: true })
    expect(JSON.stringify(result)).not.toContain('private memo')
    expect(result.map(s => s.inputName)).toEqual(['notes2', 'notes2', 'notes'])
    expect(result.every(s => s.expectedOrigin === 'https://example.com')).toBe(true)
    expect(bindShortcutInputs(result, { notes: 'second', notes2: 'first' }).map(s => s.value)).toEqual(['first', 'first', 'second'])
    expect(steps[1]).toMatchObject({ value: 'private memo' })
    expect(() => reusableShortcut([open, { action: 'click', target: '#go', expectedOrigin: 'https://other.example' }],
      { fromCurrentPage: true })).toThrow()
    expect(() => reusableShortcut([open, { action: 'fill', target: '#password', value: 'do not copy' }],
      { askForValues: true })).toThrow()
  })

  it('parameterizes typed text and linked checks without retaining form contents', () => {
    const raw = [
      open,
      { action: 'fill', target: '#search', value: 'first example' },
      { action: 'assert_value', target: '#search', value: 'first example' },
      { action: 'type', target: '#date', text: '2026-10-12' },
      { action: 'assert_text', target: '#results', value: 'first example' },
    ]
    const draft = makeChatShortcut(raw, true)
    if (!draft || 'issue' in draft) throw new Error('Expected a shortcut')
    expect(draft.checked).toBe(true)
    expect(draft.steps.map(s => s.inputName)).toEqual([undefined, 'query', 'query', 'date', 'query'])
    expect(JSON.stringify(draft)).not.toMatch(/first example|2026-10-12/)
    expect(raw[1]).toMatchObject({ value: 'first example' })
    expect(validateShortcutTemplate(draft.steps)).toEqual(draft.steps)
    expect(() => validateWorkflowSteps(draft.steps)).toThrow(/provide shortcut inputs/)
    expect(() => bindShortcutInputs(draft.steps, { query: 'one' })).toThrow(/date/)
    const values = { query: 'a >> b " c', date: '2027-01-15' }
    const replay = bindShortcutInputs(draft.steps, values)
    expect(replay[1]).toEqual({ action: 'fill', target: '#search', value: values.query })
    expect(replay[2].value).toBe(values.query)
    expect(replay[3].text).toBe(values.date)
    expect(replay[4].value).toBe(values.query)
    expect(draft.steps[1].value).toBeUndefined()
  })

  it('rejects template injection into targets, URLs, keys and conflicting literals', () => {
    for (const step of [
      { ...open, inputName: 'url' }, { action: 'click', target: '#btn', inputName: 'id' },
      { action: 'press_key', key: 'Enter', inputName: 'key' }, { action: 'fill', target: '#q', inputName: 'q', value: 'old' },
      { action: 'fill', target: '#q', inputName: '__proto__' },
    ]) expect(() => validateShortcutTemplate([step])).toThrow()
    expect(() => bindShortcutInputs([{ action: 'type', target: '#q', inputName: 'constructor' }], {})).toThrow()
  })

  it('disallows ephemeral refs in every target position and never returns a partial flow', () => {
    for (const step of [
      { action: 'click', target: 'e1' }, { action: 'hover', target: '@e42' },
      { action: 'assert_visible', target: '[e1]' }, { action: 'wait', selector: 'aria-ref=e7' },
      { action: 'scroll', untilTarget: 'e8' }, { action: 'wait', frame: 'e9', selector: '.ok' },
      { action: 'drag', fromTarget: '#from', toTarget: 'iframe >> e2' },
    ]) expect(makeChatShortcut([open, step])).toEqual({ issue: 'target' })
  })

  it('refuses private inputs and credentials even inside a valid sequence', () => {
    for (const url of [
      'https://me:pass@example.test', 'https://example.test/?token=1',
      'https://example.test/?%73ig=aa', 'https://example.test/#access_token=test',
    ]) expect(makeChatShortcut([{ ...open, url }])).toEqual({ issue: 'sensitive' })
    for (const target of ['#password', '#otp', 'input[name="cc-number"]', 'label=验证码']) {
      expect(makeChatShortcut([open, { action: 'fill', target, value: 'test' }])).toEqual({ issue: 'sensitive' })
    }
    expect(makeChatShortcut([{ ...open, url: 'javascript:void(0)' }])).toEqual({ issue: 'unsupported' })
    expect(makeChatShortcut([open, { action: 'assert_value', target: '#id', value: 'private' }])).toEqual({ issue: 'sensitive' })
  })

  it('requires a proven final check and preserves gesture semantics', () => {
    expect(makeChatShortcut([open], true)).toMatchObject({ checked: false })
    const check = chatToolStep('browser_wait', { selector: '#count', expectedText: '3' })!
    expect(makeChatShortcut([open, check])).toMatchObject({ checked: false })
    expect(makeChatShortcut([open, check, { action: 'click', target: 'button' }], true)).toMatchObject({ checked: false })
    expect(makeChatShortcut([open, check], true)).toMatchObject({ checked: true })
    expect(makeChatShortcut([check], true)).toBeUndefined()
    expect(chatToolStep('browser_click', { target: '#a', strict: true, clickCount: 2 })).toEqual({ action: 'dblclick', target: '#a', strict: true })
    expect(chatToolStep('browser_click', { target: '#a', button: 'right' })).toBeUndefined()
    expect(chatToolStep('browser_type', { text: 'unscoped' })).toBeUndefined()
    expect(chatToolStep('browser_fill', { clear: false })).toBeUndefined()
    expect(chatToolStep('browser_wait', { fn: 'evil()' })).toBeUndefined()
    expect(chatToolStep('browser_press_key', { key: 'Enter', repeat: 2 })).toBeUndefined()
  })

  it('limits preview data to input labels, safe identifiers and origins', () => {
    const preview = shortcutPreview({ name: 'test', steps: [
      { action: 'navigate', url: 'https://example.org/private?q=secret' },
      { action: 'fill', inputName: 'query', target: '#q', expectedOrigin: 'https://example.org' },
      { action: 'fill', inputName: 'private@example.org', target: '[data-user="hidden"]', expectedOrigin: 'https://example.org/private' },
    ] })
    expect(preview.steps?.[1]).toEqual({ action: 'fill', target: '#q', inputName: 'query', expectedOrigin: 'https://example.org' })
    expect(JSON.stringify(preview)).not.toMatch(/private|hidden|secret/)
  })
})
