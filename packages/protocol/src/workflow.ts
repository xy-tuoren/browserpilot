import type { ResolvedBrowserTarget } from './types.js'
import type { ShortcutDatePreset } from './shortcut-dates.js'

export const WORKFLOW_VERSION = 1

/** The demo is ephemeral. Its steps cannot be overridden by a saved shortcut. */
export interface DemoSession extends ResolvedBrowserTarget {
  title: string
  pageDigest: string
  flow: {
    name: string
    revision: string
    description: string
    steps: Pick<ReplayFlowStep, 'action' | 'target'>[]
  }
}

export const BATCH_ACTIONS = [
  'navigate', 'click', 'dblclick', 'check', 'uncheck', 'fill', 'type', 'press_key',
  'select_option', 'hover', 'scroll', 'wait', 'assert_visible', 'assert_text', 'assert_text_exact', 'assert_value',
] as const

const WORKFLOW_ACTIONS = [...BATCH_ACTIONS, 'goto', 'drag', 'tap', 'swipe'] as const
export type WorkflowAction = typeof WORKFLOW_ACTIONS[number]

/** The side panel receives action names and counts, never form values or script source. */
export type ShortcutAction = WorkflowAction | 'script'
export function isShortcutAction(value: unknown): value is ShortcutAction {
  return value === 'script' || WORKFLOW_ACTIONS.some((action) => value === action)
}
export function isWorkflowAssertion(action: unknown): boolean {
  return action === 'assert_text' || action === 'assert_text_exact' || action === 'assert_value' || action === 'assert_visible'
}

/** Keep exact and substring checks distinct in capture, activity and receipts. */
export function waitAssertion(args: Record<string, unknown>) {
  if (args.expectedExactText !== undefined) return 'assert_text_exact'
  if (args.expectedText !== undefined) return 'assert_text'
  if (args.expectedValue !== undefined) return 'assert_value'
  return undefined
}
export type ShortcutControl = 'pause' | 'resume' | 'next' | 'stop'
export type ShortcutProgress = 'running' | 'pausing' | 'paused' | 'stopping'
export type ShortcutFailure =
  | 'assertion' | 'timeout' | 'target' | 'blocked' | 'invalid' | 'changed' | 'step'
  | 'readonly' | 'disabled' | 'occluded' | 'unstable' | 'not-interactive' | 'frame_transform'
/** Text samples are optional. Form values never cross this boundary. */
export type AssertionDiagnostic =
  | { kind: 'text' | 'value' | 'visible'; problem: 'not-visible' | 'unreadable' }
  | { kind: 'value'; problem: 'mismatch' }
  | { kind: 'text'; problem: 'mismatch'; expected?: string; actual?: string }

/** Also used to filter DOM labels in the page before producing a preview. */
export const SENSITIVE_ASSERTION_LABEL = /passw|passwd|pwd|secret|token|bearer|api.?key|otp|one.time|verification|credential|private|sensitive|(?:^|[^a-z])(?:pin|cvc|cvv|auth)(?:$|[^a-z])|验证码|密码|密钥|口令|身份证|手机号|安全码|信用卡/iu

/** A conservative display budget for ordinary visible labels. Never truncate credentials into a preview. */
export function canPreviewAssertionText(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 96) return false
  const normalized = value.normalize('NFKC')
  return !/[@<>=\p{Cc}\p{Cf}]|:\/\/|[a-z0-9_-]{20,}|(?:\p{Nd}[ .-]?){4}/iu.test(normalized) &&
    !SENSITIVE_ASSERTION_LABEL.test(normalized)
}

export type ShortcutStreamEvent =
  | { type: 'start'; runId: string; actions: ShortcutAction[] }
  | { type: 'progress'; runId: string; status: ShortcutProgress; completed: number }
  | { type: 'finish'; runId: string; status: 'done' | 'failed' | 'stopped' | 'unknown'; completed: number; reason?: ShortcutFailure; diagnostic?: AssertionDiagnostic; pageDigest?: string; output?: string }

/** Kept open for SDK callers constructing legacy JSON. Validate before execution. */
export interface ReplayFlowStep {
  action: string
  /** Unbound saved input. Only the shortcut runner may substitute a value. */
  inputName?: string
  /** Local calendar rule shared by this named input and its checks. Shortcut templates only. */
  datePreset?: ShortcutDatePreset
  /** Captured actions must not write to a different site. */
  expectedOrigin?: string
  url?: string
  target?: string
  value?: unknown
  key?: string
  text?: string
  selector?: string
  fromTarget?: string
  toTarget?: string
  direction?: 'up' | 'down' | 'left' | 'right'
  amount?: number
  untilTarget?: string
  maxScrolls?: number
  ms?: number
  fn?: string
  timeoutMs?: number
  strict?: boolean
  state?: 'visible' | 'hidden' | 'attached' | 'detached'
  gone?: boolean
  frame?: string
  mode?: 'auto' | 'pointer' | 'html5'
}

export interface ReplayFlowFile {
  version?: typeof WORKFLOW_VERSION
  name?: string
  title?: string
  steps: ReplayFlowStep[]
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function scalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}

/** Validate the entire sequence before the first browser action, including legacy arrays. */
export function validateWorkflowSteps(input: unknown): Array<ReplayFlowStep & { action: WorkflowAction }> {
  if (!Array.isArray(input) || !input.length) throw new Error('Workflow requires a non-empty steps array.')
  return input.map((raw: unknown, index) => {
    const label = `Step ${index + 1}/${input.length}`
    if (!isObject(raw) || !nonempty(raw.action)) throw new Error(`${label}: missing action`)
    const normalized = raw.action.trim().toLowerCase()
    const action = WORKFLOW_ACTIONS.find((name) => name === normalized)
    if (!action) throw new Error(`${label}: unsupported workflow step action "${raw.action}"`)
    const requireField = (condition: boolean, field: string) => {
      if (!condition) throw new Error(`${label} (${action}): missing or invalid "${field}"`)
    }
    if (raw.inputName !== undefined || raw.datePreset !== undefined) {
      throw new Error(`${label}: provide shortcut inputs before running this workflow.`)
    }
    if (raw.expectedOrigin !== undefined) {
      requireField(nonempty(raw.expectedOrigin) && /^https?:\/\//.test(raw.expectedOrigin) &&
        new URL(raw.expectedOrigin).origin === raw.expectedOrigin, 'expectedOrigin')
    }
    for (const key of ['tabId', 'clientId', 'sessionId']) {
      if (raw[key] !== undefined) throw new Error(`${label}: pass "${key}" when starting the workflow`)
    }
    for (const key of ['timeoutMs', 'ms', 'amount', 'maxScrolls']) {
      const v = raw[key]
      if (v !== undefined) requireField(typeof v === 'number' && Number.isFinite(v) && v >= 0, key)
    }
    for (const key of ['target', 'selector', 'fromTarget', 'toTarget', 'untilTarget', 'frame', 'fn']) {
      if (raw[key] !== undefined) requireField(nonempty(raw[key]), key)
    }
    if (raw.strict !== undefined) {
      requireField(typeof raw.strict === 'boolean' && ['click', 'dblclick', 'fill', 'check', 'uncheck', 'select_option'].includes(action), 'strict')
    }
    if (['fill', 'type', 'assert_value'].includes(action) &&
        [raw.value, raw.text].some((v) => v === '<REDACTED_PASSWORD>' || v === '<REDACTED>')) {
      throw new Error(`${label} (${action}): redacted value. Complete this step manually and remove it before replay.`)
    }
    if (action !== 'wait' && raw.frame !== undefined) {
      throw new Error(`${label} (${action}): use a chained target such as "iframe >> #field" for a frame.`)
    }
    switch (action) {
      case 'navigate':
      case 'goto':
        requireField(nonempty(raw.url), 'url')
        break
      case 'press_key':
        requireField(nonempty(raw.key), 'key')
        break
      case 'type':
        requireField(scalar(raw.text ?? raw.value), 'text')
        break
      case 'drag':
      case 'swipe':
        requireField(nonempty(raw.fromTarget ?? raw.target), 'fromTarget')
        requireField(nonempty(raw.toTarget), 'toTarget')
        if (raw.mode !== undefined) requireField(nonempty(raw.mode) && ['auto', 'pointer', 'html5'].includes(raw.mode), 'mode')
        break
      case 'scroll':
        if (raw.direction !== undefined) requireField(nonempty(raw.direction) && ['up', 'down', 'left', 'right'].includes(raw.direction), 'direction')
        break
      case 'wait': {
        const selector = raw.selector ?? raw.target
        const conditions = [raw.ms, selector, raw.url, raw.text, raw.fn].filter((v) => v !== undefined)
        if (conditions.length > 1) throw new Error(`${label} (wait): use a separate step for each condition.`)
        if (waitAssertion(raw)) {
          throw new Error(`${label} (wait): use assert_text, assert_text_exact or assert_value with a target and value.`)
        }
        if (raw.state !== undefined) {
          requireField(nonempty(selector), 'selector')
          requireField(nonempty(raw.state) && ['visible', 'hidden', 'attached', 'detached'].includes(raw.state), 'state')
        }
        if (raw.frame !== undefined) requireField(nonempty(selector ?? raw.fn ?? raw.text), 'frame')
        if (raw.gone !== undefined) requireField(typeof raw.gone === 'boolean' && nonempty(raw.text), 'gone')
        if (raw.text !== undefined) requireField(nonempty(raw.text), 'text')
        if (raw.url !== undefined) requireField(nonempty(raw.url), 'url')
        break
      }
      case 'assert_visible':
      case 'assert_value':
      case 'assert_text':
      case 'assert_text_exact':
        requireField(nonempty(raw.target ?? raw.selector), 'target')
        if (action === 'assert_value') requireField(scalar(raw.value), 'value')
        if (action === 'assert_text' || action === 'assert_text_exact') requireField(nonempty(raw.value ?? raw.text), 'value')
        break
      default:
        requireField(nonempty(raw.target), 'target')
        if (action === 'fill') requireField(scalar(raw.value), 'value')
        if (action === 'select_option') {
          requireField(scalar(raw.value) || (Array.isArray(raw.value) && raw.value.every(scalar)), 'value')
        }
    }
    return { ...raw, action }
  })
}

export function parseWorkflowPayload(
  rawJson: string, validate: (steps: ReplayFlowStep[]) => ReplayFlowStep[] = validateWorkflowSteps,
): ReplayFlowFile {
  const input: unknown = JSON.parse(rawJson)
  if (Array.isArray(input)) return { steps: validate(input) }
  if (!isObject(input) || !Array.isArray(input.steps)) {
    throw new Error('Workflow JSON must be an array of steps or an object containing a "steps" array.')
  }
  if (input.version !== undefined && input.version !== WORKFLOW_VERSION) {
    throw new Error(`Unsupported workflow version "${String(input.version)}". Expected version ${WORKFLOW_VERSION}.`)
  }
  return { ...input, steps: validate(input.steps) }
}
