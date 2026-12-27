import {
  canPreviewAssertionText, shortcutStepIssue, validateShortcutTemplate, type ExtensionLanguage,
  type ReplayFlowStep, type ShortcutIssue, type ShortcutDatePreset,
} from '@browserpilot/protocol'
import { stepAction } from './flow-copy.js'

export function issueLabel(issue: ShortcutIssue, zh: boolean) {
  return ({
    sensitive: zh ? '含敏感字段，未生成快捷流。' : 'Sensitive fields prevented saving this flow.',
    target: zh ? '有元素无法稳定定位，请让 AI 改用控件名称。' : 'A target could not be identified reliably. Ask AI to use named controls.',
    'multiple-tabs': zh ? '涉及多个标签页，请在同一页完成操作。' : 'Use a single tab for a reusable flow.',
    'manual-step': zh ? '有一步需要你手动操作，无法完整重放。可从手动步骤之后重新开始。'
      : 'A manual step cannot be replayed. Start a new flow after that step.',
    incomplete: zh ? '有操作未确认完成，无法安全保存。' : 'Some actions are unconfirmed. This flow cannot be saved safely.',
    unsupported: zh ? '有操作无法重放，未生成快捷流。' : 'Some actions cannot be replayed. No flow was created.',
  })[issue]
}

const dateNames: Record<ShortcutDatePreset, [string, string]> = {
  today: ['今天', 'Today'], yesterday: ['昨天', 'Yesterday'], tomorrow: ['明天', 'Tomorrow'],
  'week-start': ['本周一', 'This Monday'], 'month-start': ['本月初', 'Start of this month'],
  'previous-month-start': ['上月初', 'Start of last month'], 'previous-month-end': ['上月末', 'End of last month'],
}

export function dateLabel(preset: ShortcutDatePreset, zh: boolean) {
  return dateNames[preset][zh ? 0 : 1]
}

export function inputLabel(name: string, zh: boolean): string {
  const numbered = /^(notes?|title|email|name|phone|message|q)(\d+)$/.exec(name)
  if (numbered) return inputLabel(numbered[1], zh) + ' ' + numbered[2]
  const match = /^(query|date|input)(\d*)$/.exec(name)
  if (!match) {
    const labels: Record<string, [string, string]> = {
      notes: ['备注', 'Notes'], note: ['备注', 'Note'], title: ['标题', 'Title'], email: ['邮箱', 'Email'],
      name: ['名称', 'Name'], phone: ['电话', 'Phone'], message: ['消息', 'Message'], q: ['搜索词', 'Search term'],
      start_date: ['开始日期', 'Start date'], end_date: ['结束日期', 'End date'],
    }
    return Object.hasOwn(labels, name) ? labels[name][zh ? 0 : 1] : name
  }
  const key = match[1]
  const label = key === 'query' ? zh ? '搜索词' : 'Search term' : key === 'date' ? zh ? '日期' : 'Date' : zh ? '输入内容' : 'Text'
  return label + (match[2] ? ' ' + match[2] : '')
}

/** Use site and control labels, never the user's prompt, query string, or form contents. */
export function suggestShortcut(steps: ReplayFlowStep[], lang: ExtensionLanguage, existing: string[]) {
  const zh = lang === 'zh'
  const first = steps.find(s => s.url && s.action === 'navigate')
  let site = ''
  let display = ''
  try {
    const url = new URL(first?.url || steps.find(s => s.expectedOrigin)?.expectedOrigin || '')
    const repo = url.hostname === 'github.com' && /^\/[^/]+\/([\w.-]+)\/?$/.exec(url.pathname)
    site = repo ? repo[1] : url.hostname.replace(/^www\./, '').split('.')[0]
    display = repo ? repo[1] : url.hostname.replace(/^www\./, '')
  } catch { /* Current page only. */ }
  // Numeric hosts produce opaque commands such as /127. Prefer a reusable
  // field or button name, never text entered into a page or the chat prompt.
  if (/^\d+$/.test(site) || site === 'localhost' || site.startsWith('[')) site = ''
  const field = steps.find(s => s.inputName && ['fill', 'type'].includes(s.action))?.inputName
  const search = field === 'query'
  const action = steps.findLast(s => ['click', 'dblclick', 'tap', 'check', 'select_option'].includes(s.action))
  const target = action?.target?.match(/^#([a-z][\w-]{0,30})$/i)?.[1]
  const button = action?.target?.match(/(?:name="|aria-label=")([^"]+)"/)?.[1] ||
    action?.target?.match(/^(?:text|label)=([^\n]+)$/)?.[1]
  const subject = button && canPreviewAssertionText(button) ? button : ''
  const checked = steps.at(-1)?.action.startsWith('assert_')
  let label = ''
  if (search) label = zh ? '搜索' + (site ? ' ' + display : '页面内容') : 'Search ' + (site ? display : 'this site')
  else if (field) {
    const noun = inputLabel(field, zh)
    label = zh ? '填写' + noun : 'Fill ' + noun
  } else if (subject) label = zh ? '点击「' + subject + '」' : 'Click “' + subject + '”'
  else if (action && checked) label = zh ? '点击并核对结果' : 'Click and check the result'
  if (label && checked && (field || subject)) label += zh ? '并核对结果' : ' and check the result'
  if (!label) {
    const verb = first ? zh ? '打开' : 'Open' : zh ? '操作' : 'Use'
    label = display ? verb + ' ' + display : zh ? '当前页快捷流' : 'Current page flow'
  }
  const title = label
  const stem = (search ? 'search' : field) || target
  const base = [site, stem, checked ? 'check' : ''].filter(Boolean).join('-')
    .toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'flow'
  let name = base
  for (let n = 2; existing.includes(name); n++) name = base + '-' + n
  return { title: title.slice(0, 64), name }
}

export function stepLocator(step: ReplayFlowStep) {
  const locator = step.target || step.selector || step.fromTarget
  if (locator && !step.inputName && /^[.#]?[a-z][\w-]{0,59}$/i.test(locator) && canPreviewAssertionText(locator)) return locator
}

function visibleName(locator?: string) {
  const name = locator?.match(/(?:name="|aria-label=")([^"]+)"/)?.[1] ||
    locator?.match(/^(?:text|label|placeholder)=([^\n]+)$/)?.[1]
  return name && canPreviewAssertionText(name) ? name : ''
}

export function stepDescription(step: ReplayFlowStep, lang: ExtensionLanguage): string {
  const zh = lang === 'zh'
  const quote = (value: string) => zh ? '「' + value + '」' : '“' + value + '”'
  let label = stepAction(step.action, lang)
  if (step.url) {
    try {
      const url = new URL(step.url)
      const path = url.pathname === '/' ? '' : url.pathname
      return label + ' · ' + url.host + path + (url.search ? (zh ? '（含参数）' : ' (with query)') : '')
    } catch { return label }
  }
  if (step.inputName) {
    const field = quote(inputLabel(step.inputName, zh))
    if (step.action === 'assert_value') return zh ? '核对' + field + '的内容' : 'Verify the value in ' + field
    if (step.action === 'assert_text') return zh ? '核对文字是否包含' + field : 'Check that the text contains ' + field
    if (step.action === 'assert_text_exact') return zh ? '核对完整文字是否为' + field : 'Match the full text to ' + field
    return label + (zh ? '' : ' ') + field
  }
  const target = visibleName(step.target || step.selector || step.fromTarget)
  if (target && (step.action === 'click' || step.action === 'dblclick')) {
    return (step.action === 'click' ? zh ? '点击' : 'Click ' : zh ? '双击' : 'Double-click ') + quote(target)
  }
  const expected = step.value ?? step.text
  if ((step.action === 'assert_text' || step.action === 'assert_text_exact') && canPreviewAssertionText(expected)) {
    const subject = target ? quote(target) : ''
    if (step.action === 'assert_text_exact') return zh ? '核对' + subject + '完整文字是否为' + quote(expected)
      : 'Check that ' + (subject || 'the text') + ' equals ' + quote(expected)
    return zh ? '核对' + (subject || '文字') + '是否包含' + quote(expected)
      : 'Check that ' + (subject || 'the text') + ' contains ' + quote(expected)
  }
  const detail = target || step.key || (step.ms ? step.ms + ' ms' : '')
  if (detail) label += ' · ' + detail
  if (step.toTarget) {
    const to = visibleName(step.toTarget) || stepLocator({ action: 'drag', target: step.toTarget })
    if (to) label += ' → ' + to
  }
  if (step.action === 'wait' && canPreviewAssertionText(step.text)) label += ' · ' + quote(step.text)
  else if (step.action === 'select_option' && canPreviewAssertionText(step.value)) label += ' · ' + step.value
  return label
}

export function configureInputs(
  steps: ReplayFlowStep[], fixed: Map<string, string>, dates = new Map<string, ShortcutDatePreset>(),
): ReplayFlowStep[] {
  return validateShortcutTemplate(steps.map(step => {
    if (!step.inputName) return step
    const { inputName, datePreset: original, ...rest } = step
    const datePreset = dates.get(inputName)
    if (!fixed.has(inputName)) return { ...rest, inputName, ...(datePreset && { datePreset }) }
    if (datePreset) throw new Error('Conflicting field settings')
    const value = fixed.get(inputName)
    const bound = { ...rest, [step.action === 'type' ? 'text' : 'value']: value }
    if (!value?.trim() || shortcutStepIssue(bound)) throw new Error('invalid')
    return bound
  }))
}
