import { ActionabilityError, SnapshotRefError, WaitTimeoutError } from '@browserpilot/core'
import { isWorkflowAssertion, type AssertionDiagnostic, type ReplayFlowStep } from '@browserpilot/protocol'
import { WorkflowStepError } from '../workflow.js'
import { ApprovalError } from './guardrails.js'
import type { AgentReceipt } from './types.js'

/** Project only fixed fields. A tool's raw metadata can contain form values, URLs or response bodies. */
export function failedControl(
  error: unknown,
  assertion?: AssertionDiagnostic['problem'],
  mayHaveActed = false,
): AgentReceipt {
  if (error instanceof ApprovalError) return { status: 'rejected', reason: error.reason, next: 'inspect' }
  if (error instanceof SnapshotRefError) return { status: 'failed', reason: 'stale_ref', next: 'observe' }
  if (error instanceof ActionabilityError) return { status: 'failed', reason: error.reason, next: 'observe' }
  if (assertion) return { status: 'failed', reason: assertion, next: 'recheck' }
  if (error instanceof WaitTimeoutError) return { status: 'failed', reason: 'timeout', next: 'observe' }
  if (mayHaveActed) return { status: 'unknown', reason: 'unconfirmed', next: 'inspect' }
  return { status: 'rejected', reason: 'request', next: 'fix_request' }
}

export function batchReceipt(steps: ReplayFlowStep[], failure?: WorkflowStepError, offset = 0): AgentReceipt {
  const completed = failure ? failure.position - 1 - offset : steps.length
  const checksPassed = steps.slice(0, completed).filter((step) => isWorkflowAssertion(step.action)).length
  const progress = { completed: offset + completed, total: offset + steps.length, checksPassed }
  if (failure) {
    const action = steps[completed].action
    return {
      ...progress, status: failure.outcome, failedStep: failure.position, failedAction: action,
      reason: failure.receipt?.reason ?? 'step',
      next: failure.outcome === 'unknown' ? 'inspect' : failure.receipt?.next ?? 'observe',
    }
  }
  return isWorkflowAssertion(steps.at(-1)?.action)
    ? { ...progress, status: 'verified' }
    : { ...progress, status: 'completed', next: 'verify' }
}
