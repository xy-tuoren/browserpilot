import { randomUUID } from 'node:crypto'
import { assertCanPrompt, type BrowserPilotTab, type SessionManager } from '@browserpilot/core'
import { isHandoff, isTaskOutcome, waitAssertion, type TaskSummary } from '@browserpilot/protocol'
import type { ToolDispatchContext, ToolExecutionResult, ToolRuntimeContext } from './types.js'

/** Announce only the destination and expiry, never the user's instructions or page contents. */
export function pageRequest(tab: BrowserPilotTab, ctx: ToolDispatchContext | undefined, action: string, expiresAt: number, keyRelease = false) {
  assertCanPrompt(tab.session, keyRelease)
  const id = randomUUID()
  const source = ctx?.shortcutRun ? 'flow' : ctx?.shortcutCapture ? 'chat' : ctx?.call?.source ?? 'mcp'
  const bridge = tab.session.transport as { rpc?: (method: string, params: Record<string, unknown>) => Promise<unknown> }
  const notify = (closed: boolean) => {
    void bridge.rpc?.('extension.pageApproval', {
      id, runId: ctx?.call?.taskId, source, action, tabId: tab.tabId, expiresAt, closed,
    }).catch(() => {})
  }
  ctx?.call?.onApproval?.({
    status: isHandoff(action) ? 'waiting_for_user' : 'waiting_for_approval', action, tabId: tab.tabId, expiresAt,
  })
  notify(false)
  return () => notify(true)
}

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
  const action = name === 'browser_wait' ? waitAssertion(args) ?? 'wait'
    : name === 'browser_handoff' && args.choices !== undefined ? 'handoff_choice'
    : name.replace(/^browser_/, '')
  const report = (status: TaskSummary['status'], result?: ToolExecutionResult) => {
    const receipt = result?.structuredContent
    const reason = receipt?.reason
    const tabId = currentTab() ?? (typeof result?.meta?.tabId === 'number' ? result.meta.tabId : undefined)
    const summary: TaskSummary = {
      runId, source, action, status, startedAt, tabId,
      outcome: receipt?.status === 'verified' ? 'verified' : isTaskOutcome(reason) ? reason : undefined,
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
