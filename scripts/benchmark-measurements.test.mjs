import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { createMeasurementRecorder } from './benchmark-measurements.mjs'

test('actual calls, durations, returned errors and thrown errors are measured separately from model rounds', async () => {
  let clock = 0
  const recorder = createMeasurementRecorder({ now: () => clock, wall: () => new Date(clock).toISOString() })
  await recorder.task('sample', 'Sample workflow', async () => {
    await recorder.call('success', async () => { clock += 100; return { content: [] } })
    await recorder.call('expected-guardrail', async () => { clock += 200; return { isError: true, content: [{ text: 'blocked' }] } })
    await recorder.call('transport-failure', async () => { clock += 300; throw new Error('disconnected') })
  })
  assert.equal(recorder.tasks[0].passed, false)
  assert.equal(recorder.tasks[0].error, 'disconnected')
  assert.deepEqual(recorder.tasks[0].metrics, {
    wall_seconds: 0.6, tool_seconds: 0.6000000000000001, tool_calls: 3,
    tool_errors: 2, wrong_actions: null, model_tool_roundtrips: null,
  })
  assert.equal(recorder.trace.length, 3)
  assert.equal(recorder.trace[1].error, 'blocked')
  assert.equal(recorder.trace[2].finished_at, '1970-01-01T00:00:00.600Z')
  assert.match(recorder.tasks[0].unavailable.model_tool_roundtrips, /no model was invoked/i)
})

test('per-task totals reset and non-tool task time remains in wall time', async () => {
  let clock = 0
  const recorder = createMeasurementRecorder({ now: () => clock })
  await recorder.task('first', 'First', async () => {
    clock += 1000
    await recorder.call('fill', async () => { clock += 100; return {} })
  })
  await recorder.task('second', 'Second', async () => ({ detail: 'no calls' }))
  assert.equal(recorder.tasks[0].metrics.wall_seconds, 1.1)
  assert.equal(recorder.tasks[0].metrics.tool_seconds, 0.1)
  assert.equal(recorder.tasks[1].metrics.tool_calls, 0)
  assert.equal(recorder.tasks[1].detail, 'no calls')
  assert.equal(recorder.tasks[1].passed, true)
})

test('setup calls cannot silently leak into measured tasks', async () => {
  const recorder = createMeasurementRecorder()
  await assert.rejects(() => recorder.call('setup', async () => ({})), /active task/)
  assert.equal(recorder.trace.length, 0)
})
