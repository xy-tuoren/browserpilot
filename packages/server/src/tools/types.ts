import type { BrowserPilotTab, SessionManager } from '@browserpilot/core'
import type { ActionFeedback, AssertionDiagnostic, BrowserClientInfo, TabGroupColor } from '@browserpilot/protocol'
import type { ShortcutRun } from '../shortcut-run.js'
import type { BatchRun } from './batch-operations.js'

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, unknown>
    required?: string[]
  }
}

export interface ToolResultContent {
  type: 'text' | 'image'
  text?: string
  data?: string
  mimeType?: string
}

export interface ToolExecutionResult {
  content: ToolResultContent[]
  isError?: boolean
  /** Small, explicitly constructed MCP receipt. Never forward private tool metadata wholesale. */
  structuredContent?: AgentReceipt
  meta?: Record<string, unknown>
}

export type AgentReceipt = {
  status: 'verified' | 'completed' | 'failed' | 'rejected' | 'unknown' | 'observed' | 'ready' | 'running' | 'cancelled'
  operationId?: string
  cached?: boolean
  reused?: boolean
  cancelRequested?: boolean
  choiceIndex?: number
  currentStep?: number
  resumeFrom?: number
  resumedFrom?: number
  recoveredFields?: number
  clientId?: string
  tabId?: number
  total?: number
  completed?: number
  checksPassed?: number
  failedStep?: number
  failedAction?: string
  reason?: string
  next?: 'verify' | 'recheck' | 'observe' | 'inspect' | 'fix_request' | 'poll' | 'connect_browser' | 'select_browser'
  snapshotUnavailable?: boolean
  totalRefs?: number
  isDiff?: boolean
  truncated?: boolean
  omittedLines?: number
  matches?: number
  found?: boolean
  attempts?: number
  stoppedBy?: 'edge' | 'stalled' | 'limit'
}

export interface ApprovalNotice {
  status: 'waiting_for_approval' | 'waiting_for_user'
  tabId: number
  action: string
  expiresAt: number
}

/** Transport-owned state, never taken from a browser tool's arguments. */
export interface ToolCallOptions {
  taskId?: string
  /** Stable across tool calls. A hint for tab reuse and grouping only. Grants no access. */
  groupTask?: string
  source?: 'cli' | 'mcp'
  signal?: AbortSignal
  deadline?: number
  onApproval?: (notice: ApprovalNotice) => void
}

export interface ToolRuntimeContext {
  call?: ToolCallOptions
  /** Present only during a panel chat on its own MCP connection. */
  shortcutCapture?: import('../agent/shortcut-capture.js').ShortcutCapture
  /** Internal delivery correlation for daemon calls. Never a routing or authorization token. */
  batchAttempt?: string
  /** The claimed operation authorizes a nested step only on its original live attachment. */
  parentBatch?: Pick<BatchRun, 'beforeStep' | 'signal'>
  /** Only provided by the authenticated side panel route, never from tool arguments. */
  shortcutRun?: Pick<ShortcutRun, 'prepare' | 'start' | 'step' | 'action' | 'delaySignal' | 'noteAssertion' | 'noteActionFailure' | 'example' | 'runId'>
  /** Enforced by the daemon, never selected from tool arguments. */
  accessPolicy?: 'full' | 'browser-only'
  /** Set when one browser is connected or the user has selected a default. */
  defaultClientId?: string
  /** Resolve an alias once so the receipt identifies the exact connection used for the action. */
  resolveClientId?(selector: string): string
  /** Optional explicit Chrome group for newly created tabs. */
  defaultTabGroup?: string
  getManager(clientId?: string): SessionManager
  listClients(): BrowserClientInfo[]
  registerTraceHtml?: (html: string) => string
}

export interface ToolDispatchContext {
  call?: ToolCallOptions
  clientId?: string
  shortcutCapture?: ToolRuntimeContext['shortcutCapture']
  /** Captured immediately before reading the page. Checked again after access-policy verification. */
  observation?: { tab: BrowserPilotTab; view: symbol; session?: symbol }
  batchRun?: BatchRun
  batchSignal?: AbortSignal
  shortcutRun?: ToolRuntimeContext['shortcutRun']
  accessPolicy?: ToolRuntimeContext['accessPolicy']
  validateTab?: (tab: BrowserPilotTab, temporary?: boolean) => Promise<void>
  manager: SessionManager
  sessionId?: string
  groupTask?: string
  groupTaskLabel?: string
  explicitTabId?: number
  tabGroup?: string
  tabGroupColor?: TabGroupColor
  resolveTab: () => Promise<BrowserPilotTab>
  /** Per-tool input classification used by extension activity/workflow recording. */
  onInputSensitivity?: (sensitive: boolean) => void
  noteAssertion?: (diagnostic: AssertionDiagnostic) => void
  registerTraceHtml?: (html: string) => string
}

export function textResult(text: string, meta?: Record<string, unknown>): ToolExecutionResult {
  return { content: [{ type: 'text', text }], meta }
}

export function normalizeNavigationUrl(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return 'about:blank'
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return trimmed
  if (/^(about|data|file|javascript|mailto|blob|view-source):/i.test(trimmed)) return trimmed
  return `https://${trimmed}`
}

export function formatFeedbackSuffix(fb: ActionFeedback): string {
  const parts: string[] = [`URL: ${fb.url}`]
  if (fb.openedTabs && fb.openedTabs.length > 0) {
    parts.push(
      `Opened new tab(s) (${fb.openedTabs.length}):\n${fb.openedTabs
        .map((t) => `  - [${t.tabId}] ${t.url}${t.title ? ` ("${t.title}")` : ''}`)
        .join('\n')}`,
    )
  }
  if (fb.dialogs && fb.dialogs.length > 0) {
    parts.push(
      `JS dialog(s) (${fb.dialogs.length}):\n${fb.dialogs
        .map((d) => `  - [${d.type}${d.handled ? ', handled' : ''}] ${d.message.slice(0, 200)}`)
        .join('\n')}`,
    )
  }
  if (fb.newConsoleErrors.length > 0) {
    parts.push(
      `New console errors (${fb.newConsoleErrors.length}):\n${fb.newConsoleErrors
        .slice(0, 5)
        .map((e) => `  - [${e.level}] ${e.text.slice(0, 200)}`)
        .join('\n')}`,
    )
  }
  if (fb.newFailedRequests.length > 0) {
    parts.push(
      `New failed requests (${fb.newFailedRequests.length}):\n${fb.newFailedRequests
        .slice(0, 5)
        .map((r) => `  - ${r.method} ${r.status ?? r.errorText} ${r.url}`)
        .join('\n')}`,
    )
  }
  return parts.join('\n')
}
