import { isShortcutAction, type ReplayFlowStep, type ShortcutAction } from './workflow.js'
import { isShortcutDatePreset, type ShortcutDatePreset } from './shortcut-dates.js'

export interface ShortcutListEntry {
  name: string
  description?: string
  revision?: string
  steps?: ReplayFlowStep[]
}

type PreviewStep = { action: ShortcutAction; target?: string; ms?: number; url?: string; inputName?: string; datePreset?: ShortcutDatePreset; expectedOrigin?: string }
export type ShortcutPreview = Omit<ShortcutListEntry, 'steps'> & { steps?: PreviewStep[] }

/** Allowlist display metadata on both sides. Old daemons may return full steps. */
export function shortcutPreview(input: ShortcutListEntry): ShortcutPreview {
  const out: ShortcutPreview = { name: input.name }
  if (typeof input.revision === 'string') out.revision = input.revision
  if (typeof input.description === 'string') out.description = input.description
  if (!Array.isArray(input.steps)) return out
  const steps: PreviewStep[] = []
  for (const step of input.steps) {
    if (!isShortcutAction(step?.action)) continue
    const summary: PreviewStep = { action: step.action }
    if (typeof step.inputName === 'string' && /^[a-z][\w-]{0,39}$/.test(step.inputName)) summary.inputName = step.inputName
    if (summary.inputName && isShortcutDatePreset(step.datePreset)) summary.datePreset = step.datePreset
    if (typeof step.expectedOrigin === 'string') {
      try {
        const origin = new URL(step.expectedOrigin).origin
        if (origin === step.expectedOrigin && /^https?:/.test(origin)) summary.expectedOrigin = origin
      } catch { /* Keep only a valid web origin. */ }
    }
    const selector = step.target || step.selector || step.fromTarget
    if (step.action === 'wait' && typeof step.ms === 'number') {
      summary.ms = step.ms
    } else if (step.url) {
      try {
        const url = new URL(step.url)
        if (url.protocol === 'https:' || url.protocol === 'http:') summary.url = url.origin
      } catch { /* Keep only the action if this is not an absolute address. */ }
    } else if (typeof selector === 'string' && /^[.#]?[a-zA-Z][\w-]{0,59}$/.test(selector)) {
      summary.target = selector
    }
    steps.push(summary)
  }
  out.steps = steps
  return out
}
