import type { BrowserPilotTab, FieldRecovery } from '@browserpilot/core'
import {
  validateWorkflowSteps,
  type BrowserTarget,
  type ReplayFlowStep,
  type ResolvedBrowserTarget,
  type WorkflowAction,
} from '@browserpilot/protocol'
import { DaemonRequestError } from './client.js'
import type { AgentReceipt, ToolDispatchContext, ToolExecutionResult } from './tools/types.js'

export { parseWorkflowPayload, type ReplayFlowStep, type ReplayFlowFile } from '@browserpilot/protocol'

export interface ReplayToolCaller {
  checkOrigin?: (expected: string) => Promise<void>
  callTool: (name: string, args: Record<string, unknown>) => Promise<ToolExecutionResult>
  resolveTarget?: (target: BrowserTarget) => Promise<ResolvedBrowserTarget>
}

export async function runSingleReplayStep(
  client: ReplayToolCaller,
  step: ReplayFlowStep,
  base: BrowserTarget,
): Promise<void> {
  const [validated] = validateWorkflowSteps([step])
  return executeStep(client, validated, base)
}

class StepToolError extends Error {
  constructor(message: string, readonly receipt?: AgentReceipt) {
    super(message)
  }
}

async function executeStep(client: ReplayToolCaller, step: ReplayFlowStep, base: BrowserTarget): Promise<void> {
  if (step.expectedOrigin) {
    if (!client.checkOrigin) throw new Error('Use the shortcut runner to check the original site before this action.')
    await client.checkOrigin(step.expectedOrigin)
  }
  const act = step.action
  const call = async (tool: string, args: Record<string, unknown>) => {
    const res = await client.callTool(tool, { ...base, ...args })
    if (res.isError) {
      const errMsg = res.content.map((c) => c.text).filter(Boolean).join('\n') || `${tool} failed`
      throw new StepToolError(errMsg, res.structuredContent)
    }
    return res
  }

  switch (act) {
    case 'navigate':
    case 'goto':
      await call('browser_navigate', { url: String(step.url ?? '') })
      return
    case 'click':
      await call('browser_click', { target: step.target, timeoutMs: step.timeoutMs, strict: step.strict })
      return
    case 'dblclick':
      await call('browser_click', { target: step.target, clickCount: 2, timeoutMs: step.timeoutMs, strict: step.strict })
      return
    case 'check':
      await call('browser_check', { target: step.target, checked: true, strict: step.strict, timeoutMs: step.timeoutMs })
      return
    case 'uncheck':
      await call('browser_check', { target: step.target, checked: false, strict: step.strict, timeoutMs: step.timeoutMs })
      return
    case 'fill':
      await call('browser_fill', { target: step.target, value: String(step.value ?? ''), timeoutMs: step.timeoutMs, strict: step.strict })
      return
    case 'type':
      await call('browser_type', { target: step.target, text: String(step.text ?? step.value ?? '') })
      return
    case 'select_option':
      await call('browser_select_option', {
        target: step.target, strict: step.strict, timeoutMs: step.timeoutMs,
        ...(Array.isArray(step.value) ? { values: step.value.map(String) } : { value: String(step.value ?? '') }),
      })
      return
    case 'press_key':
      await call('browser_press_key', { key: String(step.key ?? '') })
      return
    case 'hover':
      await call('browser_hover', { target: step.target })
      return
    case 'scroll':
      await call('browser_scroll', {
        target: step.target,
        untilTarget: step.untilTarget,
        maxScrolls: step.maxScrolls,
        direction: step.direction,
        amount: step.amount,
      })
      return
    case 'drag':
      await call('browser_drag', {
        fromTarget: step.fromTarget ?? step.target,
        toTarget: step.toTarget,
        mode: step.mode,
      })
      return
    case 'tap':
      await call('browser_touch', { action: 'tap', target: step.target })
      return
    case 'swipe':
      await call('browser_touch', {
        action: 'swipe',
        fromTarget: step.fromTarget ?? step.target,
        toTarget: step.toTarget,
      })
      return
    case 'wait':
      await call('browser_wait', {
        ms: step.ms,
        selector: step.selector ?? step.target,
        text: step.text,
        url: step.url,
        fn: step.fn,
        state: step.state,
        gone: step.gone,
        frame: step.frame,
        timeoutMs: step.timeoutMs,
      })
      return
    case 'assert_visible':
      await call('browser_wait', {
        selector: String(step.target ?? step.selector ?? ''),
        state: 'visible',
        timeoutMs: step.timeoutMs ?? 5_000,
      })
      return
    case 'assert_text':
    case 'assert_text_exact':
    case 'assert_value': {
      const kind = act === 'assert_text_exact' ? 'text_exact' : act === 'assert_text' ? 'text' : 'value'
      const field = kind === 'text_exact' ? 'expectedExactText' : kind === 'text' ? 'expectedText' : 'expectedValue'
      const result = await call('browser_wait', {
        selector: step.target ?? step.selector,
        [field]: String(step.value ?? step.text),
        timeoutMs: step.timeoutMs ?? 5_000,
      })
      // Old daemons only waited for visibility. Never report those as passing assertions.
      if (result.meta?.assertion !== kind) {
        throw new Error('The browser did not verify this assertion. Update the daemon and try again.')
      }
      return
    }
    default:
      throw new Error(`Unsupported workflow step action: "${step.action}"`)
  }
}

export class WorkflowStepError extends Error {
  readonly outcome: 'unknown' | 'failed'
  readonly receipt?: AgentReceipt

  constructor(step: ReplayFlowStep, readonly position: number, count: number, cause: unknown) {
    const receipt = cause instanceof StepToolError ? cause.receipt : undefined
    const unknown = (cause instanceof DaemonRequestError && cause.delivery === 'unknown') || receipt?.status === 'unknown'
    const reason = cause instanceof Error ? cause.message : String(cause)
    const detail = unknown
      ? 'outcome unknown. Check the page before retrying. BrowserPilot did not repeat the action.'
      : 'failed'
    super(`Step ${position}/${count} (${step.action}) ${detail} · ${reason}`, { cause })
    this.outcome = unknown ? 'unknown' : 'failed'
    this.receipt = receipt
  }
}

/** Called only after full validation. Async observers can hold the next step for human review. */
interface WorkflowObserver {
  /** Supplied by a claimed operation after verifying the exact plan and its confirmed prefix. */
  readonly offset?: number
  beforeStep?(): void
  start?(actions: WorkflowAction[]): void
  step(completed: number, step: ReplayFlowStep, durationMs: number): void | Promise<void>
}

function fieldTarget(step: ReplayFlowStep): string | undefined {
  if (step.action === 'fill' || step.action === 'select_option') return step.target
  if (step.action === 'assert_value') return step.target ?? step.selector
}

export async function runWorkflowSteps(
  caller: ReplayToolCaller,
  steps: ReplayFlowStep[],
  target: BrowserTarget,
  observer?: WorkflowObserver,
  fields?: FieldRecovery,
): Promise<void> {
  const validated = validateWorkflowSteps(steps)
  const offset = observer?.offset ?? 0
  if (fields) {
    const targets = validated.map(fieldTarget).filter((t): t is string => t !== undefined)
    await fields.capture(targets)
  }
  observer?.start?.(validated.map((step) => step.action))
  for (let index = 0; index < validated.length; index++) {
    observer?.beforeStep?.()
    const step = validated[index]
    const start = Date.now()
    try {
      // Resolve before dispatch. Never catch a failed write and try it a second time.
      const field = fields && fieldTarget(step)
      const ref = field ? await fields?.resolve(field) : undefined
      if (field && !ref) throw new StepToolError('Field identity changed. Take a fresh snapshot before continuing.', {
        status: 'failed', reason: 'stale_ref', next: 'observe',
      })
      await executeStep(caller, ref ? { ...step, target: ref } : step, target)
    } catch (error) {
      throw new WorkflowStepError(step, offset + index + 1, offset + steps.length, error)
    }
    if (observer) await observer.step(offset + index + 1, step, Date.now() - start)
  }
}

/** Keep every nested operation on the original browser and tab, under the caller's policy. */
export async function runWorkflowOnTab(
  ctx: ToolDispatchContext, tab: BrowserPilotTab, steps: ReplayFlowStep[], fields?: FieldRecovery,
) {
  const { executeTool } = await import('./tools.js')
  const runtime = {
    call: ctx.call,
    parentBatch: ctx.batchRun,
    shortcutCapture: ctx.shortcutCapture,
    defaultClientId: ctx.clientId,
    shortcutRun: ctx.shortcutRun,
    accessPolicy: ctx.accessPolicy,
    getManager: () => ctx.manager,
    listClients: () => [],
    registerTraceHtml: ctx.registerTraceHtml,
  }
  await runWorkflowSteps(
    { checkOrigin: async expected => {
      const { url } = await tab.page.getUrlAndTitle()
      if (new URL(url).origin !== expected) throw new Error('The current site does not match the site recorded for this action.')
    }, callTool: (name, args) => {
      // A nested tool resolves its tab afresh. Check the original handle first.
      tab.session.takeoverSignal.throwIfAborted()
      return executeTool(runtime, name, args)
    } },
    steps,
    { tabId: tab.tabId, sessionId: ctx.sessionId },
    ctx.batchRun ?? ctx.shortcutRun,
    fields,
  )
}
