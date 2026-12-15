import type { BrowserPilotTab } from '@browserpilot/core'
import { wrapUntrustedPageContent, type SnapshotOptions } from '@browserpilot/protocol'
import { textResult, type AgentReceipt, type ToolExecutionResult } from './types.js'

export async function observePage(tab: BrowserPilotTab, options: SnapshotOptions, wrapUntrusted = false) {
  const snap = await tab.snapshots.capture(tab.session, options)
  const wrap = wrapUntrusted || process.env.BROWSERPILOT_UNTRUSTED_BOUNDARY === '1'
  const text = wrap ? wrapUntrustedPageContent(snap.text, { url: snap.url, kind: 'snapshot' }) : snap.text
  const { totalRefs, isDiff, truncated, omittedLines } = snap
  return { text, scope: { tabId: tab.tabId, totalRefs, isDiff, truncated, omittedLines } }
}

/** An observation failure after a completed action must not tell the agent to repeat the action. */
export async function actionResult(
  tab: BrowserPilotTab,
  message: string,
  returnSnapshot: boolean,
  receipt: AgentReceipt = { status: 'completed', next: 'observe' },
  meta?: Record<string, unknown>,
): Promise<ToolExecutionResult> {
  const result = (body: string, fields: AgentReceipt): ToolExecutionResult => ({
    ...textResult(body, meta), structuredContent: { tabId: tab.tabId, ...fields },
  })
  if (!returnSnapshot) return result(message, receipt)
  try {
    const { text, scope } = await observePage(tab, {
      showDiffSinceLastCall: false, maxChars: receipt.total === undefined ? 8_000 : 32_000,
    })
    const fields = { ...receipt, ...scope }
    if (fields.next === 'observe') delete fields.next
    return result(`${message}\n\n${text}`, fields)
  } catch {
    return result(`${message}\nSnapshot unavailable. Request a fresh snapshot without repeating the action.`,
      { ...receipt, snapshotUnavailable: true, next: 'observe' })
  }
}
