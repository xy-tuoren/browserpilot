import { describe, expect, it, vi } from 'vitest'
import { readShortcutEventStream } from '../src/index.js'

function stream(...events: unknown[]) {
  const bytes = new TextEncoder().encode(events.map((e) => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join(''))
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (let n = 0; n < bytes.length; n += 17) c.enqueue(bytes.slice(n, n + 17))
      c.close()
    },
  }).getReader()
}

const start = { type: 'start', runId: 'r', actions: ['click', 'assert_text'] }
const progress = { type: 'progress', runId: 'r', completed: 1, status: 'running' }
const end = { type: 'finish', runId: 'r', completed: 2, status: 'done' }

describe('shortcut event stream', () => {
  it('streams progress while returning success only after a complete, matching result', async () => {
    const update = vi.fn()
    const result = await readShortcutEventStream(stream(start, progress, end), update, 'incomplete')
    expect(update.mock.calls).toEqual([[start], [progress]])
    expect(result).toEqual(end)
  })

  it('keeps useful failure context but strips unsafe or mismatched samples on receipt', async () => {
    const failure = { ...end, completed: 1, status: 'failed', reason: 'assertion' }
    const read = async (diagnostic: unknown) =>
      readShortcutEventStream(stream(start, progress, { ...failure, diagnostic }), vi.fn(), 'incomplete')
    const safe = { kind: 'text', problem: 'mismatch', expected: '3 笔', actual: '4 笔' }
    expect((await read(safe)).diagnostic).toEqual(safe)
    for (const diagnostic of [
      { ...safe, actual: 'PIN 123456' }, { ...safe, expected: 'apiKey=private' },
      { ...safe, actual: 'PIN 123' }, { ...safe, expected: '信用卡安全码 123' },
      { ...safe, actual: 'AB\u200bCD' }, { ...safe, actual: 'ＡＢＣ １２３４５６' },
      { ...safe, expected: 'Auth code ABcd' }, { ...safe, actual: 'CVC 123' },
      { ...safe, kind: 'value' }, { ...safe, problem: 'not-visible' }, { ...safe, actual: { value: 'raw' } },
    ]) {
      const result = await read(diagnostic)
      expect(result.status).toBe('failed')
      expect(result.diagnostic || {}).not.toHaveProperty('actual')
      expect(result.diagnostic || {}).not.toHaveProperty('expected')
    }
  })

  it.each([
    [start, progress],
    [start, { ...end, runId: 'other' }],
    [start, { ...end, completed: 1 }],
    [start, { ...progress, completed: -1 }, end],
    [start, { ...progress, status: 'done' }, end],
    [start, { ...start, actions: [] }, end],
    [start, progress, { ...end, status: 'green' }],
    [end],
    [start, progress, end, end],
  ])('never reports ambiguous results as complete (%j)', async (...frames) => {
    await expect(readShortcutEventStream(stream(...frames), vi.fn(), 'incomplete')).rejects.toThrow('incomplete')
  })
})
