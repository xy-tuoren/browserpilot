import { randomUUID } from 'node:crypto'
import { ActionabilityError, assertNoPendingUserInput, InputInProgressError, PendingUserInputError, validHandoffChoices } from '@browserpilot/core'
import { BatchPageChanged, BatchRun, issueOperation, prepareBatch, unavailableBatch } from './tools/batch-operations.js'
import { activitySummary, isTaskLabel, waitAssertion, type AssertionDiagnostic, type TabGroupColor } from '@browserpilot/protocol'
import { failedControl } from './tools/receipts.js'
import { startExternalTask } from './tools/task-events.js'
import { invalidBatchControls } from './tools/batch-controls.js'
import { CONTEXT_TOOL_DEFINITIONS, executeContextTool } from './tools/context.js'
import { DEVTOOLS_TOOL_DEFINITIONS, executeDevToolsTool } from './tools/devtools.js'
import { executeInteractionTool, INTERACTION_TOOL_DEFINITIONS } from './tools/interaction.js'
import { executeNavigationTool, NAVIGATION_TOOL_DEFINITIONS } from './tools/navigation.js'
import {
  normalizeNavigationUrl,
  textResult,
  type ToolDefinition,
  type AgentReceipt,
  type ToolDispatchContext,
  type ToolExecutionResult,
  type ToolResultContent,
  type ToolRuntimeContext,
} from './tools/types.js'
import { validateAndNormalizeToolArgs } from './tools/validate.js'
import { BrowserOnlyTabGuard, enforceToolAccessPolicy } from './tools/access-policy.js'

export {
  normalizeNavigationUrl,
  validateAndNormalizeToolArgs,
  type AgentReceipt,
  type ToolDefinition,
  type ToolExecutionResult,
  type ToolResultContent,
  type ToolRuntimeContext,
}

const STATUS_TOOL_DEFINITION: ToolDefinition = {
  name: 'browser_status',
  description: 'Check connected Chrome extensions/browsers, active transports, and stateful sessions.',
  inputSchema: { type: 'object', properties: {} },
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  STATUS_TOOL_DEFINITION,
  ...NAVIGATION_TOOL_DEFINITIONS,
  ...INTERACTION_TOOL_DEFINITIONS,
  ...DEVTOOLS_TOOL_DEFINITIONS,
  ...CONTEXT_TOOL_DEFINITIONS,
]

const TOOL_DEFINITION_MAP = new Map<string, ToolDefinition>(TOOL_DEFINITIONS.map((t) => [t.name, t]))

const CONTROL_ACTIONS = new Set([
  'browser_click', 'browser_fill', 'browser_check', 'browser_type', 'browser_select_option',
  'browser_press_key', 'browser_hover', 'browser_drag', 'browser_scroll', 'browser_touch',
  'browser_navigate', 'browser_fill_form',
])

function reportToolActivity(
  manager: ReturnType<ToolRuntimeContext['getManager']>,
  name: string,
  args: Record<string, unknown>,
  ok: boolean,
  durationMs: number,
  explicitTabId?: number,
  ctx?: ToolRuntimeContext,
): void {
  if (name === 'browser_tabs' || name === 'browser_status' || name === 'browser_frames') return
  const run = ctx?.shortcutRun
  if (name === 'browser_shortcuts' && run?.action && run.action !== 'script') return
  const transport = manager.getTransport() as { rpc?: (method: string, params?: Record<string, unknown>) => Promise<unknown> }
  if (typeof transport.rpc !== 'function') return
  // Workflow capture has its own lifecycle. Activity is never a replay buffer.
  const action = run?.action ?? (
    name === 'browser_wait' ? waitAssertion(args) ?? 'wait'
    : name === 'browser_check' && args.checked === false ? 'uncheck'
    : name === 'browser_click' && args.clickCount === 2 ? 'dblclick'
    : name.replace(/^browser_/, ''))
  const runId = run?.runId ?? ctx?.shortcutCapture?.runId ?? ctx?.call?.taskId
  void transport
    .rpc('extension.logActivity', {
      action,
      status: ok ? 'ok' : 'error',
      tabId: explicitTabId,
      durationMs,
      ...(runId && { runId }),
      ...activitySummary(action, run ? undefined : args),
    })
    .catch(() => {})
}

export async function executeTool(
  ctx: ToolRuntimeContext,
  name: string,
  rawArgs: Record<string, unknown> = {},
): Promise<ToolExecutionResult> {
  const startedAt = Date.now()
  let resolvedManager: ReturnType<ToolRuntimeContext['getManager']> | null = null
  let resolvedArgs: Record<string, unknown> = rawArgs
  let resolvedTabId: number | undefined
  let batchRun: BatchRun | undefined
  let resolvedClientId: string | undefined
  let assertionProblem: AssertionDiagnostic['problem'] | undefined
  let mayHaveActed = false
  let inputSensitive = true
  let tabGuard: BrowserOnlyTabGuard | undefined
  let waitHint: ReturnType<typeof setTimeout> | undefined
  let finishWait: (() => void) | undefined
  const capture = ctx.shortcutCapture?.begin(name, rawArgs)
  let completed: ToolExecutionResult | undefined
  let external: ReturnType<typeof startExternalTask>
  let failure: ToolExecutionResult | undefined
  try {
    const def = TOOL_DEFINITION_MAP.get(name)
    if (!def) {
      return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
    }

    if (name === 'browser_handoff' && rawArgs?.choices !== undefined &&
        (!validHandoffChoices(rawArgs.choices) || typeof rawArgs.message !== 'string' || !rawArgs.message.trim())) {
      return {
        ...textResult('Provide a question and 2 to 6 distinct, single-line choices (1–80 characters each).'),
        isError: true,
        structuredContent: { status: 'rejected', reason: 'invalid_choices', next: 'fix_request' },
      }
    }
    const args = validateAndNormalizeToolArgs(def, rawArgs)
    enforceToolAccessPolicy(ctx.accessPolicy, name, args)
    resolvedArgs = args
    if (name === 'browser_batch') {
      const invalid = invalidBatchControls(args)
      if (invalid) return invalid
    }

    if (name === 'browser_status') {
      const clients = ctx.listClients()
      const clientId = (args.clientId as string | undefined) ?? ctx.defaultClientId
      const sessions = clients.length === 1 || clientId ? ctx.getManager(clientId).listSessions() : []
      return textResult(JSON.stringify({ clients, sessions }, null, 2))
    }

    // Pure-local store tools (shortcuts/schedules/memory metadata ops) can run even before a browser attaches
    const isBrowserlessLocalOp =
      (name === 'browser_shortcuts' && args.action !== 'run') ||
      (name === 'browser_schedule' && (args.action !== 'run_now' || args.headless !== false)) ||
      (name === 'browser_memory' && (args.action === 'list' || args.action === 'clear' || typeof args.domain === 'string'))

    const selector = args.clientId as string | undefined
    let clientId = selector
    let manager: ReturnType<ToolRuntimeContext['getManager']> | null = null
    try {
      if (selector !== undefined && !isBrowserlessLocalOp) clientId = ctx.resolveClientId?.(selector) ?? selector
      manager = ctx.getManager(clientId)
    } catch (error) {
      // A missing browser says nothing about how far a previous request got.
      if (name === 'browser_batch' && args.operationId !== undefined) return unavailableBatch()
      if (!isBrowserlessLocalOp) {
        const offline = ctx.listClients().length === 0
        return {
          isError: true,
          content: [{ type: 'text', text: `Error executing ${name}: ${error instanceof Error ? error.message : String(error)}` }],
          structuredContent: { status: 'rejected', reason: offline ? 'browser_not_connected' : 'browser_selection',
            next: offline ? 'connect_browser' : 'select_browser' },
        }
      }
    }
    resolvedManager = manager
    resolvedClientId = clientId ?? ctx.defaultClientId
    if (name === 'browser_batch' && args.cancel === true && args.operationId === undefined) {
      throw new Error('cancel requires the original operationId without steps.')
    }
    if (name === 'browser_batch' && args.operationId === undefined && args.resumeFrom !== undefined) {
      throw new Error('resumeFrom requires the original operationId and steps.')
    }
    if (name === 'browser_batch' && manager && args.operationId !== undefined) {
      const prepared = prepareBatch(manager, ctx.accessPolicy, args, ctx.batchAttempt)
      if (!(prepared instanceof BatchRun)) {
        if (prepared.structuredContent) prepared.structuredContent.clientId = resolvedClientId
        return prepared
      }
      batchRun = prepared
    }
    if (ctx.accessPolicy === 'browser-only' && manager) tabGuard = new BrowserOnlyTabGuard(manager.getTransport())
    const sessionId = args.sessionId as string | undefined
    const groupTask = ctx.shortcutCapture?.conversationId ?? (sessionId ? undefined : ctx.call?.groupTask)
    const groupTaskLabel = ctx.shortcutCapture?.conversationId && isTaskLabel(ctx.shortcutCapture.groupTaskLabel)
      ? ctx.shortcutCapture.groupTaskLabel : undefined
    const explicitTabId = batchRun?.tabId ?? (typeof args.tabId === 'number' ? args.tabId : undefined)
    const noGroup = Boolean(args.noGroup)
    const explicitTabGroup =
      !noGroup && name !== 'browser_tabs_context' && typeof args.tabGroup === 'string' && args.tabGroup.trim()
        ? args.tabGroup.trim()
        : undefined
    const effectiveTabGroup = noGroup ? undefined : (explicitTabGroup ?? (ctx.defaultTabGroup?.trim() || undefined))
    const effectiveTabGroupColor =
      !noGroup && typeof args.tabGroupColor === 'string' ? (args.tabGroupColor as TabGroupColor) : undefined
    resolvedTabId = explicitTabId
    if (manager) {
      external = startExternalTask(manager, ctx, name, args, startedAt, () => resolvedTabId)
      if (external) ctx = { ...ctx, call: { ...ctx.call, taskId: external.runId } }
    }

    const dispatchCtx: ToolDispatchContext = {
      call: ctx.call,
      clientId: resolvedClientId,
      shortcutCapture: ctx.shortcutCapture,
      batchRun,
      batchSignal: ctx.parentBatch?.signal,
      shortcutRun: ctx.shortcutRun,
      accessPolicy: ctx.accessPolicy,
      validateTab: async (tab, temporary) => {
        assertNoPendingUserInput(tab.session.transport, tab.tabId)
        await tabGuard?.check(tab, !temporary)
      },
      manager: manager as ReturnType<ToolRuntimeContext['getManager']>,
      sessionId,
      groupTask,
      groupTaskLabel,
      explicitTabId,
      tabGroup: effectiveTabGroup,
      tabGroupColor: effectiveTabGroupColor,
      resolveTab: async () => {
        const m = manager ?? ctx.getManager(clientId)
        const tab = await m.resolveActiveTab({
          requireUnambiguous: name === 'browser_batch' || name === 'browser_shortcuts' || name === 'browser_action_recorder',
          tabId: explicitTabId,
          sessionId,
          groupTask,
          groupTaskLabel,
          tabGroup: effectiveTabGroup,
          tabGroupColor: effectiveTabGroupColor,
          ...(noGroup ? { noGroup: true } : {}),
        })
        resolvedTabId = tab.tabId
        assertNoPendingUserInput(tab.session.transport, tab.tabId)
        await tabGuard?.check(tab)
        ctx.parentBatch?.beforeStep(tab)
        batchRun?.bind(tab)
        if (capture) await capture.before(tab, args)
        if (name === 'browser_snapshot' || name === 'browser_find') tab.session.showActivity('read')
        if (name === 'browser_wait') {
          // Fast assertions should not flash over the pointer's last action.
          const action = waitAssertion(args) ? 'verify' : 'wait'
          waitHint = setTimeout(() => {
            const waitId = randomUUID()
            tab.session.showActivity(action, { waitId })
            finishWait = () => tab.session.showActivity(action, { waitId, finished: true })
          }, 350)
        }
        ctx.shortcutCapture?.noteTab(tab.tabId)
        mayHaveActed = CONTROL_ACTIONS.has(name)
        return tab
      },
      registerTraceHtml: ctx.registerTraceHtml,
      onInputSensitivity: (sensitive) => { inputSensitive = sensitive },
      noteAssertion: (diagnostic) => {
        assertionProblem = diagnostic.problem
        if (diagnostic.kind !== 'visible' || ctx.shortcutRun?.action === 'assert_visible') {
          ctx.shortcutRun?.noteAssertion(diagnostic)
        }
      },
    }

    const result =
      (await executeNavigationTool(dispatchCtx, name, args)) ??
      (await executeInteractionTool(dispatchCtx, name, args)) ??
      (await executeDevToolsTool(dispatchCtx, name, args)) ??
      (await executeContextTool(dispatchCtx, name, args))

    if (result) {
      if (typeof result.meta?.tabId === 'number') ctx.shortcutCapture?.noteTab(result.meta.tabId)
      if (name === 'browser_batch') mayHaveActed = true
      await tabGuard?.verify()
      completed = result
      if (CONTROL_ACTIONS.has(name) && !result.isError) result.structuredContent ??= { status: 'completed', next: 'verify' }
      if (name === 'browser_wait' && !result.isError) {
        result.structuredContent ??= { status: 'completed' }
        if (typeof result.meta?.tabId === 'number') result.structuredContent.tabId = result.meta.tabId
      }
      if (result.structuredContent) {
        if (batchRun) {
          result.structuredContent = batchRun.finish(result.structuredContent)
          if (result.structuredContent.status === 'cancelled') {
            result.isError = true
            result.content = textResult('Batch cancelled. Earlier actions may still be in effect. Inspect the page.').content
          }
        }
        if (manager && dispatchCtx.observation && !result.isError && !result.structuredContent.snapshotUnavailable) {
          const { tab, view, session } = dispatchCtx.observation
          if (tab.page.navigationToken === view && (!sessionId || session === manager.sessionToken(sessionId))) {
            result.structuredContent.operationId = issueOperation(manager, tab, ctx.accessPolicy, sessionId)
          } else {
            const acted = result.structuredContent.status === 'completed'
            const advice = acted ? 'Action completed. Request a fresh snapshot without repeating it.' : 'Request a fresh snapshot.'
            // Discard stale refs and find results, including those in private tool metadata.
            return {
              ...textResult(`Page changed during observation. ${advice}`, acted ? { tabId: tab.tabId } : undefined),
              isError: !acted,
              structuredContent: {
                clientId: resolvedClientId, tabId: tab.tabId, status: acted ? 'completed' : 'failed',
                reason: 'page_changed', next: 'observe', ...(acted && { snapshotUnavailable: true }),
              },
            }
          }
        }
        result.structuredContent = {
          clientId: resolvedClientId, tabId: resolvedTabId, ...result.structuredContent,
        }
      }
      if (manager) {
        reportToolActivity(manager, name, args, !result.isError, Date.now() - startedAt, resolvedTabId, ctx)
      }
      return result
    }
    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
  } catch (err) {
    if (err instanceof ActionabilityError) ctx.shortcutRun?.noteActionFailure(err.reason)
    if (resolvedManager) {
      reportToolActivity(resolvedManager, name, resolvedArgs, false, Date.now() - startedAt, resolvedTabId, ctx)
    }
    let receipt = name === 'browser_batch' || name === 'browser_wait' || CONTROL_ACTIONS.has(name)
      ? failedControl(err, assertionProblem, mayHaveActed) : undefined
    if (receipt && name === 'browser_batch' && !mayHaveActed) receipt.completed = 0
    if (err instanceof BatchPageChanged) receipt = { status: 'rejected', reason: 'page_changed', next: 'observe' }
    if (err instanceof InputInProgressError) receipt = { status: 'rejected', reason: 'tab_busy', next: 'observe' }
    if (err instanceof PendingUserInputError) receipt = { status: 'rejected', reason: 'user_input_pending', next: 'inspect' }
    if (receipt && batchRun) receipt = batchRun.finish(receipt)
    const advice = receipt?.status === 'unknown' ? ' Outcome unknown. Check the page before retrying.' : ''
    failure = {
      content: [{ type: 'text', text: `Error executing ${name}: ${err instanceof Error ? err.message : String(err)}${advice}` }],
      ...(receipt && { structuredContent: { clientId: resolvedClientId, tabId: resolvedTabId, ...receipt } }),
      isError: true,
    }
    return failure
  } finally {
    external?.finish(failure ?? completed)
    clearTimeout(waitHint)
    finishWait?.()
    tabGuard?.dispose()
    capture?.end(completed, resolvedArgs, inputSensitive, resolvedClientId)
  }
}
