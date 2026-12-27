import type { ExtensionLanguage, ShortcutAction, ShortcutFailure, TaskSummary } from '@browserpilot/protocol'
import { MESSAGES } from '../i18n.js'
import type { FlowPreview, PanelRun } from './flow-model.js'

type LocalizedLabel = [string, string]
const actionLabels: Record<ShortcutAction, LocalizedLabel> & Record<string, LocalizedLabel> = {
  open_tab: ['打开标签页', 'Open tab'], select_tab: ['切换标签页', 'Select tab'], close_tab: ['关闭标签页', 'Close tab'],
  'tabs.create': ['新建标签页', 'Create tab'], 'tab.attach': ['连接标签页', 'Attach to tab'],
  'tab.detach': ['断开标签页', 'Detach tab'], 'tab.detached': ['标签页已断开', 'Tab detached'],
  'bridge.connect': ['连接本地服务', 'Connect to daemon'], 'bridge.ready': ['浏览器已就绪', 'Browser ready'],
  snapshot: ['读取页面', 'Read page'], screenshot: ['截取页面', 'Take screenshot'],
  shortcuts: ['运行快捷流', 'Run flow'], evaluate: ['执行页面脚本', 'Evaluate script'],
  chat: ['对话任务', 'Chat task'], recheck: ['复查快捷流', 'Recheck flow'],
  markdown: ['读取正文', 'Read article'], clean_html: ['读取网页结构', 'Read page structure'],
  'Page.navigate': ['打开页面', 'Open page'], batch: ['执行一组操作', 'Run actions'],
  'element.picked': ['选取元素', 'Pick element'], 'element.pin': ['固定元素', 'Pin element'],
  fill_form: ['填写表单', 'Fill form'], network: ['检查网络请求', 'Inspect requests'],
  bookmarks: ['处理书签', 'Manage bookmarks'], exec: ['运行脚本', 'Run script'],
  handoff: ['手动操作', 'Manual step'], console: ['读取控制台', 'Read console'],
  handoff_choice: ['选择偏好', 'Choose a preference'],
  tabs: ['查看标签页', 'List tabs'], read: ['读取页面', 'Read page'], find: ['查找内容', 'Find content'],
  'codegen.start': ['开始录制', 'Start recording'], 'codegen.stop': ['停止录制', 'Stop recording'],
  navigate: ['打开页面', 'Open page'], goto: ['打开页面', 'Open page'],
  click: ['单击', 'Click'], dblclick: ['双击', 'Double-click'],
  check: ['勾选', 'Check'], uncheck: ['取消勾选', 'Uncheck'],
  fill: ['填写', 'Fill'], type: ['输入', 'Type'], select_option: ['选择选项', 'Select option'],
  press_key: ['按键', 'Press key'], hover: ['悬停', 'Hover'], scroll: ['滚动', 'Scroll'],
  drag: ['拖动', 'Drag'], tap: ['轻触', 'Tap'], swipe: ['滑动', 'Swipe'], wait: ['等待', 'Wait'],
  assert_visible: ['检查可见性', 'Check visibility'], assert_text: ['核对文字', 'Check text'],
  assert_text_exact: ['核对完整文字', 'Verify exact text'],
  assert_value: ['核对表单值', 'Check field value'], script: ['运行脚本', 'Run script'],
}

export function actionLabel(action: string, lang: ExtensionLanguage): string {
  if (!Object.hasOwn(actionLabels, action)) return action
  return actionLabels[action][lang === 'zh' ? 0 : 1]
}

/** Describe what a saved step checks without guessing the meaning of a CSS id. */
export function stepAction(action: string, lang: ExtensionLanguage) {
  const zh = lang === 'zh'
  switch (action) {
    case 'click': return zh ? '点击页面元素' : 'Click the element'
    case 'dblclick': return zh ? '双击页面元素' : 'Double-click the element'
    case 'assert_visible': return zh ? '检查元素是否可见' : 'Check that the element is visible'
    case 'assert_text': return zh ? '检查是否包含指定文字' : 'Check for the expected text'
    case 'assert_value': return zh ? '核对输入内容' : 'Verify the input value'
    default: return actionLabel(action, lang)
  }
}

export function flowTitle(flow: FlowPreview, lang: ExtensionLanguage): string {
  if (flow.demo) return lang === 'zh' ? '核对待处理订单' : 'Verify pending orders'
  if (flow.description) return flow.description
  if (!/^\d+$/.test(flow.name)) return '/' + flow.name
  const actions = flow.steps.map(s => s.action)
  const primary = actions.find(action => !['navigate', 'goto', 'wait', 'hover', 'scroll'].includes(action)) ?? actions[0]
  const check = actions.at(-1)
  const label = actionLabel(primary, lang)
  return check && check !== primary && check.startsWith('assert_')
    ? label + (lang === 'zh' ? '并' : ' · ') + actionLabel(check, lang) : label
}

export function stepSummary(flow: FlowPreview, index: number, lang: ExtensionLanguage, originalIndex?: number) {
  const step = flow.steps[index]
  const action = stepLabel(flow, index, lang, originalIndex)
  if (flow.demo || !step.detail) return action
  if (step.action === 'wait' && !/^\d+ ms$/.test(step.detail)) {
    return lang === 'zh' ? '等待页面元素出现' : 'Wait for a page element'
  }
  if (step.action === 'navigate' || step.action === 'goto') return action + ' · ' + step.detail
  return action
}

const demoSteps = [
  ['筛选待处理订单', 'Filter pending orders'],
  ['核对列表数量', 'Check the list count'],
  ['核对右上角标', 'Check the badge'],
]

export function stepLabel(flow: FlowPreview, index: number, lang: ExtensionLanguage, originalIndex = index): string {
  if (flow.demo) return demoSteps[originalIndex][lang === 'zh' ? 0 : 1]
  return stepAction(flow.steps[index].action, lang)
}

const statuses: Record<PanelRun['status'], [string, string]> = {
  starting: ['正在连接', 'Connecting'], running: ['运行中', 'Running'],
  pausing: ['正在暂停', 'Pausing'], paused: ['已接管', 'In your hands'],
  stopping: ['正在停止', 'Stopping'], stopped: ['已停止', 'Stopped'],
  done: ['已完成', 'Done'], failed: ['未通过', 'Failed'], unknown: ['结果未知', 'Unconfirmed'],
}

export function runStatus(run: PanelRun, lang: ExtensionLanguage): string {
  if (run.status === 'done' && run.recheckIndex !== undefined) return lang === 'zh' ? '复查通过' : 'Recheck passed'
  return statuses[run.status][lang === 'zh' ? 0 : 1]
}

const reasons: Record<ShortcutFailure, [string, string]> = {
  assertion: ['页面未满足检查条件。请核对目标元素和预期内容。', 'The check did not pass. Review the element and the expected result.'],
  readonly: ['输入框处于只读状态。请先切换到编辑模式，再确认是否重跑。', 'This field was read-only. Switch to edit mode before trying again.'],
  disabled: ['目标控件已禁用。请检查必填项或等待页面处理完成。', 'The control was disabled. Check required fields or wait for the page to finish.'],
  occluded: ['目标被遮挡。请先关闭挡住它的浮层或弹窗。', 'The target was covered. Dismiss the overlapping panel or dialog.'],
  unstable: ['目标仍在移动。请等页面稳定后再操作。', 'The target was still moving. Wait for the page to settle.'],
  frame_transform: ['无法安全定位变形后的子页面。请先恢复普通视图。', 'Restore a flat view of the embedded page before targeting it.'],
  'not-interactive': ['目标暂时无法交互。请确认元素仍在页面上，并滚动到可操作的位置。', 'The target was not interactive. Check that it is still on the page and in view.'],
  timeout: ['等待超时。请检查页面是否加载完毕，目标元素是否出现。', 'Timed out. Check that the page loaded and the target appeared.'],
  target: ['目标页面已变化或断开。请返回列表，重新确认页面。', 'The target changed or disconnected. Return to the list and check the page.'],
  blocked: ['操作被拦截。请检查页面授权和站点规则。', 'Action blocked. Review the page permissions and site rules.'],
  invalid: ['无法加载这个快捷流。请刷新列表，检查保存的步骤。', 'Could not load this flow. Refresh the list and review the saved steps.'],
  changed: ['保存的步骤已改变。请返回列表，重新检查后再运行。', 'The saved flow changed. Return to the list and review its steps.'],
  step: ['操作未能完成。请检查目标页面和当前步骤。', 'The action failed. Check the target page and this step.'],
}

const checkCurrentPage: LocalizedLabel = [
  '页面或目标已变化。请先查看当前网页，重新定位后再操作。',
  'The page or target changed. Inspect the current page and locate the control again.',
]
const inspectBeforeRepeating: LocalizedLabel = [
  '请先在网页上核对结果。如果操作已经生效，请勿重复提交。',
  'Check the result on the page first. If the action took effect, avoid submitting again.',
]

/** Only known reason codes reach the view. Never display raw tool errors here. */
const outcomes: Record<NonNullable<TaskSummary['outcome']>, [LocalizedLabel, LocalizedLabel?]> = {
  verified: [['已核对', 'Verified']],
  approval_denied: [['已拒绝', 'Denied']],
  approval_expired: [['确认超时', 'Expired']],
  approval_cancelled: [['确认取消', 'Cancelled']],
  approval_changed: [['目标已变', 'Target changed'], checkCurrentPage],
  handoff_cancelled: [['已取消', 'Cancelled']],
  handoff_changed: [['页面已变', 'Page changed'], checkCurrentPage],
  handoff_expired: [['等待超时', 'Timed out'], inspectBeforeRepeating],
  user_input_pending: [['未执行', 'Blocked'], ['当时正在等待手动操作或确认。请先核对网页状态。', 'A step was waiting for you. Check the page before continuing.']],
  tab_busy: [['页面占用', 'Tab busy'], ['请等当前操作完成，再核对网页状态。', 'Wait for the current action to finish and check the page.']],
  mismatch: [['结果不符', 'Mismatch'], ['网页结果与预期不一致。确认页面更新后，请只复查这一步，避免重复提交。',
    'The result differs from the expected value. When the page updates, recheck just this step to avoid submitting twice.']],
  'not-visible': [['目标不可见', 'Not visible'], ['请确认内容已加载，目标所在的区域已经展开。', 'Check that the content has loaded and expand the target section.']],
  unreadable: [['无法核对', 'Unreadable'], ['请查看当前控件并核对检查条件。', 'Inspect the current control and review the check.']],
  stale_ref: [['目标已过期', 'Stale target'], checkCurrentPage],
  page_changed: [['页面已变', 'Page changed'], checkCurrentPage],
  detached: [['目标已移除', 'Detached'], checkCurrentPage],
  frame_transform: [['无法定位', 'Position unknown'], reasons.frame_transform],
  occluded: [['目标被遮挡', 'Covered'], reasons.occluded],
  disabled: [['控件已禁用', 'Disabled'], reasons.disabled],
  readonly: [['只读', 'Read-only'], reasons.readonly],
  ambiguous: [['匹配到多个', 'Multiple matches'], ['请指定所在区域或控件名称，缩小查找范围。', 'Narrow the search to a specific section or control.']],
  timeout: [['等待超时', 'Timed out'], inspectBeforeRepeating],
  offscreen: [['视口之外', 'Offscreen'], reasons['not-interactive']],
  animating: [['目标在移动', 'Moving'], reasons.unstable],
}

export function summaryOutcome(item: TaskSummary, lang: ExtensionLanguage) {
  const index = lang === 'zh' ? 0 : 1
  if (item.status === 'unknown') return { hint: inspectBeforeRepeating[index] }
  const detail = item.outcome && outcomes[item.outcome]
  return { label: detail?.[0]?.[index], hint: detail?.[1]?.[index] }
}

export function demoRepairHint(run: PanelRun, lang: ExtensionLanguage): string {
  if (!run.flow.demo || run.reason !== 'assertion' || (run.recheckIndex ?? run.completed) !== 2 ||
      run.diagnostic?.problem !== 'mismatch') return ''
  const fix = run.flow.demo.language === 'zh' ? '修正角标' : 'Fix badge'
  return lang === 'zh' ? '在示例页点击“' + fix + '”，再仅复查本步。'
    : 'Click “' + fix + '” on the demo page, then recheck this step.'
}

export function runMessage(run: PanelRun, lang: ExtensionLanguage, includeStep = true): string {
  const zh = lang === 'zh'
  if (run.status === 'unknown') return MESSAGES[lang].wfUnknown
  if (run.status === 'failed') {
    const reason = reasons[run.reason ?? 'step'] ?? reasons.step
    const index = (run.recheckIndex ?? run.completed) + 1
    const prefix = includeStep && run.runId ? (zh ? '第 ' + index + ' 步 · ' : 'Step ' + index + ' · ') : ''
    const check = run.diagnostic
    if (check?.problem === 'not-visible') {
      return prefix + (zh ? '没有看到目标元素。检查筛选条件或等待页面加载后再复查。' : 'Target not visible. Check filters or wait for the page to load.')
    }
    if (check?.problem === 'unreadable') {
      return prefix + (zh ? '无法读取目标。请检查页面和定位方式。' : 'Could not read the target. Check the page and locator.')
    }
    if (check?.kind === 'value') {
      return prefix + (zh ? '表单值不匹配。已隐藏具体内容，请在页面上核对。' : 'Field value did not match. Values are hidden. Check the field on the page.')
    }
    if (check?.kind === 'text' && check.problem === 'mismatch') {
      return prefix + (check.actual === undefined
        ? (zh ? '文字不匹配。内容未展示，请在页面上核对。' : 'Text did not match. Preview hidden. Check the page.')
        : (zh ? '文字不匹配' : 'Text did not match'))
    }
    return prefix + reason[zh ? 0 : 1]
  }
  if (run.status === 'pausing' || run.status === 'stopping') {
    return zh ? '正在等当前步骤结束。后续步骤不会启动。' : 'Waiting for this step to finish. Later steps are on hold.'
  }
  if (run.status === 'paused') return zh ? '可手动操作页面。继续后从第 ' + (run.completed + 1) + ' 步开始。'
    : 'You can edit the page now. Resume starts at step ' + (run.completed + 1) + '.'
  if (run.status === 'stopped') return zh ? '已保留完成的操作，其余步骤未执行。' : 'Completed actions are kept. Remaining steps were skipped.'
  if (run.flow.demo && run.recheckIndex === undefined && run.status === 'done') {
    const simulate = run.flow.demo.language === 'zh' ? '模拟角标出错' : 'Simulate mismatch'
    return zh ? '两处都是 3 笔。试试在示例页点击“' + simulate + '”，再选择“重新运行”。'
      : 'Both counts show 3 orders. Click “' + simulate + '” on the demo page, then “Run again” to try a failed check.'
  }
  if (run.recheckIndex !== undefined && run.status === 'done') {
    const index = run.recheckIndex + 1
    return zh ? '仅复查第 ' + index + ' 步，检查已通过。其他步骤未执行。'
      : 'Rechecked step ' + index + ' only. It passed. No other steps ran.'
  }
  return ''
}
