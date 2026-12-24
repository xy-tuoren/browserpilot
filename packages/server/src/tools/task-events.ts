import { randomUUID } from 'node:crypto'
import type { SessionManager } from '@browserpilot/core'
import type { TaskSummary } from '@browserpilot/protocol'
import type { ToolExecutionResult, ToolRuntimeContext } from './types.js'

/** One top-level browser request per record. Inner steps only contribute to the technical log. */
export function startExternalTask(
  manager: SessionManager, ctx: ToolRuntimeContext, name: string, args: Record<string, unknown>, startedAt: number,
  currentTab: () => number | undefined,
) {
  const source = ctx.call?.source
  if (!source || ctx.shortcutRun || ctx.shortcutCapture || ctx.call?.taskId) return
  if (['browser_status', 'browser_tabs', 'browser_frames', 'browser_memory', 'browser_schedule'].includes(name) ||
    (name === 'browser_shortcuts' && args.action !== 'run') ||
    (name === 'browser_batch' && !Array.isArray(args.steps))) return
  const transport = manager.getTransport() as { rpc?: (method: string, data: object) => Promise<unknown> }
  if (!transport.rpc) return
  const runId = randomUUID()
  const action = name === 'browser_wait' && args.expectedText !== undefined ? 'assert_text'
    : name === 'browser_wait' && args.expectedValue !== undefined ? 'assert_value'
    : name.replace(/^browser_/, '')
  const report = (status: TaskSummary['status'], result?: ToolExecutionResult) => {
    const receipt = result?.structuredContent
    const reason = receipt?.reason
    const tabId = currentTab() ?? (typeof result?.meta?.tabId === 'number' ? result.meta.tabId : undefined)
    const summary: TaskSummary = {
      runId, source, action, status, startedAt, tabId,
      outcome: receipt?.status === 'verified' ? 'verified'
        : reason === 'approval_denied' || reason === 'approval_expired' || reason === 'approval_changed' ? reason : undefined,
      completed: receipt?.completed, total: receipt?.total,
      ...(status !== 'running' && { finishedAt: Date.now() }),
    }
    void transport.rpc?.('extension.taskStatus', summary).catch(() => {})
  }
  const timer = setTimeout(() => report('running'), 400)
  return {
    runId,
    finish(result?: ToolExecutionResult) {
      clearTimeout(timer)
      const status = result?.structuredContent?.status
      report(status === 'cancelled' ? 'stopped' : status === 'unknown' ? 'unknown'
        : !result || result.isError ? 'failed' : 'done', result)
    },
  }
}
