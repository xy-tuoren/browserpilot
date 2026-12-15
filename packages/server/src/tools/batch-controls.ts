import { textResult, type ToolExecutionResult } from './types.js'

const toolFields = new Set(['operationId', 'resumeFrom', 'recoverFields', 'cancel'])
const cliFlags = new Set(['operation-id', 'resume-from', 'recover-fields', 'cancel', 'status'])

function misplaced(input: object, allowed?: ReadonlySet<string>): boolean {
  return Object.keys(input).some(key => !allowed?.has(key) &&
    /^(operationid|resumefrom|recoverfields|cancel|status|idempotencykey)$/i.test(key.replace(/[-_]/g, '')))
}

/** Workflow files and individual steps are reusable. Operation controls belong to one invocation.
 * Reject misplaced controls before a permissive parser or an older daemon can discard them. */
export function invalidBatchControls(
  input: object, source: 'tool' | 'flags' | 'file' = 'tool',
): ToolExecutionResult | undefined {
  const allowed = source === 'tool' ? toolFields : source === 'flags' ? cliFlags : undefined
  const steps = 'steps' in input ? input.steps : undefined
  if (!misplaced(input, allowed) && !(Array.isArray(steps) && steps.some(step =>
    step && typeof step === 'object' && misplaced(step)))) return
  const hint = source === 'tool'
    ? 'Use operationId, resumeFrom, recoverFields or cancel at the top level of browser_batch.'
    : 'Pass batch controls as CLI flags. Use --operation-id, --resume-from, --recover-fields, --status or --cancel.'
  return {
    ...textResult(hint + ' No steps were sent.'), isError: true,
    structuredContent: { status: 'rejected', completed: 0, reason: 'batch_controls', next: 'fix_request' },
  }
}
