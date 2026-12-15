import { DaemonRequestError } from '../client.js'
import { invalidBatchControls } from '../tools/batch-controls.js'
import type { AgentReceipt, ToolExecutionResult } from '../tools/types.js'
import { parseWorkflowPayload } from '../workflow.js'
import { printToolOutput, type CliFlags } from './args.js'
import { readStdinText } from './daemon-browser.js'

type CallTool = (name: string, args: Record<string, unknown>) => Promise<ToolExecutionResult>

export function printObservation(result: ToolExecutionResult, flags: CliFlags): void {
  if (!flags.json) return printToolOutput(result)
  const output = result.content.map((part) => part.text).join('\n')
  console.log(JSON.stringify({
    ...result.structuredContent, ...(result.isError ? { error: output } : { output }),
  }))
  if (result.isError) process.exitCode = 1
}

/** A shell agent can read stdout even on a nonzero exit. Never serialize arbitrary tool metadata. */
function printControl(result: ToolExecutionResult, flags: CliFlags): void {
  if (!flags.json) return printToolOutput(result)
  const receipt: AgentReceipt = result.structuredContent ?? {
    status: 'unknown', reason: 'missing_receipt', next: 'inspect',
  }
  console.log(JSON.stringify({
    ...receipt,
    ...((flags.snapshot === true || flags.snapshot === 'true') && { output: result.content.map((part) => part.text).join('\n') }),
  }))
  if (result.isError || receipt.status === 'unknown') process.exitCode = 1
}

export async function runBatchCommand(call: CallTool, raw: string | undefined, flags: CliFlags): Promise<void> {
  const invalidFlags = invalidBatchControls(flags, 'flags')
  if (invalidFlags) return printControl(invalidFlags, flags)
  let sent = false
  const cancel = flags.cancel !== undefined
  const lookup = flags.status !== undefined || cancel
  const operationId = cancel ? flags.cancel : flags.status ?? flags['operation-id']
  const resume = flags['resume-from']
  try {
    if (operationId !== undefined && (typeof operationId !== 'string' || !operationId.trim())) {
      throw new Error('Use the operationId from snapshot --json.')
    }
    let request: Record<string, unknown>
    if (lookup) {
      if ((cancel && flags.status !== undefined) || raw !== undefined || resume !== undefined ||
          flags['operation-id'] !== undefined || flags['recover-fields'] !== undefined) {
        throw new Error('Choose either --status or --cancel. Omit steps and execution flags.')
      }
      request = { operationId, ...(cancel && { cancel: true }) }
    } else {
      if (!raw) throw new Error('Usage: browserpilot batch <json|-> [--operation-id <id>] [--resume-from <step>] [--json]')
      if (resume !== undefined && (!operationId || typeof resume !== 'string' ||
          !/^[1-9]\d*$/.test(resume) || !Number.isSafeInteger(Number(resume)))) {
        throw new Error('Use --operation-id with the --resume-from number returned by a failed batch.')
      }
      const flow = parseWorkflowPayload(raw === '-' ? await readStdinText() : raw)
      const invalid = invalidBatchControls(flow, 'file')
      if (invalid) return printControl(invalid, flags)
      request = {
        steps: flow.steps,
        returnSnapshot: flags.snapshot === true || flags.snapshot === 'true',
        ...(operationId !== undefined && { operationId }),
        ...(resume !== undefined && { resumeFrom: Number(resume) }),
        ...(flags['recover-fields'] !== undefined && { recoverFields: flags['recover-fields'] }),
      }
    }
    sent = true
    const result = await call('browser_batch', request)
    printControl(result, flags)
  } catch (error) {
    const unknown = sent && (lookup || resume !== undefined || !(error instanceof DaemonRequestError) || error.delivery === 'unknown')
    const receipt: AgentReceipt = unknown
      ? { status: 'unknown', reason: 'lost_response', next: operationId ? 'poll' : 'inspect',
          ...(typeof operationId === 'string' && { operationId }) }
      : { status: 'rejected', completed: 0, reason: 'request', next: 'fix_request' }
    const message = unknown ? (operationId ? 'Check batch --status with your operation ID before continuing.' : 'Batch outcome unknown. Inspect the page before retrying.')
      : error instanceof SyntaxError ? 'Invalid batch JSON.' : String(error)
    printControl({ isError: true, structuredContent: receipt, content: [{ type: 'text', text: message }] }, flags)
  }
}

export async function runWaitCommand(call: CallTool, flags: CliFlags): Promise<void> {
  for (const key of ['expected-text', 'expected-value']) {
    if (flags[key] !== undefined && typeof flags[key] !== 'string') throw new Error(`Missing value for --${key}`)
  }
  const result = await call('browser_wait', {
    selector: typeof flags.selector === 'string' ? flags.selector : undefined,
    state: typeof flags.state === 'string' ? flags.state : undefined,
    expectedText: flags['expected-text'],
    expectedValue: flags['expected-value'],
    text: typeof flags.text === 'string' ? flags.text : undefined,
    gone: flags.gone ? true : undefined,
    url: typeof flags.url === 'string' ? flags.url : undefined,
    responseUrl: typeof flags.response === 'string' ? flags.response : undefined,
    responseStatus: typeof flags.status === 'string' ? Number(flags.status) : undefined,
    responseMethod: typeof flags.method === 'string' ? flags.method : undefined,
    fn: typeof flags.fn === 'string' ? flags.fn : undefined,
    popup: flags.popup ? true : undefined,
    frame: typeof flags.frame === 'string' ? flags.frame : undefined,
    ms: typeof flags.ms === 'string' ? Number(flags.ms) : undefined,
    timeoutMs: typeof flags.timeout === 'string' ? Number(flags.timeout) : undefined,
  })
  const expected = flags['expected-value'] !== undefined ? 'value' : flags['expected-text'] !== undefined ? 'text' : undefined
  if (expected && !result.isError && result.meta?.assertion !== expected) {
    throw new Error('The browser did not verify this assertion. Update the daemon and try again.')
  }
  printControl(result, flags)
}
