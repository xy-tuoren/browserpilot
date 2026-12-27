import { isWorkflowAssertion, SENSITIVE_ASSERTION_LABEL, validateWorkflowSteps, waitAssertion, type ReplayFlowStep } from './workflow.js'
import { isShortcutDatePreset, shortcutDateValue, type ShortcutDateField, type ShortcutDatePreset } from './shortcut-dates.js'

export type ShortcutIssue = 'sensitive' | 'target' | 'unsupported' | 'multiple-tabs' | 'incomplete' | 'manual-step'
export type ChatShortcut = { steps: ReplayFlowStep[]; checked: boolean; afterAnswer?: true } | { issue: ShortcutIssue }

export function isChatCommandName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z0-9_][a-z0-9_-]{0,47}$/.test(name) && !name.endsWith('-')
}

export const isSnapshotTarget = (s: string) => /^(?:(?:@|aria-ref=)?e\d+|\[e\d+\])$/.test(s.trim())
const transient = /(?:^|>>)\s*(?:(?:@|aria-ref=)?e\d+|\[e\d+\])\s*(?=>>|$)/
const secret = /(?:passw|passwd|pwd|secret|token|one.time.code|api.?key|cc-number|cc-csc|cardnumber|otp|cvv|cvc|验证码|密码|密钥|支付口令|银行卡|信用卡)/iu
const secretValue = /(?:^|\s)(?:bearer\s+\S+|(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)|(?:\d[ -]?){13,19}/i
const secretQuery = /(?:^|[-_])(?:access|auth|code|sig|signature|ticket|key|session|sid|jwt|credential)(?:$|[-_])/i
const locators = ['target', 'selector', 'fromTarget', 'toTarget', 'untilTarget', 'frame'] as const

/** Fail closed on unsupported actions. Silently omitting one can change the meaning of the next click. */
export function shortcutStepIssue(step: ReplayFlowStep): ShortcutIssue | undefined {
  if (step.fn !== undefined) return 'unsupported'
  for (const key of locators) {
    const value = step[key]
    if (!value) continue
    if (typeof value !== 'string' || transient.test(value) || value.length > 512) return 'target'
    if (secret.test(value) || secretValue.test(value)) return 'sensitive'
  }
  if (step.url) {
    try {
      if (step.action !== 'wait' || /^https?:\/\//i.test(step.url)) {
        const url = new URL(step.url)
        if (!/^https?:$/.test(url.protocol)) return 'unsupported'
        if (url.username || url.password) return 'sensitive'
      }
      const decoded = decodeURIComponent(step.url)
      if (secret.test(decoded) || secretValue.test(decoded) || decoded.length > 2048) return 'sensitive'
      for (const pair of decoded.split(/[?&#]/).slice(1)) {
        if (secretQuery.test(pair.split('=')[0])) return 'sensitive'
      }
    } catch { return 'unsupported' }
  }
  for (const v of [step.text, ...(Array.isArray(step.value) ? step.value : [step.value])]) {
    if (typeof v === 'string' && (secretValue.test(v) || /<REDACTED(?:_PASSWORD)?>/i.test(v))) return 'sensitive'
  }
  return undefined
}

export const isObservation = (name: string) => [
  'browser_status', 'browser_tabs', 'browser_tabs_context', 'browser_frames', 'browser_snapshot',
  'browser_find', 'browser_screenshot', 'browser_labeled_screenshot', 'browser_clean_html',
  'browser_markdown', 'browser_inspect_element', 'browser_pinned', 'browser_styles',
  'browser_react_info', 'browser_console', 'browser_network',
].includes(name)

/** Keep only options for which replay has the same semantics. Never spread the agent's payload. */
export function chatToolStep(name: string, args: Record<string, unknown>): ReplayFlowStep | undefined {
  const options = (...keys: string[]) => Object.fromEntries(keys.filter(k => args[k] !== undefined).map(k => [k, args[k]]))
  const target = typeof args.target === 'string' ? args.target : undefined
  const control = { target, ...options('strict', 'timeoutMs') }
  if (args.force || (Array.isArray(args.modifiers) && args.modifiers.length)) return
  switch (name) {
    case 'browser_navigate':
    case 'browser_open_tab':
      return { action: 'navigate', ...options('url') }
    case 'browser_click':
      if ((args.button && args.button !== 'left') || ![1, 2].includes(Number(args.clickCount ?? 1))) return
      return { action: Number(args.clickCount) === 2 ? 'dblclick' : 'click', ...control }
    case 'browser_check': return { action: args.checked === false ? 'uncheck' : 'check', ...control }
    case 'browser_fill':
      if (args.clear === false) return
      return { action: 'fill', ...control, value: args.value }
    case 'browser_type':
      if (!target) return
      return { action: 'type', target, ...options('text') }
    case 'browser_press_key':
      if ((args.action && args.action !== 'press') || Number(args.repeat ?? 1) !== 1 ||
          typeof args.key !== 'string' || args.key.length === 1 || /^(?:meta|cmd|control|ctrl)\+v$/i.test(args.key)) return
      return { action: 'press_key', key: args.key }
    case 'browser_select_option': return { action: 'select_option', ...control, value: args.values ?? args.value }
    case 'browser_hover': return { action: 'hover', target }
    case 'browser_scroll':
      if (args.deltaX !== undefined || args.deltaY !== undefined) return
      return { action: 'scroll', ...options('target', 'untilTarget', 'direction', 'amount', 'maxScrolls') }
    case 'browser_touch':
      if (args.action === 'tap') return { action: 'tap', target }
      return { action: 'swipe', ...options('fromTarget', 'toTarget') }
    case 'browser_drag':
      if (args.points) return
      return { action: 'drag', ...options('fromTarget', 'toTarget', 'mode') }
    case 'browser_wait': {
      if (args.popup || args.responseUrl || args.fn !== undefined) return
      const assertion = waitAssertion(args)
      if (assertion) {
        if (args.frame || typeof args.selector !== 'string') return
        return {
          action: assertion,
          target: args.selector, value: args.expectedExactText ?? args.expectedValue ?? args.expectedText, ...options('timeoutMs'),
        }
      }
      if (args.selector && !args.frame && (!args.state || args.state === 'visible')) {
        return { action: 'assert_visible', target: String(args.selector), ...options('timeoutMs') }
      }
      return { action: 'wait', ...options('selector', 'state', 'text', 'gone', 'url', 'frame', 'ms', 'timeoutMs') }
    }
  }
}

function fieldName(step: ReplayFlowStep, used: Set<string>): string {
  const target = step.target ?? ''
  const match = /(?:^#|^\.|^testid=|\[name=["']|[#.])([a-zA-Z][\w-]{0,29})(?:$|["']\])/.exec(target)
  const base = /search|query|keyword|搜索|关键词/i.test(target) ? 'query'
    : /(?:start|from)[-_ ]?date|开始日期|起始日期/i.test(target) ? 'start_date'
    : /(?:end|to)[-_ ]?date|结束日期|截止日期/i.test(target) ? 'end_date'
    : /date|日期/i.test(target) ? 'date' : match?.[1]?.toLowerCase() || 'input'
  let result = base
  for (let n = 2; used.has(result); n++) result = base + n
  used.add(result)
  return result
}

/** The draft never copies typed text. A check of the same value follows the corresponding runtime input. */
export function makeChatShortcut(raw: ReplayFlowStep[], checked = false, previous: ReplayFlowStep[] = []): ChatShortcut | undefined {
  if (!raw.length && !previous.length) return
  if (raw.length + previous.length > 100) return { issue: 'unsupported' }
  try {
    // A previous turn already has runtime inputs. Validate it separately,
    // then reserve its names while parameterizing this turn's new values.
    const steps = [
      ...(previous.length ? validateShortcutTemplate(previous) : []),
      ...(raw.length ? validateWorkflowSteps(raw) : []),
    ]
    const issue = makeInputs(steps)
    if (issue) return { issue }
    if (steps.every(step => step.action === 'wait' || isWorkflowAssertion(step.action))) return
    const last = steps.at(-1)!
    return { steps, checked: checked && (isWorkflowAssertion(last.action) ||
      (last.action === 'wait' && !!(last.url || last.text || last.selector))) }
  } catch { return { issue: 'unsupported' } }
}

/** Operate on validated copies. An assertion follows a field only when the original value matches. */
function makeInputs(steps: ReplayFlowStep[]): ShortcutIssue | undefined {
  const inputs = new Map<string, { name: string; value: string }>()
  const names = new Set(steps.flatMap(step => step.inputName ? [step.inputName] : []))
  for (const step of steps) {
    const issue = shortcutStepIssue(step)
    if (issue) return issue
    const target = step.target ?? step.selector ?? ''
    const field = step.action === 'fill' || step.action === 'type'
    if (step.inputName) {
      if (field) inputs.delete(target)
      continue
    }
    if (field) {
      if (!target || SENSITIVE_ASSERTION_LABEL.test(target)) return 'sensitive'
      const value = String(step.text ?? step.value)
      if (!value) { inputs.delete(target); continue }
      step.inputName = fieldName(step, names)
      inputs.set(target, { name: step.inputName, value })
    } else if (step.action === 'assert_value' || step.action === 'assert_text' || step.action === 'assert_text_exact') {
      const value = String(step.value ?? step.text)
      const related = step.action === 'assert_value' ? inputs.get(target) :
        [...inputs.values()].find(input => input.value === value)
      if (!related || related.value !== value) {
        if (step.action === 'assert_value' && value) return 'sensitive'
        continue
      }
      step.inputName = related.name
    } else continue
    delete step.value
    delete step.text
  }
}

/** A user-requested template copy can skip only the initial navigation, on exactly its original web origin. */
export function reusableShortcut(
  original: ReplayFlowStep[], options: { fromCurrentPage?: boolean; askForValues?: boolean; dateFields?: ShortcutDateField[] },
): ReplayFlowStep[] {
  const steps = validateShortcutTemplate(original)
  if (steps.length > 100 || steps.some(step => shortcutStepIssue(step))) throw new Error('Unsupported or sensitive steps.')
  if (options.askForValues && makeInputs(steps)) throw new Error('Fields cannot be converted safely.')
  // The panel can see step indices but never receives fixed field contents. Apply
  // choices before removing a navigation, and update every linked check together.
  if (options.dateFields !== undefined) {
    if (!Array.isArray(options.dateFields) || options.dateFields.length > steps.length) throw new Error('Invalid date fields.')
    const updates = new Map<string, ShortcutDatePreset | null>()
    for (const { index, datePreset } of options.dateFields) {
      const step = steps[index]
      if (!Number.isSafeInteger(index) || !step?.inputName || !['fill', 'type'].includes(step.action) ||
          updates.has(step.inputName) || (datePreset !== null && !isShortcutDatePreset(datePreset))) {
        throw new Error('Invalid date field.')
      }
      updates.set(step.inputName, datePreset)
    }
    for (const step of steps) {
      if (!step.inputName || !updates.has(step.inputName)) continue
      const preset = updates.get(step.inputName)
      if (preset) step.datePreset = preset
      else delete step.datePreset
    }
  }
  if (options.fromCurrentPage) {
    const first = steps.shift()!
    if (!['navigate', 'goto'].includes(first.action) || !steps.length) throw new Error('No starting page to replace.')
    const origin = new URL(first.url!).origin
    if (!/^https?:/.test(origin) || steps.some(s => s.action === 'navigate' || s.action === 'goto' ||
      (s.expectedOrigin && s.expectedOrigin !== origin))) throw new Error('Expected a single site.')
    for (const step of steps) step.expectedOrigin = origin
  }
  return validateShortcutTemplate(steps)
}

export function shortcutInputNames(steps: readonly Pick<ReplayFlowStep, 'inputName' | 'datePreset'>[]): string[] {
  return Array.from(new Set(steps.flatMap(s => s.inputName && !s.datePreset ? [s.inputName] : [])))
}

/** Validate templates before saving. Substitute whole values only, never commands, selectors or URLs. */
export function bindShortcutInputs(steps: ReplayFlowStep[], values?: Record<string, string>, now = new Date()): ReplayFlowStep[] {
  const rules = new Map<string, ShortcutDatePreset | undefined>()
  return validateWorkflowSteps(steps.map(step => {
    if (step.inputName === undefined) return step
    const { inputName: name, datePreset, ...copy } = step
    if (typeof name !== 'string' || !/^[a-z][\w-]{0,39}$/.test(name) ||
        !['fill', 'type', 'assert_value', 'assert_text', 'assert_text_exact'].includes(step.action) ||
        step.value !== undefined || step.text !== undefined) throw new Error('Invalid shortcut input.')
    if (rules.has(name) && rules.get(name) !== datePreset) throw new Error('Conflicting shortcut input rules: ' + name)
    rules.set(name, datePreset)
    const supplied = values && Object.hasOwn(values, name)
    if (datePreset !== undefined && (!isShortcutDatePreset(datePreset) || supplied || shortcutStepIssue(step) ||
        SENSITIVE_ASSERTION_LABEL.test(step.target ?? step.selector ?? ''))) throw new Error('Invalid shortcut date field: ' + name)
    const value = datePreset ? shortcutDateValue(datePreset, now) : supplied ? values[name] : undefined
    if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw new Error('Missing or invalid shortcut input: ' + name)
    return { ...copy, [step.action === 'type' ? 'text' : 'value']: value }
  }))
}

export function validateShortcutTemplate(steps: ReplayFlowStep[]): ReplayFlowStep[] {
  const placeholders = Object.fromEntries(shortcutInputNames(steps).map(name => [name, 'example']))
  const validated = bindShortcutInputs(steps, placeholders)
  return validated.map((step, i) => {
    if (!steps[i].inputName) return step
    const { value, text, ...copy } = step
    const { inputName, datePreset } = steps[i]
    return { ...copy, inputName, ...(datePreset && { datePreset }) }
  })
}
