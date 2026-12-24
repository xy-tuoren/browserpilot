import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TaskSummary } from '@browserpilot/protocol'

const saved: Record<string, TaskSummary[]> = {}
const task = (tabId: number): TaskSummary => ({
  runId: 'sp_123_' + tabId, source: 'cli', tabId, status: 'running', action: 'click', startedAt: Date.now(),
})
beforeEach(() => {
  vi.useFakeTimers()
  vi.resetModules()
  delete saved.browserpilot_tasks_v1
  vi.stubGlobal('chrome', { storage: { session: {
    set: async (item: object) => Object.assign(saved, structuredClone(item)),
    remove: async (key: string) => { delete saved[key] },
    get: async () => structuredClone(saved),
  } } })
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

it('withdraws obsolete prompts and only interrupts in-flight work for a lost tab or bridge', async () => {
  const log = await import('../src/bg/task-history.js')
  const change = vi.fn()
  for (const id of [1, 2]) {
    await log.saveTask(task(id))
    log.setPageApproval({ id: task(id).runId, tabId: id, action: 'click', source: 'cli', expiresAt: Date.now() + 5000 }, change)
  }
  await log.saveTask({ ...task(3), status: 'done' })
  expect(saved.browserpilot_tasks_v1).toHaveLength(1)
  await log.interruptTasks(1)
  expect(log.pendingApprovals().map(p => p.tabId)).toEqual([2])
  expect(log.recentTasks().map(t => t.status)).toEqual(['done', 'running', 'unknown'])
  await log.interruptTasks()
  expect(log.pendingApprovals()).toEqual([])
  expect(saved.browserpilot_tasks_v1.map(t => t.status)).toEqual(['done', 'unknown', 'unknown'])
  expect(vi.getTimerCount()).toBe(0)
  await log.saveTask(task(2))
  expect(log.recentTasks()[1].status).toBe('unknown')
  await log.saveTask({ ...task(2), status: 'done' })
  expect(log.recentTasks()[0].status).toBe('done')
})

it('restores 24 redacted summaries per browser session, forgets a conversation, and never revives an approval', async () => {
  const log = await import('../src/bg/task-history.js')
  for (let i = 1; i <= 26; i++) {
    const item = { ...task(i), status: 'done' as const, query: 'secret/url', text: 'private-draft' }
    await log.saveTask(item)
  }
  await log.saveTask({ ...task(27), source: 'chat', status: 'done', conversationId: 'conv_1_2', action: 'private_tool_name' })
  log.setPageApproval({ id: task(25).runId, tabId: 25, source: 'chat', action: 'click', expiresAt: Date.now() + 5000 }, () => {})
  expect(JSON.stringify(saved)).not.toMatch(/secret|private/)
  vi.resetModules()
  const next = await import('../src/bg/task-history.js')
  await next.restoreTasks()
  expect(next.recentTasks()).toHaveLength(24)
  expect(next.pendingApprovals()).toEqual([])
  await next.clearTasks('conv_1_2')
  expect(next.recentTasks()).toHaveLength(23)
  await next.clearTasks()
  expect(next.recentTasks()).toEqual([])
  expect(saved).toEqual({})
})
