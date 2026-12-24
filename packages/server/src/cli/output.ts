import { shortcutPreview, type ShortcutListEntry } from '@browserpilot/protocol'
import type { AgentReceipt, ToolExecutionResult } from '../tools/types.js'
import { printToolOutput, type CliFlags } from './args.js'

/** Opt-in shell output. Private metadata can contain scripts, input values and network bodies. */
export function printDirectResult(cmd: string, operand: string | undefined, flags: CliFlags, result: ToolExecutionResult) {
  const { structuredContent: receipt, meta, isError } = result
  const output = result.content.map(part => part.text).filter(Boolean).join('\n')
  const emit = (value: unknown) => console.log(JSON.stringify(value))
  if (isError || receipt?.status === 'unknown') {
    process.exitCode = 1
    return emit({ status: 'failed', ...receipt, error: output })
  }
  if (cmd === 'status') return emit(JSON.parse(output))
  if (cmd === 'tabs' && Array.isArray(meta?.tabs)) return emit({ status: 'observed', tabs: meta.tabs })
  if (cmd === 'frames' && Array.isArray(meta?.frames)) return emit({ status: 'observed', frames: meta.frames })
  if (cmd === 'shortcut' || cmd === 'shortcuts') {
    if (Array.isArray(meta?.shortcuts)) {
      return emit({ status: 'observed', shortcuts: (meta.shortcuts as ShortcutListEntry[]).map(shortcutPreview) })
    }
    if (operand === 'get' && meta?.shortcut) return emit({ status: 'observed', shortcut: meta.shortcut })
    if (meta?.shortcut) return emit({ status: 'completed', shortcut: shortcutPreview(meta.shortcut as ShortcutListEntry) })
    if (typeof meta?.deleted === 'boolean') return emit({ status: 'completed', deleted: meta.deleted })
  }
  if (receipt) return emit({ ...receipt, ...(flags.diff && { output }) })
  const path = typeof meta?.path === 'string' ? meta.path : undefined
  const tabId = cmd === 'close' ? Number(operand ?? flags.tab) : meta?.tabId
  emit({ status: 'completed', output, path, ...(typeof tabId === 'number' && { tabId }) })
}

export function printObservation(result: ToolExecutionResult, flags: CliFlags): void {
  if (!flags.json) return printToolOutput(result)
  const output = result.content.map((part) => part.text).join('\n')
  console.log(JSON.stringify({
    status: result.isError ? 'failed' : 'observed',
    ...result.structuredContent, ...(result.isError ? { error: output } : { output }),
  }))
  if (result.isError) process.exitCode = 1
}

/** A shell agent can read stdout even on a nonzero exit. Never serialize arbitrary tool metadata. */
export function printControl(result: ToolExecutionResult, flags: CliFlags): void {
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
