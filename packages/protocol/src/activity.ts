import { canPreviewAssertionText } from './workflow.js'

/** A bounded, display-only record. Never store a prompt, locator, form value or URL here. */
export const TASK_OUTCOMES = ['verified', 'approval_denied', 'approval_expired', 'approval_changed',
  'handoff_cancelled', 'handoff_expired', 'handoff_changed', 'user_input_pending', 'approval_cancelled',
  'mismatch', 'not-visible', 'unreadable', 'stale_ref', 'page_changed', 'frame_transform', 'tab_busy',
  'occluded', 'disabled', 'readonly', 'ambiguous', 'timeout', 'offscreen', 'animating', 'detached'] as const

export function isHandoff(action: string) {
  return action === 'handoff' || action === 'handoff_choice'
}

export function isTaskOutcome(value: unknown): value is typeof TASK_OUTCOMES[number] {
  return typeof value === 'string' && (TASK_OUTCOMES as readonly string[]).includes(value)
}

export interface TaskSummary {
  runId: string
  source: 'chat' | 'flow' | 'cli' | 'mcp'
  status: 'running' | 'done' | 'failed' | 'unknown' | 'stopped' | 'choice'
  outcome?: typeof TASK_OUTCOMES[number]
  action: string
  tabId?: number
  startedAt: number
  finishedAt?: number
  completed?: number
  total?: number
  command?: string
  agent?: string
  conversationId?: string
  replyId?: string
}

export interface PageApproval {
  id: string
  runId?: string
  source: TaskSummary['source']
  tabId: number
  action: string
  expiresAt: number
}

/** Only a display hint can cross the activity bridge. Never reconstruct a
 * recording from this buffer. Apply at both ends to support older daemons. */
export function activitySummary(action: string, data?: Record<string, unknown>, detail?: string) {
  if (/^(?:fill|fill_form|type|select_option|press_key|assert_value)$/.test(action)) {
    return { detail: '<REDACTED>' }
  }
  if (/^(?:navigate|goto|open_tab|Page\.navigate|tabs\.create)$/.test(action)) {
    try {
      const url = new URL(typeof data?.url === 'string' ? data.url : detail || '')
      if (/^https?:$/.test(url.protocol)) return { detail: url.origin }
    } catch { /* Invalid or non-web address. */ }
  }
  if (/^(?:click|dblclick|check|uncheck|hover|tap|assert_visible|assert_text|assert_text_exact)$/.test(action)) {
    const target = data?.target
    if (canPreviewAssertionText(target) && /^[.#]?[a-z][\w-]{0,59}$/i.test(target)) {
      return { detail: target, step: { action, target } }
    }
  }
  return {}
}
