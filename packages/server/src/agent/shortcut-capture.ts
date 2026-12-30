import type { BrowserPilotTab } from '@browserpilot/core'
import {
  chatToolStep, isObservation, isSnapshotTarget, makeChatShortcut, shortcutStepIssue,
  type ChatShortcut, type ReplayFlowStep, type ShortcutIssue,
} from '@browserpilot/protocol'
import { normalizeNavigationUrl, type ToolExecutionResult } from '../tools/types.js'

const fieldIsPrivate = `function() {
  return ['type','id','name','autocomplete','aria-label','placeholder'].some(key =>
    /password|passwd|pwd|secret|token|one-time-code|otp|api.?key|cc-number|cc-csc|cvv|cvc|验证码|密码|口令|银行卡|信用卡|密钥/i.test(this.getAttribute(key) || ''))
}`

/** One turn, one injected MCP connection. Never reconstruct a task from global tab activity. */
export class ShortcutCapture {
  private steps: ReplayFlowStep[] = []
  private earlier: ReplayFlowStep[] = []
  private issue?: ShortcutIssue
  private tabId?: number
  private pending = 0
  private savedShortcutName?: string
  private touched = new Set<number>()

  constructor(
    private readonly clientId: string,
    readonly runId?: string,
    private readonly fallbackSteps?: ReplayFlowStep[],
    private afterAnswer = false,
    readonly conversationId?: string,
    readonly groupTaskLabel?: string,
  ) {}

  get savedName(): string | undefined {
    return this.savedShortcutName
  }

  markSaved(name: string): void {
    this.savedShortcutName = name
  }

  noteTab(tabId: number): void {
    if (Number.isInteger(tabId) && tabId >= 0) this.touched.add(tabId)
  }

  get touchedTabIds(): number[] {
    return Array.from(this.touched)
  }

  get recordedTabId() { return this.tabId }

  /** Import the sanitized template only. Prior actions are never dispatched
   * again, and no old tab is added to this turn's release list. */
  continueFrom(previous?: ChatShortcut, tabId?: number): void {
    if (!previous) return this.reject('incomplete')
    if ('issue' in previous) return this.reject(previous.issue)
    if (tabId === undefined) return this.reject('multiple-tabs')
    this.tabId = tabId
    this.earlier = previous.steps
  }

  private reject(issue: ShortcutIssue) {
    this.issue ??= issue
    this.steps = []
  }

  finish(): ChatShortcut | undefined {
    if (this.pending) this.reject('incomplete')
    if (this.issue) return { issue: this.issue }
    const draft = makeChatShortcut(this.steps, true, this.earlier)
    if (draft && 'steps' in draft && this.afterAnswer) draft.afterAnswer = true
    return draft
  }

  /**
   * Resolves replayable steps for direct AI `browser_shortcuts(action: "save")`.
   * Uses the current turn's captured steps when present, or falls back to the
   * immediately preceding turn's validated steps when the user asks to save in a follow-up turn.
   */
  resolveForSave(): ChatShortcut | undefined {
    if (this.pending) return { issue: 'incomplete' }
    if (this.issue) return { issue: this.issue }
    if (this.steps.length || this.earlier.length) return this.finish()
    if (this.fallbackSteps?.length) return makeChatShortcut([], true, this.fallbackSteps)
    return undefined
  }

  /** Nested batch calls are recorded individually, after field recovery, in execution order. */
  begin(name: string, args?: Record<string, unknown>) {
    if (
      this.issue ||
      isObservation(name) ||
      name === 'browser_batch' ||
      (name === 'browser_shortcuts' && args?.action !== 'run')
    ) {
      return
    }
    if (this.pending) {
      this.reject('incomplete')
      return
    }
    this.pending++
    let current: number | undefined
    let origin: string | undefined
    const replacements = new Map<string, string>()
    return {
      before: async (tab: BrowserPilotTab, args: Record<string, unknown>) => {
        current = tab.tabId
        if (name === 'browser_navigate') return
        try {
          const location = new URL((await tab.page.getUrlAndTitle()).url)
          if (!/^https?:$/.test(location.protocol)) return this.reject('unsupported')
          origin = location.origin
          const fields = name === 'browser_fill_form' ? args.fields as Array<{ target: string }> : []
          if (fields.length > 100) return this.reject('unsupported')
          for (const candidate of [args.target, args.selector, args.fromTarget, args.toTarget,
            args.untilTarget, args.frame, ...fields.map(field => field.target)]) {
            if (typeof candidate !== 'string' || replacements.has(candidate)) continue
            if (isSnapshotTarget(candidate)) {
              const locator = await tab.page.getReplayLocator(candidate)
              if (!locator) return this.reject('target')
              replacements.set(candidate, locator)
            }
            if (fields.length && await tab.page.readElementProperty<boolean>(candidate, fieldIsPrivate, 250)) {
              return this.reject('sensitive')
            }
          }
        } catch {
          // A capture failure must never prevent the original action from completing.
          this.reject('target')
        }
      },
      end: (result: ToolExecutionResult | undefined, args: Record<string, unknown>, sensitive: boolean, client?: string) => {
        this.pending--
        if (this.issue) return
        if (!result || result.isError) return this.reject('incomplete')
        if (name === 'browser_open_tab' || name === 'browser_select_tab') {
          current = result.meta?.tabId as number | undefined
        }
        if (typeof current !== 'number') return this.reject('unsupported')
        if (client !== this.clientId ||
            (this.tabId !== undefined && this.tabId !== current)) return this.reject('multiple-tabs')
        if (name === 'browser_select_tab') return
        this.tabId = current
        if (name === 'browser_handoff') {
          // A preference has no replayable side effect. A manual step may
          // change the page in ways that are absent from this recording.
          const choice = result.structuredContent?.choiceIndex
          if (!Array.isArray(args.choices)) return this.reject('manual-step')
          if (result.structuredContent?.status !== 'completed' || choice === undefined ||
              !Number.isInteger(choice) || choice < 0 || choice >= args.choices.length) return this.reject('incomplete')
          this.afterAnswer = true
          return
        }
        if (sensitive && (name === 'browser_fill' || name === 'browser_type')) return this.reject('sensitive')
        const append = (step?: ReplayFlowStep) => {
          if (!step || this.earlier.length + this.steps.length >= 100) return this.reject('unsupported')
          if (step.action === 'navigate') step.url = normalizeNavigationUrl(step.url)
          else if (origin && name !== 'browser_wait') step.expectedOrigin = origin
          for (const key of ['target', 'selector', 'fromTarget', 'toTarget', 'untilTarget', 'frame'] as const) {
            const target = step[key]
            if (target && replacements.has(target)) {
              step[key] = replacements.get(target)
              if (['click', 'dblclick', 'check', 'uncheck', 'fill', 'select_option'].includes(step.action)) step.strict = true
            }
          }
          const issue = shortcutStepIssue(step)
          if (issue) return this.reject(issue)
          this.steps.push(step)
        }
        if (name === 'browser_fill_form') {
          const fields = result.meta?.filled as Array<{ type: string; target: string; value: unknown }> | undefined
          if (!fields?.length) return this.reject('unsupported')
          for (const { type, target, value } of fields) {
            if (type === 'checkbox' || type === 'radio') append({ action: type === 'checkbox' && !value ? 'uncheck' : 'check', target })
            else if (type === 'text' || type === 'select') append({ action: type === 'text' ? 'fill' : 'select_option', target, value })
            else return this.reject('unsupported')
            if (this.issue) break
          }
        } else append(chatToolStep(name, args))
      },
    }
  }
}
