import { describe, expect, it } from 'vitest'
import {
  bindShortcutInputs, parseWorkflowPayload, reusableShortcut, shortcutDateValue, shortcutPreview,
  validateShortcutTemplate, validateWorkflowSteps, type ReplayFlowStep,
} from '../src/index.js'

describe('local calendar dates in saved shortcuts', () => {
  const field = { action: 'fill', target: '#day', inputName: 'day', datePreset: 'yesterday' } as const
  const check = { ...field, action: 'assert_value' }
  const typed = { ...field, action: 'type', target: '#notes' }
  const date = new Date(2024, 2, 1, 0, 5)
  it('uses local calendar days at month, week, leap year and year boundaries', () => {
    expect(shortcutDateValue('today', date)).toBe('2024-03-01')
    expect(shortcutDateValue('yesterday', date)).toBe('2024-02-29')
    expect(shortcutDateValue('tomorrow', new Date(2024, 11, 31, 23, 55))).toBe('2025-01-01')
    expect(shortcutDateValue('month-start', new Date(2024, 2, 31))).toBe('2024-03-01')
    expect(shortcutDateValue('week-start', new Date(2024, 2, 3))).toBe('2024-02-26')
    expect(shortcutDateValue('week-start', new Date(2024, 2, 4))).toBe('2024-03-04')
    expect(shortcutDateValue('previous-month-start', new Date(2024, 0, 31))).toBe('2023-12-01')
    expect(shortcutDateValue('previous-month-end', date)).toBe('2024-02-29')
    expect(shortcutDateValue('previous-month-end', new Date(2025, 2, 30))).toBe('2025-02-28')
    expect(date.getDate()).toBe(1)
  })

  it('binds all uses to one local day per run without persisting it or prompting for it', () => {
    const sample = [field, check, typed, { ...check, action: 'assert_text_exact', target: '#summary' },
      { action: 'fill', target: '#query', inputName: 'query' }]
    const saved = validateShortcutTemplate(sample)
    expect(saved).toEqual(sample)
    const resolved = bindShortcutInputs(saved, { query: 'orders' }, date)
    expect(resolved.map(step => step.value ?? step.text)).toEqual([...Array(4).fill('2024-02-29'), 'orders'])
    expect(resolved[2]).toEqual({ action: 'type', target: '#notes', text: '2024-02-29' })
    expect(JSON.stringify(resolved)).not.toMatch(/datePreset|inputName/)
    expect(bindShortcutInputs(saved, { query: 'items' }, new Date(2024, 2, 2))[1].value).toBe('2024-03-01')
    expect(() => bindShortcutInputs(saved)).toThrow(/query/)
    expect(() => bindShortcutInputs([field], { day: 'override' })).toThrow()
    expect(shortcutPreview({ name: 'report', steps: saved }).steps?.[0]).toEqual(field)
    expect(saved).toEqual(sample)
  })

  it('allows templates in shortcut files only and rejects ambiguous or unsafe substitutions', () => {
    const raw = JSON.stringify({ version: 1, steps: [field] })
    expect(parseWorkflowPayload(raw, validateShortcutTemplate).steps).toEqual([field])
    expect(() => parseWorkflowPayload(raw)).toThrow()
    expect(() => parseWorkflowPayload('{"version":999,"steps":[]}', validateShortcutTemplate)).toThrow(/version/)
    const invalid = [
      { ...field, action: 'click' }, { ...field, target: '#password' }, { ...field, inputName: undefined },
      { ...field, value: 'literal' }, { ...field, datePreset: 'eval(1)' }, { ...field, datePreset: null },
      { action: 'navigate', url: 'https://example.org', datePreset: 'today' },
    ] as ReplayFlowStep[]
    for (const step of invalid) {
      expect(() => validateShortcutTemplate([step])).toThrow()
      expect(() => validateWorkflowSteps([step])).toThrow()
    }
    expect(() => validateShortcutTemplate([field, { ...check, datePreset: 'today' }])).toThrow()
    expect(() => validateShortcutTemplate([field, { ...check, datePreset: undefined }])).toThrow()
    const preview = shortcutPreview({ name: 'safe', steps: invalid })
    expect(JSON.stringify(preview)).not.toContain('eval(1)')
  })

  it('changes a copy and its matching checks by reviewed step, even when skipping navigation', () => {
    const source: ReplayFlowStep[] = [{ action: 'navigate', url: 'https://example.org' },
      { action: 'fill', target: '#start', value: 'private' },
      { action: 'assert_value', target: '#start', value: 'private' }, field, check]
    const copy = reusableShortcut(source, {
      fromCurrentPage: true, askForValues: true,
      dateFields: [{ index: 1, datePreset: 'month-start' }, { index: 3, datePreset: null }],
    })
    expect(copy.map(s => s.datePreset)).toEqual(['month-start', 'month-start', undefined, undefined])
    expect(bindShortcutInputs(copy, { day: 'custom' }, date).map(s => s.value))
      .toEqual(['2024-03-01', '2024-03-01', 'custom', 'custom'])
    expect(JSON.stringify(copy)).not.toContain('private')
    expect(source[1].value).toBe('private')
    const update = { index: 3, datePreset: 'tomorrow' } as const
    for (const dateFields of [[update, update], [{ ...update, index: 0 }], [{ ...update, index: 7 }],
      [{ ...update, index: 2 }], [{ ...update, index: 1 }], [{ ...update, datePreset: 'end' }]]) {
      expect(() => reusableShortcut(source, { dateFields: dateFields as never })).toThrow()
    }
  })
})
