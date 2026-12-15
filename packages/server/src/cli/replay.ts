import fs from 'node:fs/promises'
import path from 'node:path'
import { DirectCDPTransport, SessionManager } from '@browserpilot/core'
import { parseWorkflowPayload, type BrowserTarget, type ReplayFlowFile } from '@browserpilot/protocol'
import { executeTool, type ToolRuntimeContext } from '../tools.js'
import { runWorkflowSteps, WorkflowStepError, type ReplayToolCaller } from '../workflow.js'
import type { CliFlags } from './args.js'
import { launchManagedBrowser, type LaunchedBrowserHandle } from './launch.js'

// Keep the existing SDK entry points while the runner is shared by all workflow consumers.
export { parseWorkflowPayload, type ReplayFlowFile, type ReplayFlowStep } from '@browserpilot/protocol'
export { runSingleReplayStep, type ReplayToolCaller } from '../workflow.js'

export async function runReplayCommand(
  client: ReplayToolCaller | null,
  fileArg: string | undefined,
  flags: CliFlags,
  opts: BrowserTarget,
): Promise<void> {
  if (!fileArg) {
    throw new Error('Usage: browserpilot run <flow.json> [--headless | --cdp <url> | --client <id> --tab <id>] [--trace [report.html]] [--open]')
  }
  const resolvedPath = path.resolve(fileArg)
  const flow = parseWorkflowPayload(await fs.readFile(resolvedPath, 'utf8'))
  const title = flow.title || flow.name || path.basename(resolvedPath)
  if (flags.cdp === undefined && !flags.headless) {
    if (!client) throw new Error('No browser client available. Connect extension, pass --headless, or pass --cdp <url>.')
    const target = client.resolveTarget ? await client.resolveTarget(opts) : opts
    return await replay(client, flow, title, flags, target)
  }
  if (flags.cdp !== undefined && (typeof flags.cdp !== 'string' || !flags.cdp.trim())) {
    throw new Error('Provide a Chrome endpoint with --cdp <url>.')
  }
  if (flags.cdp && flags.headless) throw new Error('Choose --headless or --cdp <url> for replay.')
  if (opts.clientId !== undefined || (flags.headless && opts.tabId !== undefined)) {
    throw new Error('A standalone replay cannot target an existing daemon browser. Use run <flow.json> --client <id> --tab <id>.')
  }

  // Direct CDP tab numbers are assigned per transport and may refer to a different
  // page after reconnecting. Keep numeric selection on the daemon connection.
  const selectTabHelp = 'Use browserpilot connect-cdp <url>, then tabs --client <id> and run <flow.json> --client <id> --tab <id>.'
  if (flags.cdp && opts.tabId !== undefined) {
    throw new Error(`Cannot confirm tab ${opts.tabId} across standalone CDP connections. ${selectTabHelp}`)
  }
  let launched: LaunchedBrowserHandle | undefined
  let transport: DirectCDPTransport | undefined
  let manager: SessionManager | undefined
  try {
    if (flags.headless) {
      launched = await launchManagedBrowser({
        headless: true, ephemeral: true,
        windowSize: typeof flags['window-size'] === 'string' ? flags['window-size'] : undefined,
      })
    }
    const endpoint = launched?.endpoint ?? String(flags.cdp)
    transport = await DirectCDPTransport.connect(endpoint)
    manager = new SessionManager(transport)
    const browser = manager
    const pages = await browser.listTabs()
    if (pages.length !== 1) {
      throw new Error(`Standalone replay requires one page, found ${pages.length}. ${selectTabHelp}`)
    }
    const tab = await browser.resolveActiveTab({ ...opts, tabId: pages[0].tabId })
    const runtime: ToolRuntimeContext = {
      getManager: () => browser,
      listClients: () => [],
    }
    const caller: ReplayToolCaller = { callTool: (name, args) => executeTool(runtime, name, args) }
    await replay(caller, flow, title, flags, { ...opts, tabId: tab.tabId })
  } finally {
    manager?.dispose()
    await transport?.close().catch(() => {})
    await launched?.close().catch(() => {})
  }
}

async function replay(
  caller: ReplayToolCaller,
  flow: ReplayFlowFile,
  title: string,
  flags: CliFlags,
  target: BrowserTarget,
): Promise<void> {
  const tracePath = typeof flags.trace === 'string' ? flags.trace :
    flags.trace === true ? `./browserpilot-replay-${Date.now()}.html` : undefined
  if (tracePath) {
    const start = await caller.callTool('browser_trace', { action: 'start', title, ...target })
    if (start.isError) throw new Error(start.content[0]?.text || 'Could not start the requested trace.')
  }

  const startedAt = Date.now()
  let passed = 0
  let traceFailed = false
  let outcomeUnknown = false
  const total = flow.steps.length
  const browser = target.clientId ?? (flags.headless ? 'headless Chrome' : flags.cdp ? 'direct CDP' : 'connected browser')
  console.log(`Running workflow "${title}" (${total} step(s), ${browser}, tab ${target.tabId ?? 'current'})…`)
  try {
    await runWorkflowSteps(caller, flow.steps, target, {
      step(completed, step, durationMs) {
        passed = completed
        const label = step.target || step.selector || step.key
        console.log(`  ✓ [${completed}/${total}] ${step.action}${label ? ` ${label}` : ''} (${durationMs}ms)`)
      },
    })
  } catch (err) {
    outcomeUnknown = err instanceof WorkflowStepError && err.outcome === 'unknown'
    console.error(`  ✗ ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  } finally {
    if (tracePath) {
      try {
        const stop = await caller.callTool('browser_trace', {
          action: 'stop', path: tracePath, openViewer: Boolean(flags.open) && !flags.headless, ...target,
        })
        if (stop.isError) throw new Error(stop.content[0]?.text || 'No trace was saved.')
        for (const item of stop.content) if (item.text) console.log(item.text)
      } catch (err) {
        traceFailed = true
        console.error(`Could not save the requested trace: ${err instanceof Error ? err.message : String(err)}`)
        process.exitCode = 1
      }
    }
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2)
  if (outcomeUnknown) {
    console.error(`Workflow stopped with ${passed}/${total} confirmed step(s) in ${elapsed}s.`)
  } else if (passed !== total) {
    console.error(`Workflow failed after ${passed}/${total} step(s) in ${elapsed}s.`)
  } else if (traceFailed) {
    console.error(`Completed ${passed}/${total} steps in ${elapsed}s. Trace export failed.`)
  } else {
    console.log(`Workflow passed: ${passed}/${total} step(s) in ${elapsed}s.`)
  }
}
