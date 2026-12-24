import { describe, expect, it } from 'vitest'
import { activitySummary } from '../src/activity.js'

describe('display-only activity metadata', () => {
  it('removes query, hash, credentials and paths at the bridge, including legacy CDP entries', () => {
    const url = 'https://user:password@example.test:8443/private-path?session=private-token#private-anchor'
    expect(activitySummary('navigate', { url })).toEqual({ detail: 'https://example.test:8443' })
    expect(activitySummary('Page.navigate', undefined, url)).toEqual({ detail: 'https://example.test:8443' })
    expect(activitySummary('navigate', { url: 'file:///private/note.txt' })).toEqual({})
  })

  it('ignores freeform detail, legacy replay payloads, scripts and ordinary user inputs', () => {
    const args = { target: '#notes', text: 'private-message', value: 'private-note', code: 'private-script' }
    for (const action of ['fill', 'type', 'fill_form', 'select_option', 'press_key', 'assert_value', 'exec',
      'snapshot', 'batch', 'bookmarks', 'download.complete', 'element.picked', 'tab.attach', 'tab.detached']) {
      const record = activitySummary(action, args, 'private legacy data')
      expect(JSON.stringify(record)).not.toContain('private')
      expect(record.step).toBeUndefined()
    }
    expect(activitySummary('click', { ...args, target: '#apply' })).toEqual({
      detail: '#apply', step: { action: 'click', target: '#apply' },
    })
    expect(activitySummary('click', { target: 'text=private' })).toEqual({})
    expect(activitySummary('click', { target: '#password' })).toEqual({})
  })
})
