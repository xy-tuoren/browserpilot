import type { ExtensionLanguage } from '@browserpilot/protocol'

export interface ExtensionMessages {
  statusNative: string
  statusWs: string
  statusPaused: string
  statusOffline: string
  pause: string
  resume: string
  sidePanel: string
  reconnect: string
  themeDark: string
  themeLight: string
  themeTitle: string
  langToggleTitle: string
  settingsTitle: string
  autoAttach: string
  autoAttachTip: string
  highlights: string
  highlightsTip: string
  ghostCursor: string
  ghostCursorTip: string
  groupTabs: string
  groupTabsTip: string
  attachedTabs: string
  detachAll: string
  detach: string
  noAttachedTabs: string
  advancedTitle: string
  blockedDomainsLabel: string
  blockedDomainsPlaceholder: string
  daemonUrlLabel: string
  authTokenLabel: string
  authTokenPlaceholder: string
  save: string
  saved: string
  extIdLabel: string
  copied: string
  // Side panel
  companionTitle: string
  pickElement: string
  tabChat: string
  tabActivity: string
  tabWorkflows: string
  tabErrors: string
  tabNetwork: string
  tabRecord: string
  tabSecurity: string
  // Chat panel
  chatNew: string
  chatSend: string
  chatStop: string
  chatCancelled: string
  chatPlaceholder: string
  chatComposerHint: string
  chatContextLabel: string
  chatBrowserOnly: string
  chatAllowLocal: string
  chatAllowLocalTip: string
  chatPermMenuHeading: string
  chatPermChipBrowser: string
  chatPermChipAsk: string
  chatPermChipAuto: string
  chatPermOptBrowser: string
  chatPermBadgeBrowser: string
  chatPermDescBrowser: string
  chatPermOptAsk: string
  chatPermBadgeAsk: string
  chatPermDescAsk: string
  chatPermOptAuto: string
  chatPermBadgeAuto: string
  chatPermDescAuto: string
  chatOfflineHint: string
  chatAgentsFailed: string
  chatNoAgents: string
  chatNotInstalled: string
  chatWelcomeTitle: string
  chatWelcomeDesc: string
  chatPromptSummarize: string
  chatPromptDebug: string
  chatPromptOrganize: string
  chatRunningTool: string
  chatThinking: string
  chatHistory: string
  chatCurrentConv: string
  chatDeleteConv: string
  chatPinnedChip: string
  chatAttachErrors: string
  chatPermTitle: string
  chatPermAllow: string
  chatPermDeny: string
  chatPermResolved: string
  chatRefreshAgents: string
  // Flows panel (Saved Shortcuts / Recorder)
  wfShortcuts: string
  wfSaved: string
  wfStartRecordingCta: string
  wfSchedules: string
  wfMemory: string
  wfAgents: string
  localAgentsHeading: string
  siteAccessHeading: string
  wfRun: string
  wfRunning: string
  wfRanOk: string
  wfRunFailed: string
  recordFailed: string
  wfTargetMissing: string
  wfUnknown: string
  wfTest: string
  wfTesting: string
  wfAddAgent: string
  wfAgentIdPh: string
  wfAgentNamePh: string
  wfAgentCmdPh: string
  wfAgentArgsPh: string
  wfAgentMissing: string
  wfAgentCustomBadge: string
  wfNoShortcuts: string
  wfNoSchedules: string
  wfNoMemory: string
  wfEnabled: string
  wfPaused: string
  wfAddSchedule: string
  wfSchedNamePh: string
  wfSchedEveryPh: string
  wfSchedPromptPh: string
  wfAutoAgent: string
  wfLastOutput: string
  wfRunsUnit: string
  wfSchedMissing: string
  wfAddMemory: string
  wfMemKeyPh: string
  wfMemValPh: string
  wfMemMissing: string
  wfCurrentSite: string
  saveAsShortcut: string
  shortcutNamePh: string
  shortcutSaved: string
  activeTabsHeading: string
  noTabsShort: string
  activityHeading: string
  waitingCommands: string
  clearActivity: string
  exportFlow: string
  exported: string
  noExportableSteps: string
  errorsHeading: string
  noErrors: string
  networkHeading: string
  noFailedRequests: string
  untitled: string
  tabPrefix: string
  recordStart: string
  recordStop: string
  recordAssert: string
  recordAssertWait: string
  recordClear: string
  recordCopy: string
  recordHeading: string
  recordCodeHeading: string
  recordEmpty: string
  // Security panel
  securityApprovalHeading: string
  approvalOff: string
  approvalHighRisk: string
  approvalStrict: string
  approvalDescOff: string
  approvalDescHighRisk: string
  approvalDescStrict: string
  profileLabelHeading: string
  profileLabelPlaceholder: string
  blockedHeading: string
  allowedHeading: string
  trustedHeading: string
  trustedHint: string
  organizeTabs: string
  organizedTabs: string
  domainInputPlaceholder: string
  addDomain: string
  blockCurrentSite: string
  noDomainsConfigured: string
  allowedDomainsHint: string
}

export const MESSAGES: Record<ExtensionLanguage, ExtensionMessages> = {
  zh: {
    statusNative: '已连接',
    statusWs: 'WS 在线',
    statusPaused: '已暂停',
    statusOffline: '未连接',
    pause: '暂停',
    resume: '恢复',
    sidePanel: '侧边栏',
    reconnect: '重连',
    themeDark: '深色',
    themeLight: '浅色',
    themeTitle: '切换深色 / 浅色外观',
    langToggleTitle: 'Switch to English',
    settingsTitle: '基础设置',
    autoAttach: '自动接管',
    autoAttachTip: 'AI 按需自动连接标签页，无需手动点击',
    highlights: '操作提示',
    highlightsTip: '显示页面光晕边框、控制条与点击高亮',
    ghostCursor: '虚拟光标',
    ghostCursorTip: '显示 AI 移动指针与点击波纹动画',
    groupTabs: '标签分组',
    groupTabsTip: '将受控标签页归入标签组，关闭后自动解组',
    attachedTabs: '受控标签页',
    detachAll: '全部断开',
    detach: '断开',
    noAttachedTabs: '暂无受控标签页，AI 会在需要时自动接管。',
    advancedTitle: '高级设置',
    blockedDomainsLabel: '禁止接管的域名',
    blockedDomainsPlaceholder: '逗号分隔，例如 *.bank.com',
    daemonUrlLabel: '本地服务地址',
    authTokenLabel: '访问令牌（选填）',
    authTokenPlaceholder: '原生模式自动认证，通常留空',
    save: '保存设置',
    saved: '已保存',
    extIdLabel: '扩展 ID',
    copied: '已复制',
    companionTitle: 'BrowserPilot 助手',
    pickElement: '选取元素',
    tabChat: '对话',
    tabActivity: '动态',
    tabWorkflows: '快捷流',
    tabErrors: '报错',
    tabNetwork: '请求',
    tabRecord: '录制',
    tabSecurity: '设置',
    chatNew: '新对话',
    chatSend: '发送',
    chatStop: '停止',
    chatCancelled: '已停止。请核对页面上已执行的操作。',
    chatPlaceholder: '输入指令操作当前网页，输入 / 唤起快捷流',
    chatComposerHint: 'Enter 发送 · Shift+Enter 换行',
    chatContextLabel: '附带当前页',
    chatBrowserOnly: '仅浏览器工具',
    chatAllowLocal: '允许本地工具',
    chatAllowLocalTip: '关闭时仅放行 BrowserPilot 浏览器工具，禁止修改本地文件或运行终端命令',
    chatPermMenuHeading: 'Agent 执行权限',
    chatPermChipBrowser: '仅浏览器',
    chatPermChipAsk: '本地 · 需确认',
    chatPermChipAuto: '完全放行',
    chatPermOptBrowser: '仅浏览器',
    chatPermBadgeBrowser: '沙箱',
    chatPermDescBrowser: '仅操作网页，禁止读写本地文件与命令',
    chatPermOptAsk: '本地工具',
    chatPermBadgeAsk: '需确认',
    chatPermDescAsk: '允许本地读写，敏感操作在对话内确认',
    chatPermOptAuto: '完全放行',
    chatPermBadgeAuto: 'Auto',
    chatPermDescAuto: '自动执行本地文件与命令，免手动确认',
    chatOfflineHint: '尚未连接本地桥接。首次使用请在终端运行：npm i -g browserpilot-cdp && browserpilot setup',
    chatAgentsFailed: '未能读取 Agent 列表。可以刷新重试，或直接使用快捷流。',
    chatNoAgents: '未检测到本地 Agent。你仍可录制和运行快捷流，或在设置中添加 Agent 开始对话。',
    chatNotInstalled: '未安装',
    chatWelcomeTitle: '让 Agent 处理当前页面',
    chatWelcomeDesc: '选择一个任务，或在下方输入你想做的事。',
    chatPromptSummarize: '总结当前页面核心内容',
    chatPromptDebug: '检查当前页报错与失败请求',
    chatPromptOrganize: '按主题整理当前所有标签页',
    chatRunningTool: '执行中…',
    chatThinking: '思考过程',
    chatHistory: '历史对话',
    chatCurrentConv: '当前新对话',
    chatDeleteConv: '删除当前对话',
    chatPinnedChip: '已选元素',
    chatAttachErrors: '附带报错',
    chatPermTitle: '需要你的授权确认',
    chatPermAllow: '允许',
    chatPermDeny: '拒绝',
    chatPermResolved: '已处理',
    chatRefreshAgents: '刷新本地 Agent 列表',
    wfShortcuts: '快捷流',
    wfSaved: '已保存',
    wfStartRecordingCta: '去录制新快捷流',
    wfSchedules: '定时任务',
    wfMemory: '站点记忆',
    wfAgents: 'Agent',
    localAgentsHeading: '本地与自定义 Agent',
    siteAccessHeading: '站点访问控制',
    wfRun: '运行',
    wfRunning: '运行中…',
    wfRanOk: '已完成',
    wfRunFailed: '快捷流运行失败',
    recordFailed: '录制操作未确认。请切回允许录制的网页，检查录制状态后再试。',
    wfTargetMissing: '无法确认目标页面。请检查浏览器连接，并切回要操作的标签页。',
    wfUnknown: '未收到完整的运行结果。请先检查页面，再决定是否重试。',
    wfTest: '测试',
    wfTesting: '测试中…',
    wfAddAgent: '添加自定义本地 CLI Agent',
    wfAgentIdPh: 'ID，如 my-agent',
    wfAgentNamePh: '名称（选填）',
    wfAgentCmdPh: '可执行命令或绝对路径，如 /usr/local/bin/my-cli',
    wfAgentArgsPh: '参数（选填，支持 {{prompt}}，如 run --json {{prompt}}）',
    wfAgentMissing: '请填写 Agent ID 和可执行命令',
    wfAgentCustomBadge: '自定义',
    wfNoShortcuts: '录制一次操作，以后就能在这里重复运行。',
    wfNoSchedules: '暂无定时任务，可在下方直接创建定时 AI Agent 巡检任务。',
    wfNoMemory: '暂无本地站点记忆（100% 存储在 ~/.browserpilot/memory.json）。',
    wfEnabled: '已启用',
    wfPaused: '已暂停',
    wfAddSchedule: '新建定时 Agent 任务',
    wfSchedNamePh: '任务名，如 daily-news',
    wfSchedEveryPh: '间隔，如 1h / 30m',
    wfSchedPromptPh: '定时指令，如 打开首页并检查是否有新公告',
    wfAutoAgent: '自动选择 Agent',
    wfLastOutput: '最近运行结果',
    wfRunsUnit: '次',
    wfSchedMissing: '请填写任务名和定时指令',
    wfAddMemory: '为当前站点添加记忆',
    wfMemKeyPh: '键名，如 preferred_filter',
    wfMemValPh: '值，如 仅看未读',
    wfMemMissing: '请填写键名和值（且需打开普通网页）',
    wfCurrentSite: '当前站点',
    saveAsShortcut: '存为快捷流',
    shortcutNamePh: '名称，如 daily-login',
    shortcutSaved: '已存为快捷流',
    activeTabsHeading: '当前受控标签页',
    noTabsShort: '暂无受控标签页',
    activityHeading: '浏览器操作',
    waitingCommands: '操作记录会显示在这里。',
    clearActivity: '清空',
    exportFlow: '导出 flow.json',
    exported: '已导出',
    noExportableSteps: '暂无可导出的操作步骤',
    errorsHeading: '控制台报错与异常',
    noErrors: '暂无控制台报错',
    networkHeading: '失败的网络请求（4xx / 5xx / 被拦截）',
    noFailedRequests: '暂无失败请求',
    untitled: '未命名标签页',
    tabPrefix: '标签页 #',
    recordStart: '开始录制',
    recordStop: '停止录制',
    recordAssert: '+ 断言',
    recordAssertWait: '请点击元素…',
    recordClear: '清空',
    recordCopy: '复制代码',
    recordHeading: '已录制步骤',
    recordCodeHeading: '生成代码',
    recordEmpty: '点击「开始录制」，在当前标签页操作即可实时生成回放代码。',
    securityApprovalHeading: '高危操作二次确认',
    approvalOff: '关闭',
    approvalHighRisk: '仅高危',
    approvalStrict: '严格',
    approvalDescOff: '自动执行所有操作，不弹出页面内审批卡片。',
    approvalDescHighRisk: '涉及付款、转账、删除、提交发布或银行/支付域名时，页面内弹窗确认后再执行。',
    approvalDescStrict: '所有点击、填写、拖拽、提交等写入类操作均需页面内点击确认。',
    profileLabelHeading: '浏览器资料标签（多浏览器路由用）',
    profileLabelPlaceholder: '例如：Work / Personal（可用 --profile 指定）',
    blockedHeading: '禁止接管域名（黑名单）',
    allowedHeading: '仅允许域名（白名单）',
    trustedHeading: '已信任站点（免二次审批）',
    trustedHint: '在页面确认卡片点击「信任本站」后会自动加入此列表，可随时移除。',
    organizeTabs: '整理标签',
    organizedTabs: '已整理',
    domainInputPlaceholder: '例如 *.bank.com 或 example.com',
    addDomain: '添加',
    blockCurrentSite: '禁止当前站点',
    noDomainsConfigured: '暂未配置规则',
    allowedDomainsHint: '留空表示允许所有非黑名单网站；填写后仅允许访问列表中的域名。',
  },
  en: {
    statusNative: 'Connected',
    statusWs: 'WS Live',
    statusPaused: 'Paused',
    statusOffline: 'Offline',
    pause: 'Pause',
    resume: 'Resume',
    sidePanel: 'Side Panel',
    reconnect: 'Reconnect',
    themeDark: 'Dark',
    themeLight: 'Light',
    themeTitle: 'Switch Dark / Light Theme',
    langToggleTitle: '切换为简体中文',
    settingsTitle: 'Settings',
    autoAttach: 'Auto-Attach',
    autoAttachTip: 'Attach tabs on demand with zero manual clicks',
    highlights: 'Visual Cues',
    highlightsTip: 'Show page glow border, control pill & click highlights',
    ghostCursor: 'Ghost Cursor',
    ghostCursorTip: 'Show animated pointer & click ripples',
    groupTabs: 'Tab Groups',
    groupTabsTip: 'Group controlled tabs and auto-ungroup on close/detach',
    attachedTabs: 'Active Tabs',
    detachAll: 'Detach All',
    detach: 'Detach',
    noAttachedTabs: 'No active tabs — AI attaches automatically on demand.',
    advancedTitle: 'Advanced',
    blockedDomainsLabel: 'Blocked Domains',
    blockedDomainsPlaceholder: 'Comma-separated, e.g. *.bank.com',
    daemonUrlLabel: 'Daemon URL',
    authTokenLabel: 'Auth Token (optional)',
    authTokenPlaceholder: 'Auto via Native Messaging',
    save: 'Save',
    saved: 'Saved',
    extIdLabel: 'Extension ID',
    copied: 'Copied',
    companionTitle: 'BrowserPilot Companion',
    pickElement: 'Pick Element',
    tabChat: 'Chat',
    tabActivity: 'Activity',
    tabWorkflows: 'Flows',
    tabErrors: 'Errors',
    tabNetwork: 'Net',
    tabRecord: 'Record',
    tabSecurity: 'Settings',
    chatNew: 'New',
    chatSend: 'Send',
    chatStop: 'Stop',
    chatCancelled: 'Stopped. Check the page for actions already performed.',
    chatPlaceholder: 'Ask agent to act on this page, or type / for shortcuts',
    chatComposerHint: 'Enter to send · Shift+Enter newline',
    chatContextLabel: 'Page Context',
    chatBrowserOnly: 'Browser Only',
    chatAllowLocal: 'Local Tools',
    chatAllowLocalTip: 'When off, only BrowserPilot browser tools are permitted; local file/shell tools stay blocked.',
    chatPermMenuHeading: 'Agent Permissions',
    chatPermChipBrowser: 'Browser Only',
    chatPermChipAsk: 'Local · Ask',
    chatPermChipAuto: 'Full Auto',
    chatPermOptBrowser: 'Browser Only',
    chatPermBadgeBrowser: 'Safe',
    chatPermDescBrowser: 'Web actions only; local files & shell blocked',
    chatPermOptAsk: 'Local Tools',
    chatPermBadgeAsk: 'Ask',
    chatPermDescAsk: 'Local access with in-chat approval prompts',
    chatPermOptAuto: 'Full Access',
    chatPermBadgeAuto: 'Auto',
    chatPermDescAuto: 'Auto-approve local files & shell commands',
    chatOfflineHint: 'Local bridge not connected. First time? Run: npm i -g browserpilot-cdp && browserpilot setup',
    chatAgentsFailed: 'Could not load local agents. Refresh to retry or continue with flows.',
    chatNoAgents: 'No local agent found. You can still record and run flows. Add an agent in Settings to chat.',
    chatNotInstalled: 'not installed',
    chatWelcomeTitle: 'Ask about this page',
    chatWelcomeDesc: 'Pick a task or type a request below.',
    chatPromptSummarize: 'Summarize this page',
    chatPromptDebug: 'Inspect console errors & failed requests',
    chatPromptOrganize: 'Organize open tabs by topic',
    chatRunningTool: 'Running…',
    chatThinking: 'Thinking',
    chatHistory: 'History',
    chatCurrentConv: 'New conversation',
    chatDeleteConv: 'Delete conversation',
    chatPinnedChip: 'Pinned',
    chatAttachErrors: 'Attach Errors',
    chatPermTitle: 'Permission Requested',
    chatPermAllow: 'Allow',
    chatPermDeny: 'Deny',
    chatPermResolved: 'Resolved',
    chatRefreshAgents: 'Refresh detected local agents',
    wfShortcuts: 'Shortcuts',
    wfSaved: 'Saved',
    wfStartRecordingCta: 'Record New Flow',
    wfSchedules: 'Schedules',
    wfMemory: 'Memory',
    wfAgents: 'Agents',
    localAgentsHeading: 'Local & Custom Agents',
    siteAccessHeading: 'Site Access Rules',
    wfRun: 'Run',
    wfRunning: 'Running…',
    wfRanOk: 'Done',
    wfRunFailed: 'Shortcut failed',
    recordFailed: 'Recording was not confirmed. Return to an allowed page and check the recording state before retrying.',
    wfTargetMissing: 'Cannot confirm the target page. Check the browser connection and select the intended tab.',
    wfUnknown: 'The result was not received. Check the page before retrying.',
    wfTest: 'Test',
    wfTesting: 'Testing…',
    wfAddAgent: 'Add Custom Local CLI Agent',
    wfAgentIdPh: 'ID, e.g. my-agent',
    wfAgentNamePh: 'Display name (optional)',
    wfAgentCmdPh: 'Executable or path, e.g. /usr/local/bin/my-cli',
    wfAgentArgsPh: 'Args (optional, supports {{prompt}}, e.g. run {{prompt}})',
    wfAgentMissing: 'Please enter both Agent ID and executable command',
    wfAgentCustomBadge: 'Custom',
    wfNoShortcuts: 'Record a task once and run it again from here.',
    wfNoSchedules: 'No recurring tasks yet. Create a scheduled AI agent task below.',
    wfNoMemory: 'No site memories yet (stored locally in ~/.browserpilot/memory.json).',
    wfEnabled: 'Active',
    wfPaused: 'Paused',
    wfAddSchedule: 'Add Scheduled Agent Task',
    wfSchedNamePh: 'Name, e.g. daily-check',
    wfSchedEveryPh: 'Interval, e.g. 1h / 30m',
    wfSchedPromptPh: 'Prompt for the agent to run automatically…',
    wfAutoAgent: 'Auto-select Agent',
    wfLastOutput: 'Last Run Output',
    wfRunsUnit: 'runs',
    wfSchedMissing: 'Please enter both task name and prompt',
    wfAddMemory: 'Add Memory for Current Site',
    wfMemKeyPh: 'Key, e.g. preferred_view',
    wfMemValPh: 'Value, e.g. compact',
    wfMemMissing: 'Enter key & value on an active web page',
    wfCurrentSite: 'Current Site',
    saveAsShortcut: 'Save /shortcut',
    shortcutNamePh: 'Name, e.g. daily-login',
    shortcutSaved: 'Saved shortcut',
    activeTabsHeading: 'Active Controlled Tabs',
    noTabsShort: 'No tabs attached yet.',
    activityHeading: 'Browser actions',
    waitingCommands: 'Browser actions will appear here.',
    clearActivity: 'Clear',
    exportFlow: 'Export flow.json',
    exported: 'Exported',
    noExportableSteps: 'No replayable steps yet',
    errorsHeading: 'Console Errors & Exceptions',
    noErrors: 'No console errors captured.',
    networkHeading: 'Failed Network Requests (4xx / 5xx / Blocked)',
    noFailedRequests: 'No failed requests captured.',
    untitled: 'Untitled',
    tabPrefix: 'Tab #',
    recordStart: 'Record',
    recordStop: 'Stop',
    recordAssert: '+ Assert',
    recordAssertWait: 'Click element…',
    recordClear: 'Clear',
    recordCopy: 'Copy Code',
    recordHeading: 'Recorded Steps',
    recordCodeHeading: 'Generated Code',
    recordEmpty: 'Click "Record" and interact with the active tab to generate code live.',
    securityApprovalHeading: 'Action Risk Confirmation',
    approvalOff: 'Off',
    approvalHighRisk: 'High-Risk',
    approvalStrict: 'Strict',
    approvalDescOff: 'Execute actions automatically without in-page approval prompts.',
    approvalDescHighRisk: 'Prompt in-page approval for payments, deletes, publishes, and sensitive domains.',
    approvalDescStrict: 'Require in-page confirmation before every write or click action.',
    profileLabelHeading: 'Browser Profile Label (Multi-Browser Routing)',
    profileLabelPlaceholder: 'e.g. Work / Personal (target with --profile)',
    blockedHeading: 'Blocked Domains (Blocklist)',
    allowedHeading: 'Allowed Domains (Allowlist)',
    trustedHeading: 'Trusted Sites (Skip Approval)',
    trustedHint: 'Sites added via "Trust This Site" on approval cards appear here and can be revoked anytime.',
    organizeTabs: 'Organize Tabs',
    organizedTabs: 'Organized',
    domainInputPlaceholder: 'e.g. *.bank.com or example.com',
    addDomain: 'Add',
    blockCurrentSite: 'Block Current Site',
    noDomainsConfigured: 'No rules configured',
    allowedDomainsHint: 'Leave empty to allow all non-blocked sites; add domains to restrict access exclusively.',
  },
}

export function detectDefaultExtensionLanguage(uiLangOverride?: string): ExtensionLanguage {
  try {
    const raw =
      uiLangOverride !== undefined
        ? uiLangOverride
        : typeof chrome !== 'undefined' && typeof chrome.i18n?.getUILanguage === 'function'
          ? chrome.i18n.getUILanguage()
          : typeof navigator !== 'undefined' && typeof navigator.language === 'string'
            ? navigator.language
            : ''
    if (raw.trim().toLowerCase().startsWith('zh')) return 'zh'
    if (raw.trim()) return 'en'
  } catch {}
  return 'en'
}

export function resolveLang(lang?: ExtensionLanguage): ExtensionLanguage {
  if (lang === 'en' || lang === 'zh') return lang
  return detectDefaultExtensionLanguage()
}
