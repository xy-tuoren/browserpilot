import { describe, expect, it } from 'vitest'
import { parseWorkflowPayload, validateWorkflowSteps, WORKFLOW_VERSION } from '../src/index.js'

describe('workflow files', () => {
  const steps = [
    { action: 'navigate', url: 'https://example.test/' },
    { action: 'assert_value', target: '#field', value: '' },
    { action: 'wait', text: 'Saved', gone: true },
    { action: 'select_option', target: '#multiple', value: [] },
  ]
  it('accepts exported files, legacy objects and bare batch arrays', () => {
    for (const input of [steps, { steps }, { version: WORKFLOW_VERSION, title: 'Test', steps }]) {
      expect(parseWorkflowPayload(JSON.stringify(input)).steps).toEqual(steps)
    }
    expect(() => parseWorkflowPayload(JSON.stringify({ version: 99, steps }))).toThrow(/version.*99/)
    expect(() => parseWorkflowPayload('[]')).toThrow(/non-empty/)
  })

  it.each([
    { action: 'unknown' },
    { action: 'click', target: '#item', clientId: 'other' },
    { action: 'assert_value', target: '#field' },
    { action: 'assert_text', target: '#field', value: '  ' },
    { action: 'assert_text', target: '#field', frame: '#child', value: 'Done' },
    { action: 'wait', selector: '#form', ms: 100 },
    { action: 'wait', selector: '#form', expectedValue: 'Done' },
    { action: 'wait', state: 'hidden' },
    { action: 'wait', gone: true },
    { action: 'scroll', direction: ['up'] },
    { action: 'fill', target: '#field', value: {} },
    { action: 'drag', fromTarget: '#first' },
    { action: 'check' },
    { action: 'click', target: '#foo', timeoutMs: -5 },
    { action: 'select_option', target: '#foo', value: [null] },
  ])('rejects malformed step %j with its position', (step) => {
    expect(() => validateWorkflowSteps([steps[0], step])).toThrow(/Step 2\/2/)
  })
})
