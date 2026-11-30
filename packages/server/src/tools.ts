import type { TabGroupColor } from '@browserpilot/protocol'
import { CONTEXT_TOOL_DEFINITIONS, executeContextTool } from './tools/context.js'
import { DEVTOOLS_TOOL_DEFINITIONS, executeDevToolsTool } from './tools/devtools.js'
import { executeInteractionTool, INTERACTION_TOOL_DEFINITIONS } from './tools/interaction.js'
import { executeNavigationTool, NAVIGATION_TOOL_DEFINITIONS } from './tools/navigation.js'
import {
  normalizeNavigationUrl,
  textResult,
  type ToolDefinition,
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

function buildReplayStepFromTool(
  name: string,
  args: Record<string, unknown>,
  inputSensitive = true,
): { detail?: string; step?: Record<string, unknown> } {
  const target = typeof args.target === 'string' ? args.target : undefined
  switch (name) {
    case 'browser_navigate':
      return { detail: String(args.url ?? ''), step: { action: 'navigate', url: String(args.url ?? '') } }
    case 'browser_click':
      return {
        detail: target,
        step: { action: Number(args.clickCount) === 2 ? 'dblclick' : 'click', target },
      }
    case 'browser_fill': {
      const isSecret = inputSensitive || /password|passwd|pwd|secret|token/i.test(target ?? '')
      const val = String(args.value ?? '')
      return {
        detail: `${target ?? ''} = ${isSecret ? '<REDACTED>' : JSON.stringify(val.slice(0, 48))}`,
        step: isSecret ? undefined : { action: 'fill', target, value: val },
      }
    }
    case 'browser_type': {
      const isSecret = inputSensitive || /password|passwd|pwd|secret|token/i.test(target ?? '')
      return {
        detail: `${target ? `${target}: ` : ''}${isSecret ? '<REDACTED>' : String(args.text ?? '').slice(0, 48)}`,
        step: isSecret ? undefined : { action: 'type', ...(target ? { target } : {}), text: String(args.text ?? '') },
      }
    }
    case 'browser_press_key':
      return { detail: String(args.key ?? ''), step: { action: 'press_key', key: String(args.key ?? '') } }
    case 'browser_check':
      return {
        detail: `${args.checked === false ? 'uncheck' : 'check'} ${target ?? ''}`,
        step: { action: args.checked === false ? 'uncheck' : 'check', target },
      }
    case 'browser_select_option':
      return {
        detail: `${target ?? ''} = ${JSON.stringify(args.values ?? args.value ?? '')}`,
        step: { action: 'select_option', target, value: args.values ?? args.value ?? '' },
      }
    case 'browser_scroll':
      return {
        detail: args.untilTarget ? `until ${String(args.untilTarget)}` : String(args.direction ?? 'down'),
        step: {
          action: 'scroll',
          ...(target ? { target } : {}),
          ...(args.untilTarget ? { untilTarget: String(args.untilTarget) } : {}),
          ...(args.direction ? { direction: String(args.direction) } : {}),
        },
      }
    case 'browser_drag':
      return {
        detail: `${String(args.fromTarget ?? '')} -> ${String(args.toTarget ?? '')}`,
        step: {
          action: 'drag',
          fromTarget: args.fromTarget,
          toTarget: args.toTarget,
          ...(args.mode ? { mode: args.mode } : {}),
        },
      }
    case 'browser_touch':
      return {
        detail: `${String(args.action ?? 'tap')} ${target ?? String(args.fromTarget ?? '')}`.trim(),
        step:
          args.action === 'swipe'
            ? { action: 'swipe', fromTarget: args.fromTarget, toTarget: args.toTarget }
            : { action: 'tap', target },
      }
    case 'browser_snapshot':
      return { detail: args.scope ? `scope=${String(args.scope)}` : args.viewportOnly ? 'viewport' : args.interactiveOnly ? 'interactive' : 'full' }
    case 'browser_exec':
      return { detail: String(args.code ?? '').replace(/\s+/g, ' ').trim().slice(0, 64) }
    case 'browser_handoff':
      return { detail: String(args.message ?? '').slice(0, 64) }
    default:
      return { detail: target || (typeof args.url === 'string' ? args.url : undefined) }
  }
}

function reportToolActivity(
  manager: ReturnType<ToolRuntimeContext['getManager']>,
  name: string,
  args: Record<string, unknown>,
  ok: boolean,
  durationMs: number,
  explicitTabId?: number,
  inputSensitive = true,
): void {
  if (name === 'browser_tabs' || name === 'browser_status' || name === 'browser_frames') return
  const transport = manager.getTransport() as { rpc?: (method: string, params?: Record<string, unknown>) => Promise<unknown> }
  if (typeof transport.rpc !== 'function') return
  const info = buildReplayStepFromTool(name, args, !ok || inputSensitive)
  void transport
    .rpc('extension.logActivity', {
      action: name.replace(/^browser_/, ''),
      status: ok ? 'ok' : 'error',
      detail: info.detail,
      tabId: explicitTabId,
      durationMs,
      ...(info.step ? { step: info.step } : {}),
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
  let inputSensitive = true
  let tabGuard: BrowserOnlyTabGuard | undefined
  try {
    const def = TOOL_DEFINITION_MAP.get(name)
    if (!def) {
      return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
    }

    const args = validateAndNormalizeToolArgs(def, rawArgs)
    enforceToolAccessPolicy(ctx.accessPolicy, name, args)
    resolvedArgs = args

    if (name === 'browser_status') {
      const clients = ctx.listClients()
      const sessions = clients.length > 0 ? ctx.getManager().listSessions() : []
      return textResult(JSON.stringify({ clients, sessions }, null, 2))
    }

    // Pure-local store tools (shortcuts/schedules/memory metadata ops) can run even before a browser attaches
    const isBrowserlessLocalOp =
      (name === 'browser_shortcuts' && args.action !== 'run') ||
      (name === 'browser_schedule' && (args.action !== 'run_now' || args.headless !== false)) ||
      (name === 'browser_memory' && (args.action === 'list' || args.action === 'clear' || typeof args.domain === 'string'))

    const clientId = args.clientId as string | undefined
    let manager: ReturnType<ToolRuntimeContext['getManager']> | null = null
    if (isBrowserlessLocalOp) {
      try {
        manager = ctx.getManager(clientId)
      } catch {
        manager = null
      }
    } else {
      manager = ctx.getManager(clientId)
    }
    resolvedManager = manager
    if (ctx.accessPolicy === 'browser-only' && manager) tabGuard = new BrowserOnlyTabGuard(manager.getTransport())
    const sessionId = args.sessionId as string | undefined
    const explicitTabId = typeof args.tabId === 'number' ? args.tabId : undefined
    const explicitTabGroup =
      name !== 'browser_tabs_context' && typeof args.tabGroup === 'string' && args.tabGroup.trim()
        ? args.tabGroup.trim()
        : undefined
    const effectiveTabGroup = explicitTabGroup ?? (ctx.defaultTabGroup?.trim() || undefined)
    const effectiveTabGroupColor =
      typeof args.tabGroupColor === 'string' ? (args.tabGroupColor as TabGroupColor) : undefined
    resolvedTabId = explicitTabId

    const dispatchCtx: ToolDispatchContext = {
      accessPolicy: ctx.accessPolicy,
      validateTab: tabGuard ? (tab, temporary) => tabGuard!.check(tab, !temporary) : undefined,
      manager: manager as ReturnType<ToolRuntimeContext['getManager']>,
      sessionId,
      explicitTabId,
      tabGroup: effectiveTabGroup,
      tabGroupColor: effectiveTabGroupColor,
      resolveTab: async () => {
        const m = manager ?? ctx.getManager(clientId)
        const tab = await m.resolveActiveTab({
          tabId: explicitTabId,
          sessionId,
          tabGroup: effectiveTabGroup,
          tabGroupColor: effectiveTabGroupColor,
        })
        await tabGuard?.check(tab)
        return tab
      },
      registerTraceHtml: ctx.registerTraceHtml,
      onInputSensitivity: (sensitive) => { inputSensitive = sensitive },
    }

    const result =
      (await executeNavigationTool(dispatchCtx, name, args)) ??
      (await executeInteractionTool(dispatchCtx, name, args)) ??
      (await executeDevToolsTool(dispatchCtx, name, args)) ??
      (await executeContextTool(dispatchCtx, name, args))

    if (result) {
      await tabGuard?.verify()
      if (manager) {
        reportToolActivity(manager, name, args, !result.isError, Date.now() - startedAt, explicitTabId, inputSensitive)
      }
      return result
    }
    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
  } catch (err) {
    if (resolvedManager) {
      reportToolActivity(resolvedManager, name, resolvedArgs, false, Date.now() - startedAt, resolvedTabId, inputSensitive)
    }
    return {
      content: [{ type: 'text', text: `Error executing ${name}: ${err instanceof Error ? err.message : String(err)}` }],
      isError: true,
    }
  } finally {
    tabGuard?.dispose()
  }
}
