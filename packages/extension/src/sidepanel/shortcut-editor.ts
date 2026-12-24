import {
  canPreviewAssertionText, shortcutStepIssue, validateShortcutTemplate, type ExtensionLanguage,
  type ReplayFlowStep, type ShortcutIssue,
} from '@browserpilot/protocol'
import { actionLabel } from './flow-copy.js'

export function issueLabel(issue: ShortcutIssue, zh: boolean) {
  return ({
    sensitive: zh ? '含敏感字段，未生成快捷流。' : 'Sensitive fields prevented saving this flow.',
    target: zh ? '有元素无法稳定定位，请让 AI 改用控件名称。' : 'A target could not be identified reliably. Ask AI to use named controls.',
    'multiple-tabs': zh ? '涉及多个标签页，请在同一页完成操作。' : 'Use a single tab for a reusable flow.',
    incomplete: zh ? '有操作未确认完成，无法安全保存。' : 'Some actions are unconfirmed. This flow cannot be saved safely.',
    unsupported: zh ? '有操作无法重放，未生成快捷流。' : 'Some actions cannot be replayed. No flow was created.',
  })[issue]
}

export function inputLabel(name: string, zh: boolean): string {
  const match = /^(query|date|input)(\d*)$/.exec(name)
  if (!match) {
    const labels: Record<string, [string, string]> = {
      notes: ['备注', 'Notes'], note: ['备注', 'Note'], title: ['标题', 'Title'], email: ['邮箱', 'Email'],
      name: ['名称', 'Name'], phone: ['电话', 'Phone'], message: ['消息', 'Message'], q: ['搜索词', 'Search term'],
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

export function stepDescription(step: ReplayFlowStep, lang: ExtensionLanguage): string {
  const zh = lang === 'zh'
  let label = actionLabel(step.action, lang)
  if (step.url) {
    try {
      const url = new URL(step.url)
      const path = url.pathname === '/' ? '' : url.pathname
      return label + ' · ' + url.host + path + (url.search ? (zh ? '（含参数）' : ' (with query)') : '')
    } catch { return label + ' · ' + step.url.split(/[?#]/)[0] }
  }
  const locator = step.target || step.selector || step.fromTarget || ''
  const target = locator.match(/(?:name="|aria-label=")([^"]+)"/)?.[1] ||
    locator.replace(/^(label|text|placeholder|testid)=/, '')
  const detail = (step.inputName ? '' : target) || step.key || (step.ms ? step.ms + ' ms' : '')
  if (detail) label += ' · ' + detail
  if (step.toTarget) label += ' → ' + step.toTarget
  if (step.inputName) label += ' · ' + inputLabel(step.inputName, zh)
  else if (step.action === 'assert_text' && canPreviewAssertionText(step.value)) label += ' · “' + step.value + '”'
  else if (step.action === 'wait' && canPreviewAssertionText(step.text)) label += ' · “' + step.text + '”'
  else if (step.action === 'select_option' && canPreviewAssertionText(step.value)) label += ' · ' + step.value
  return label
}

export function configureInputs(steps: ReplayFlowStep[], fixed: Map<string, string>): ReplayFlowStep[] {
  return validateShortcutTemplate(steps.map(step => {
    if (!step.inputName || !fixed.has(step.inputName)) return step
    const { inputName, ...rest } = step
    const value = fixed.get(inputName)
    const bound = { ...rest, [step.action === 'type' ? 'text' : 'value']: value }
    if (!value?.trim() || shortcutStepIssue(bound)) throw new Error('invalid')
    return bound
  }))
}
