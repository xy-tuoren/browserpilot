import { isShortcutAction, type ReplayFlowStep, type ShortcutAction } from './workflow.js'

export interface ShortcutListEntry {
  name: string
  description?: string
  revision?: string
  steps?: ReplayFlowStep[]
}

type PreviewStep = { action: ShortcutAction; target?: string; ms?: number; url?: string }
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
