import type { ExtensionLanguage } from '@browserpilot/protocol'

export interface ExtensionMessages {
  statusNative: string
  statusWs: string
  statusPaused: string
  statusOffline: string
  statusConnecting: string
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
  autoRelease: string
  autoReleaseTip: string
  highlights: string
  highlightsTip: string
  ghostCursor: string
  ghostCursorTip: string
  groupTabs: string
  groupModes: Record<'off' | 'new' | 'control', { label: string; hint: string }>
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
  chatPermScope: string
  chatPermTemporary: string
  chatPermSaveFailed: string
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
  allowedDomainsHint: string
}

export const MESSAGES: Record<ExtensionLanguage, ExtensionMessages> = {
  zh: {
    statusNative: '已连接',
    statusWs: 'WS 在线',
    statusPaused: '已暂停',
    statusOffline: '未连接',
    statusConnecting: '连接中',
    pause: '全部暂停',
    resume: '全部恢复',
    sidePanel: '打开侧栏',
    reconnect: '重连',
    themeDark: '深色',
    themeLight: '浅色',
    themeTitle: '切换深色 / 浅色外观',
    langToggleTitle: 'Switch to English',
    settingsTitle: '基础设置',
    autoAttach: '按需接管网页',
    autoAttachTip: 'AI 需要操作网页时，自动连接允许访问的标签页',
    autoRelease: '任务后自动释放控制',
    autoReleaseTip: '任务结束或闲置后断开调试，AI 新开的标签页保留分组。',
    highlights: '高亮操作目标',
    highlightsTip: '高亮 AI 正在操作的网页元素',
    ghostCursor: '显示 AI 光标',
    ghostCursorTip: '在网页上显示 AI 的指针',
    groupTabs: 'AI 标签页分组',
    groupModes: {
      off: { label: '关闭', hint: '不再自动分组，保留已有分组。' },
      new: { label: '仅新建', hint: '只对 AI 新开的页面分组。并行任务分开，追问复用原组。已有页面不移动。' },
      control: { label: '新建与接管', hint: '并行任务分开，追问复用原组。新页保留分组，已有页面操作时临时加入，释放后归位。' },
    },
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
    tabActivity: '任务',
    tabWorkflows: '快捷流',
    tabErrors: '报错',
    tabNetwork: '请求',
    tabRecord: '手动录制',
    tabSecurity: '设置',
    chatNew: '新对话',
    chatSend: '发送',
    chatStop: '停止',
    chatCancelled: '已停止。请核对页面上已执行的操作。',
    chatPlaceholder: '输入任务，或用 / 运行快捷流',
    chatComposerHint: 'Enter 发送 · Shift+Enter 换行',
    chatContextLabel: '附带当前页',
    chatBrowserOnly: '仅浏览器工具',
    chatAllowLocal: '允许本地工具',
    chatAllowLocalTip: '关闭时仅放行 BrowserPilot 浏览器工具，禁止修改本地文件或运行终端命令',
    chatPermMenuHeading: 'Agent 执行权限',
    chatPermScope: '仅为当前 Agent 保存，新对话也会沿用。',
    chatPermTemporary: '尚未选定 Agent，当前选择仅临时生效。',
    chatPermSaveFailed: '未能保存，当前选择仅在此侧栏生效。',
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
    chatWelcomeTitle: '想在这个网页做什么？',
    chatWelcomeDesc: '选一项试试，发送前可以修改。',
    chatPromptSummarize: '总结当前页面核心内容',
    chatPromptDebug: '检查当前页报错与失败请求',
    chatPromptOrganize: '整理当前窗口的标签页',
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


    wfSchedules: '定时任务',
    wfMemory: '站点记忆',
    wfAgents: 'Agent',
    localAgentsHeading: 'Agent 管理',
    siteAccessHeading: '网站权限管理',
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
    wfNoShortcuts: '让 AI 做一次，或自己录制。\n保存后就能在这里一键运行。',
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
    activityHeading: '技术记录',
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
    securityApprovalHeading: '操作确认',
    approvalOff: '自动执行',
    approvalHighRisk: '高风险确认',
    approvalStrict: '严格确认',
    approvalDescOff: '自动执行普通操作。',
    approvalDescHighRisk: '遇到发布、发送邮件等风险操作或敏感网站时询问，已信任的网站除外。',
    approvalDescStrict: '点击、输入、拖拽、上传等操作均需确认，已信任的网站除外。',
    profileLabelHeading: '浏览器配置名称（用于区分多个浏览器）',
    profileLabelPlaceholder: '例如 Work 或 Personal',
    blockedHeading: '禁止访问',
    allowedHeading: '仅允许',
    trustedHeading: '已信任',
    trustedHint: '在网页确认卡上选择信任，可跳过常规确认。付款、删除等重要操作仍会询问。移除网站后恢复全局设置。',
    organizeTabs: '整理标签',
    organizedTabs: '已整理',
    domainInputPlaceholder: 'example.com 或 *.example.com',
    addDomain: '添加',
    allowedDomainsHint: '留空时允许所有未被禁止的网站。添加后，AI 只能操作列表中的网站。',
  },
  en: {
    statusNative: 'Connected',
    statusWs: 'WS Live',
    statusPaused: 'Paused',
    statusOffline: 'Offline',
    statusConnecting: 'Connecting',
    pause: 'Pause all',
    resume: 'Resume all',
    sidePanel: 'Open side panel',
    reconnect: 'Reconnect',
    themeDark: 'Dark',
    themeLight: 'Light',
    themeTitle: 'Switch Dark / Light Theme',
    langToggleTitle: '切换为简体中文',
    settingsTitle: 'Settings',
    autoAttach: 'Auto-attach',
    autoAttachTip: 'Automatically attach to eligible tabs as needed',
    autoRelease: 'Auto-release after tasks',
    autoReleaseTip: 'Detach after a task ends or goes idle. Tabs opened by AI keep their group.',
    highlights: 'Highlight targets',
    highlightsTip: 'Highlight the element the AI is interacting with',
    ghostCursor: 'Show AI cursor',
    ghostCursorTip: 'Show the AI pointer on the page',
    groupTabs: 'AI tab groups',
    groupModes: {
      off: { label: 'Off', hint: 'Stop automatic grouping. Keep existing groups.' },
      new: { label: 'New only', hint: 'Group new AI tabs by concurrent task. Follow-ups reuse the group. Existing tabs stay in place.' },
      control: { label: 'New & controlled', hint: 'Parallel tasks use separate groups. New tabs keep their group. Existing tabs join during interaction and return on release.' },
    },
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
    tabActivity: 'Tasks',
    tabWorkflows: 'Flows',
    tabErrors: 'Errors',
    tabNetwork: 'Net',
    tabRecord: 'Manual recording',
    tabSecurity: 'Settings',
    chatNew: 'New',
    chatSend: 'Send',
    chatStop: 'Stop',
    chatCancelled: 'Stopped. Check the page for actions already performed.',
    chatPlaceholder: 'Ask about this page, or type / for flows',
    chatComposerHint: 'Enter to send · Shift+Enter newline',
    chatContextLabel: 'Page Context',
    chatBrowserOnly: 'Browser Only',
    chatAllowLocal: 'Local Tools',
    chatAllowLocalTip: 'When off, only BrowserPilot browser tools are permitted; local file/shell tools stay blocked.',
    chatPermMenuHeading: 'Agent Permissions',
    chatPermScope: 'Saved for this agent across chats.',
    chatPermTemporary: 'Select an agent to remember this choice.',
    chatPermSaveFailed: 'Could not save. This choice only applies in this panel.',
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
    chatWelcomeTitle: 'What would you like to do here?',
    chatWelcomeDesc: 'Choose a suggestion to edit before sending.',
    chatPromptSummarize: 'Summarize this page',
    chatPromptDebug: 'Inspect console errors & failed requests',
    chatPromptOrganize: 'Organize tabs in this window',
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


    wfSchedules: 'Schedules',
    wfMemory: 'Memory',
    wfAgents: 'Agents',
    localAgentsHeading: 'Manage agents',
    siteAccessHeading: 'Website permissions',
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
    wfNoShortcuts: 'Choose New to ask AI or record your steps. Save the flow to run it again.',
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
    saveAsShortcut: 'Save as flow',
    shortcutNamePh: 'Name, e.g. daily-login',
    shortcutSaved: 'Saved shortcut',
    activeTabsHeading: 'Active Controlled Tabs',
    noTabsShort: 'No tabs attached yet.',
    activityHeading: 'Technical log',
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
    securityApprovalHeading: 'Action approvals',
    approvalOff: 'Automatic',
    approvalHighRisk: 'High risk',
    approvalStrict: 'Strict',
    approvalDescOff: 'Run routine actions automatically.',
    approvalDescHighRisk: 'Ask before risky actions such as publishing or sending email, and on sensitive sites. Trusted sites skip these checks.',
    approvalDescStrict: 'Ask before clicks, typing, dragging, uploads and other changes, except on trusted sites.',
    profileLabelHeading: 'Profile name for browser selection',
    profileLabelPlaceholder: 'e.g. Work or Personal',
    blockedHeading: 'Blocked',
    allowedHeading: 'Allow only',
    trustedHeading: 'Trusted',
    trustedHint: 'Trust a site from an approval prompt to skip routine checks. Critical actions still ask. Remove a site to restore global settings.',
    organizeTabs: 'Organize Tabs',
    organizedTabs: 'Organized',
    domainInputPlaceholder: 'example.com or *.example.com',
    addDomain: 'Add',
    allowedDomainsHint: 'An empty list allows all unblocked sites. Adding a site restricts access to this list.',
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
