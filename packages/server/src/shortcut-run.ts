import { createHash, randomUUID } from 'node:crypto'
import type { ActionabilityError, BrowserPilotTab } from '@browserpilot/core'
import {
  isWorkflowAssertion,
  type AssertionDiagnostic,
  type ResolvedBrowserTarget,
  type ShortcutAction,
  type ShortcutControl,
  type ShortcutFailure,
  type ShortcutProgress,
  type ShortcutStreamEvent,
} from '@browserpilot/protocol'
import type { ToolExecutionResult } from './tools/types.js'
import type { SavedShortcut } from './shortcuts-memory.js'

export function shortcutRevision(shortcut: SavedShortcut): string {
  return createHash('sha256').update(JSON.stringify(shortcut)).digest('hex')
}

/** Per-request observer. The tool dispatcher still owns validation, tab selection and execution. */
export class ShortcutRun {
  readonly runId = randomUUID()
  private actions: ShortcutAction[] = []
  private completed = 0
  private status: ShortcutProgress = 'running'
  private release?: () => void
  private stopped = false
  private lostTarget = false
  private inFlight = false
  private pauseAfterStep: boolean
  private preflightFailure?: ShortcutFailure
  private actionFailure?: ShortcutFailure
  private diagnostic?: AssertionDiagnostic

  readonly noteAssertion = (diagnostic: AssertionDiagnostic): void => {
    this.diagnostic = diagnostic
  }

  noteActionFailure(reason: ActionabilityError['reason']): void {
    this.actionFailure = reason === 'animating' ? 'unstable'
      : reason === 'readonly' || reason === 'disabled' || reason === 'occluded' || reason === 'frame_transform' ? reason : 'not-interactive'
  }

  private tab?: BrowserPilotTab
  private resumeDigest?: string
  private readonly delay = new AbortController()

  get delaySignal(): AbortSignal {
    return this.delay.signal
  }

  constructor(
    readonly target: ResolvedBrowserTarget,
    private readonly emit: (event: ShortcutStreamEvent) => void,
    private readonly expected: { revision?: string; pageDigest?: string; index?: number; singleStep: boolean },
    readonly example?: SavedShortcut,
  ) {
    this.pauseAfterStep = expected.singleStep
  }

  async prepare(shortcut: SavedShortcut, tab: BrowserPilotTab): Promise<SavedShortcut> {
    const { revision, pageDigest, index } = this.expected
    if (revision !== undefined && revision !== shortcutRevision(shortcut)) {
      this.preflightFailure = 'changed'
      throw new Error('The saved shortcut changed since it was previewed.')
    }
    if (this.expected.singleStep && !shortcut.steps?.length) {
      throw new Error('Scripts cannot be stepped through.')
    }
    this.tab = tab
    if (pageDigest !== undefined) await this.verifyPage(pageDigest)
    if (index === undefined) return shortcut
    const step = shortcut.steps?.[index]
    if (!step || !isWorkflowAssertion(step.action)) throw new Error('Only a saved assertion may be rechecked.')
    return { ...shortcut, code: undefined, steps: [step] }
  }

  private async verifyPage(expected?: string): Promise<string> {
    this.preflightFailure = 'target'
    const url = (await this.tab?.page.getUrlAndTitle())?.url
    if (!url) throw new Error('The selected tab is unavailable.')
    const digest = createHash('sha256').update(url).digest('hex')
    if (expected !== undefined && digest !== expected) throw new Error('The selected tab navigated.')
    this.preflightFailure = undefined
    return digest
  }

  start(actions: ShortcutAction[]): void {
    this.checkStopped()
    this.actions = actions
    this.inFlight = true
    this.updateBanner('running')
    this.emit({ type: 'start', runId: this.runId, actions })
  }

  private updateBanner(phase: 'running' | 'paused' | 'finished'): void {
    if (!this.tab || !this.actions.length || this.lostTarget) return
    // Keep the attachment visible when the task ends, without leaving a stale
    // "Clicking…" label on the page. The side panel owns the handoff controls.
    void this.tab.session.transport.setControlBanner?.(this.target.tabId, {
      active: true,
      mode: phase === 'paused' ? 'handoff' : 'working',
      status: phase === 'finished' ? 'Connected' : `Flow ${this.completed + 1}/${this.actions.length}`,
    }).catch(() => {})
  }

  get action(): ShortcutAction | undefined {
    return this.actions[this.completed]
  }

  async step(completed: number): Promise<void> {
    this.inFlight = false
    // The terminal result confirms the final step. There is nothing left to pause.
    if (completed === this.actions.length) return
    this.completed = completed
    this.checkStopped()
    if (this.pauseAfterStep || this.status === 'pausing') {
      // An earlier workflow step can legitimately navigate. Pin the page at handoff,
      // not the one that preceded the first step.
      const pausedPage = await this.verifyPage()
      this.checkStopped()
      await new Promise<void>((resolve) => {
        this.release = resolve
        this.progress('paused')
      })
      this.checkStopped()
      if (this.resumeDigest && this.resumeDigest !== pausedPage) {
        this.preflightFailure = 'target'
        throw new Error('The reviewed page no longer matches the paused tab.')
      }
      await this.verifyPage(pausedPage)
      this.checkStopped()
    }
    this.inFlight = true
    this.progress('running')
  }

  private progress(status: ShortcutProgress): void {
    this.status = status
    if (status === 'running' || status === 'paused') this.updateBanner(status)
    this.emit({ type: 'progress', runId: this.runId, status, completed: this.completed })
  }

  private checkStopped(): void {
    if (this.lostTarget) throw new Error('The original browser or tab disconnected.')
    if (this.status !== 'stopping') return
    this.stopped = true
    throw new Error('Shortcut stopped before next step')
  }

  control(action: ShortcutControl, pageDigest?: string): boolean {
    if (this.status === 'stopping' || this.lostTarget) return false
    if (action === 'resume' || action === 'next') {
      if (!this.release) return false
      this.pauseAfterStep = action === 'next'
      this.resumeDigest = pageDigest
      this.release()
      this.release = undefined
      return true
    }
    // The current step has already started. Only later steps can be held back.
    if (this.status !== 'paused' && this.completed + 1 >= this.actions.length) return false
    if (action === 'pause') {
      if (this.status !== 'running') return false
      this.progress('pausing')
    } else {
      this.stop()
    }
    return true
  }

  private stop(): void {
    this.progress('stopping')
    this.release?.()
    this.release = undefined
  }

  /** No observer remains. Drop inert timers but never interrupt an in-flight browser write. */
  abandon(): void {
    this.stop()
    this.delay.abort()
  }

  disconnect(): void {
    this.lostTarget = true
    this.delay.abort()
    this.release?.()
    this.release = undefined
  }

  async finish(result: ToolExecutionResult): Promise<void> {
    const runId = this.runId
    this.updateBanner('finished')
    if (this.stopped || (this.status === 'stopping' && this.delaySignal.aborted && this.action === 'wait')) {
      this.emit({ type: 'finish', runId, status: 'stopped', completed: this.completed })
      return
    }
    const text = result.content.map((c) => c.text).filter(Boolean).join('\n')
    if (result.isError) {
      // A closed transport cannot tell us whether an in-flight click was delivered.
      // Losing a tab at the handoff boundary, by contrast, hasn't dispatched the next step.
      if (this.inFlight && (this.lostTarget ||
          /(?:CDP WebSocket|Extension bridge) closed while awaiting|CDP .+ aborted: target (?:detached|destroyed)|(?:CDP command|Extension RPC) .+ timed out|net::ERR_ABORTED/i.test(text))) {
        this.emit({ type: 'finish', runId, status: 'unknown', completed: this.completed })
        return
      }
      // A raw tool error may contain a URL, a selector or user input.
      const reason = this.lostTarget ? 'target' : this.preflightFailure ?? this.actionFailure ?? this.failure(text)
      const diagnostic = reason === 'assertion' ? this.diagnostic : undefined
      // The active tab may have changed while the flow was running. Bind follow-up
      // checks to the actual failed page without exposing its URL to task history.
      const pageDigest = this.tab && !this.lostTarget && this.actions.length && reason !== 'blocked'
        ? await this.verifyPage().catch(() => undefined) : undefined
      this.emit({ type: 'finish', runId, status: 'failed', completed: this.completed, reason, diagnostic, pageDigest })
      return
    }
    this.emit({
      type: 'finish', runId, status: 'done', completed: this.actions.length,
      ...(this.actions[0] === 'script' ? { output: text } : {}),
    })
  }

  private failure(message: string): ShortcutFailure {
    if (/approval|blocked|denied|not allowed|permission/i.test(message)) return 'blocked'
    if (/no such tab|tab .*not found|no browser|disconnected|cannot attach|does not match the site recorded/i.test(message)) return 'target'
    if (!this.actions.length) return 'invalid'
    if (isWorkflowAssertion(this.action)) return 'assertion'
    if (/timeout|timed out/i.test(message)) return 'timeout'
    return 'step'
  }
}
