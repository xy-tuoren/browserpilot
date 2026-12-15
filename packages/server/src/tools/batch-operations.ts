import { createHmac, randomBytes } from 'node:crypto'
import type { BrowserPilotTab, SessionManager } from '@browserpilot/core'
import { isWorkflowAssertion, validateWorkflowSteps, type ReplayFlowStep } from '@browserpilot/protocol'
import { textResult, type AgentReceipt, type ToolExecutionResult, type ToolRuntimeContext } from './types.js'

const MAX_ENTRIES = 512
const LIFETIME_MS = 30 * 60_000
const secret = randomBytes(32)
const digest = (value: string) => createHmac('sha256', secret).update(value).digest('hex')

interface Operation {
  scope: string
  tabId: number
  view: symbol
  session?: symbol
  updatedAt: number
  plan?: string
  remaining?: { from: number; digest: string }
  attempt?: string
  fieldRefs?: Map<string, string>
  controller?: AbortController
  receipt: AgentReceipt
}

// A disconnected manager cannot authorize an operation on a new connection with overlapping tab IDs.
// A paused plan may retain opaque ref pairs. Keep no page data, input values, CSS or replayable actions.
const histories = new WeakMap<SessionManager, Map<string, Operation>>()

function history(manager: SessionManager): Map<string, Operation> {
  let entries = histories.get(manager)
  if (!entries) {
    entries = new Map()
    histories.set(manager, entries)
  }
  const cutoff = Date.now() - LIFETIME_MS
  for (const [id, op] of entries) {
    if (op.receipt.status !== 'running' && op.updatedAt <= cutoff) entries.delete(id)
  }
  return entries
}

function scope(policy: ToolRuntimeContext['accessPolicy'], sessionId?: string): string {
  return digest(JSON.stringify([policy ?? 'full', sessionId ?? null]))
}

export function issueOperation(
  manager: SessionManager, tab: BrowserPilotTab, policy: ToolRuntimeContext['accessPolicy'], sessionId?: string,
): string | undefined {
  const entries = history(manager)
  if (entries.size >= MAX_ENTRIES) {
    // Drop unused observations before a completed receipt. Evicted IDs are never accepted as new work.
    const records = Array.from(entries.entries())
    const oldest = records.find(([, op]) => !op.plan) ?? records.find(([, op]) => op.receipt.status !== 'running')
    if (!oldest) return undefined
    entries.delete(oldest[0])
  }
  const operationId = 'op_' + randomBytes(18).toString('base64url')
  entries.set(operationId, {
    scope: scope(policy, sessionId), session: sessionId ? manager.sessionToken(sessionId) : undefined,
    tabId: tab.tabId, view: tab.page.navigationToken, updatedAt: Date.now(),
    receipt: { operationId, tabId: tab.tabId, status: 'ready', completed: 0 },
  })
  return operationId
}

function errorReceipt(reason: string, message: string, next: AgentReceipt['next'] = 'fix_request'): ToolExecutionResult {
  return {
    ...textResult(message), isError: true,
    structuredContent: { status: next === 'inspect' ? 'unknown' : 'rejected', reason, next },
  }
}

export function unavailableBatch(): ToolExecutionResult {
  return errorReceipt('operation_missing', 'Operation unavailable or expired. Inspect the page. Do not repeat a submission.', 'inspect')
}

function readReceipt(op: Operation, submitting = false): ToolExecutionResult {
  const receipt = { ...op.receipt, cached: true }
  const isError = ['failed', 'unknown', 'rejected'].includes(receipt.status) || (submitting && receipt.status === 'cancelled')
  const text = `Existing batch receipt. No action repeated. ${JSON.stringify(receipt)}`
  return { ...textResult(text, op.attempt ? { batchAttempt: op.attempt } : undefined), structuredContent: receipt, isError }
}

function cancelled(receipt: AgentReceipt): AgentReceipt {
  const { operationId, tabId, completed, checksPassed, total, recoveredFields } = receipt
  return { operationId, tabId, completed, checksPassed, total, recoveredFields, status: 'cancelled', next: 'inspect' }
}

function requestCancellation(op: Operation): ToolExecutionResult {
  if (op.controller) {
    // A dispatched write can still finish. Keep the tab claimed until its outcome is known.
    if (op.receipt.currentStep !== undefined) {
      op.receipt.cancelRequested = true
      op.controller.abort(new Error('Batch cancelled before the next step.'))
    }
  } else if (op.receipt.status === 'ready' || op.receipt.resumeFrom !== undefined) {
    // This also closes the race where a cancellation arrives ahead of the original request.
    op.receipt = cancelled(op.receipt)
    op.fieldRefs = undefined
    op.updatedAt = Date.now()
  }
  return readReceipt(op)
}

// Do not retain steps between calls. Ordering of object keys and assertion budgets may vary.
function planDigest(steps: ReplayFlowStep[], recoverFields: boolean): string {
  const canonical = steps.map((step) => Object.keys(step)
    .filter((key) => key !== 'timeoutMs' || !isWorkflowAssertion(step.action))
    .sort().map((key) => [key, step[key as keyof ReplayFlowStep]]))
  return digest(JSON.stringify([recoverFields, canonical]))
}

export class BatchPageChanged extends Error {}

export class BatchRun {
  // Live only for the duration of this call. A history entry never keeps an attached tab alive.
  private observedPage?: BrowserPilotTab
  constructor(
    private readonly op: Operation,
    readonly steps: ReplayFlowStep[],
    readonly offset: number,
    private readonly recoverFields: boolean,
    private readonly sessionValid: () => boolean,
  ) {
    op.controller = new AbortController()
  }

  get signal(): AbortSignal | undefined { return this.op.controller?.signal }

  get tabId() { return this.op.tabId }
  get fieldRefs(): Map<string, string> { return this.op.fieldRefs ??= new Map() }

  bind(tab: BrowserPilotTab): void {
    this.observedPage = tab
    this.beforeStep()
  }

  private pageChanged(): boolean {
    const tab = this.observedPage
    return !this.sessionValid() || (!!tab && (tab.tabId !== this.op.tabId || tab.page.navigationToken !== this.op.view))
  }

  beforeStep(resolved?: BrowserPilotTab): void {
    this.signal?.throwIfAborted()
    if ((resolved && resolved !== this.observedPage) || this.pageChanged()) {
      throw new BatchPageChanged('This operation belongs to a previous page or session. Inspect the current tab before continuing.')
    }
  }

  step(completed: number, step: ReplayFlowStep): void {
    // A completed action may navigate. Pin its destination before polling the next check.
    // An explicit URL wait can follow a redirect, but an assertion on a new page cannot
    // authorize subsequent writes merely because that page has similar text or controls.
    const followsRedirect = step.action === 'wait' && step.url && completed > this.offset + 1
    if (isWorkflowAssertion(step.action) || (step.action === 'wait' && !followsRedirect)) this.beforeStep()
    else if (this.observedPage) this.op.view = this.observedPage.page.navigationToken
    const receipt = this.op.receipt
    receipt.completed = completed
    if (this.op.fieldRefs?.size) receipt.recoveredFields = this.op.fieldRefs.size
    if (isWorkflowAssertion(step.action)) receipt.checksPassed = (receipt.checksPassed ?? 0) + 1
    receipt.currentStep = completed < receipt.total! ? completed + 1 : undefined
  }

  finish(receipt: AgentReceipt): AgentReceipt {
    const { operationId, completed, total, checksPassed, resumedFrom } = this.op.receipt
    if (this.signal?.aborted && receipt.status !== 'unknown' && completed !== total) {
      receipt = cancelled(this.op.receipt)
    }
    this.op.controller = undefined
    if (receipt.status === 'failed' && this.pageChanged()) {
      receipt = { ...receipt, reason: 'page_changed', next: 'observe' }
    }
    const canResume = receipt.status === 'failed' && isWorkflowAssertion(receipt.failedAction) &&
      receipt.next === 'recheck' && receipt.failedStep === this.op.receipt.currentStep
    this.op.receipt = {
      ...receipt, operationId, tabId: this.tabId, total, checksPassed, completed, resumedFrom,
      ...(canResume && { resumeFrom: receipt.failedStep }),
    }
    if (canResume && receipt.failedStep) {
      const from = receipt.failedStep
      this.op.remaining = { from, digest: planDigest(this.steps.slice(from - 1 - this.offset), this.recoverFields) }
    } else {
      this.op.fieldRefs = undefined
    }
    this.op.updatedAt = Date.now()
    return { ...this.op.receipt }
  }
}

/** Claim synchronously before resolving a tab or yielding to another request. */
export function prepareBatch(
  manager: SessionManager, policy: ToolRuntimeContext['accessPolicy'], args: Record<string, unknown>, attempt?: string,
): BatchRun | ToolExecutionResult {
  const entries = history(manager)
  const op = entries.get(args.operationId as string)
  const sessionId = args.sessionId as string | undefined
  const sessionValid = () => !sessionId || manager.sessionToken(sessionId) === op?.session
  if (!op || op.scope !== scope(policy, sessionId) || !sessionValid()) return unavailableBatch()
  if (args.tabId !== undefined && op.tabId !== args.tabId) {
    return errorReceipt('operation_target', 'Use the browser and tab that issued this operation ID.')
  }
  if (args.cancel === true) {
    if (args.steps !== undefined || args.resumeFrom !== undefined) {
      return errorReceipt('invalid_cancel', 'Cancel using the operationId alone. Omit steps and resumeFrom.')
    }
    return requestCancellation(op)
  }
  if (args.steps === undefined && args.resumeFrom === undefined) return readReceipt(op)
  if (op.receipt.status === 'cancelled') return readReceipt(op, true)
  if (args.resumeFrom !== undefined && (!Number.isSafeInteger(args.resumeFrom) || !args.steps)) {
    return errorReceipt('invalid_resume', 'Provide the remaining steps starting with the failed assertion and its one-based resumeFrom.')
  }
  const steps = validateWorkflowSteps(args.steps)
  const recoverFields = args.recoverFields === true
  const plan = planDigest(steps, recoverFields)
  const remainingOnly = op.remaining && args.resumeFrom === op.remaining.from && plan === op.remaining.digest
  if (op.plan && op.plan !== plan && !remainingOnly) {
    return errorReceipt('operation_conflict', 'The operation already has a different plan. Check its receipt before proceeding.')
  }
  if (op.plan && (args.resumeFrom === undefined || op.receipt.status === 'running' ||
      op.receipt.status === 'completed' || op.receipt.status === 'verified')) return readReceipt(op)
  if (args.resumeFrom !== undefined && (!op.receipt.resumeFrom || args.resumeFrom !== op.receipt.resumeFrom)) {
    return errorReceipt('invalid_resume', 'Only the failed assertion indicated by resumeFrom can be resumed. Inspect the page.')
  }
  // Check after receipt lookups so polling and joining an existing run always remain available.
  for (const active of entries.values()) {
    if (active.tabId === op.tabId && active.receipt.status === 'running') {
      return errorReceipt('tab_busy', 'Another tracked batch is running on this tab. Wait for it to finish and observe again.', 'observe')
    }
  }
  const offset = op.receipt.completed ?? 0
  const pending = remainingOnly ? steps : steps.slice(offset)
  op.plan ??= plan
  op.attempt = attempt
  op.receipt = {
    operationId: op.receipt.operationId, tabId: op.tabId, status: 'running', next: 'poll',
    completed: offset, checksPassed: op.receipt.checksPassed ?? 0, currentStep: offset + 1, total: offset + pending.length,
    ...(typeof args.resumeFrom === 'number' && { resumedFrom: args.resumeFrom }),
  }
  return new BatchRun(op, pending, offset, recoverFields, sessionValid)
}
