import { PanelIllustration } from './PanelIllustration.js'
import { useState } from 'preact/hooks'
import { MESSAGES } from '../../i18n.js'
import type { AgentStatus } from '../chat-utils.js'
import type { PanelFlows } from '../flows.js'
import { safeSendMessage } from '../api.js'

export interface WelcomeProps {
  panel: PanelFlows
  connected: boolean
  connecting?: boolean
  agentStatus: AgentStatus
  pageHost?: string
  onRefreshAgents: () => void
  onOpenAgents?: () => void
  creatingShortcut?: boolean
  inspectingFlow?: string
  onFlowExample?: (prompt: string) => void
  onQuickPrompt: (prompt: string) => void
}

function Offline({ zh }: { zh: boolean }) {
  const [copied, setCopied] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const command = 'npm i -g browserpilot-cdp && browserpilot setup'
  async function copy() {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
    } catch {
      const code = document.getElementById('start-daemon')
      if (code) window.getSelection()?.selectAllChildren(code)
    }
  }
  async function reconnect() {
    setRetrying(true)
    await safeSendMessage({ type: 'browserpilot:reconnect' })
    setTimeout(() => setRetrying(false), 1500)
  }
  return <div class="chat-welcome welcome-setup">
    <PanelIllustration scene="connection" />
    <h2>{zh ? '连接本地服务' : 'Connect to BrowserPilot'}</h2>
    <p>{zh ? '首次使用请在终端运行下面命令完成安装与桥接，再点击下方重连。' : 'First time? Run this command in a terminal to install & link the local bridge, then reconnect.'}</p>
    <div class="welcome-command">
      <code id="start-daemon">{command}</code>
      <button type="button" onClick={() => void copy()}>{copied ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy')}</button>
    </div>
    <button type="button" class="welcome-reconnect primary" disabled={retrying} onClick={() => void reconnect()}>
      {retrying ? (zh ? '正在重连…' : 'Reconnecting…') : zh ? '重新连接' : 'Reconnect'}
    </button>
    <p class="welcome-help">{zh ? '已安装过？可运行 browserpilot daemon start，或在设置中核对地址与令牌。' : 'Already installed? Run "browserpilot daemon start" or check Settings.'}</p>
  </div>
}

export function WelcomeView({ panel, connected, connecting, agentStatus, pageHost, onRefreshAgents, onOpenAgents, onQuickPrompt, creatingShortcut, inspectingFlow, onFlowExample }: WelcomeProps) {
  const zh = panel.lang === 'zh'
  if (connecting) return <div class="chat-welcome welcome-setup" role="status">
    <PanelIllustration scene="connection" />
    <h2>{zh ? '正在连接本地服务' : 'Connecting to BrowserPilot'}</h2>
    <p>{zh ? '可以先写任务。连接后，由你确认发送。' : 'You can start typing. Send your request when connected.'}</p>
  </div>
  if (!connected) return <Offline zh={zh} />
  if (inspectingFlow && agentStatus === 'available') {
    return <div class="chat-welcome inspect-welcome">
      <h2>{zh ? '排查 /' : 'Inspect /'}{inspectingFlow}</h2>
      <p>{zh ? '发送后，AI 可读取原网页并查找元素。收到建议后，你可以核对目标、另存副本，原快捷流保持不变。'
        : 'Send to let AI inspect the original page and find elements. Review a suggestion before saving a separate copy.'}</p>
    </div>
  }
  const t = MESSAGES[panel.lang]
  const prompts = [
    [t.chatPromptSummarize, 'M5 3h10l4 4v14H5zM14 3v6h5M8 13h8M8 17h5'],
    [zh ? '提取页面里的主要链接' : 'Extract the main links', 'm9 15 6-6M11 6l2-2a5 5 0 0 1 7 7l-3 3M13 18l-2 2a5 5 0 0 1-7-7l3-3'],
    [zh ? '把关键信息整理成表格' : 'Put the key facts in a table', 'M3 4h18v16H3zM3 9h18M3 14h18M10 9v11'],
  ]
  if (pageHost === 'linux.do' || pageHost === 'github.com') {
    const forum = pageHost === 'linux.do'
    prompts[0][0] = forum ? zh ? '总结当前页的讨论' : 'Summarize this discussion'
      : zh ? '总结当前项目的主要功能' : 'Summarize this project'
    prompts.unshift([forum ? zh ? '筛选本周热门话题' : 'Find this week’s top topics'
      : zh ? '查看最近更新的问题' : 'Find recently updated issues', 'M3 5h18M6 12h12M10 19h4'])
    prompts.pop()
  }
  if (creatingShortcut && agentStatus === 'available') {
    const examples = zh ? ['筛选待处理订单，核对列表和角标数量', '在当前页搜索「产品更新」，确认出现结果', '打开 GitHub 的 Issues 页面，筛选未关闭的问题']
      : ['Filter pending orders and check both counts', 'Search this page for “release notes” and check the results', 'Open GitHub Issues and filter open issues']
    return <div class="chat-welcome flow-welcome">
      <h2>{zh ? '想把什么操作存下来？' : 'What would you like to repeat?'}</h2>
      <p>{zh ? '说清从哪里开始、要做什么、如何确认结果。点击示例可以先编辑，发送后 AI 会实际操作页面。'
        : 'Describe where to start, what to do and what to check. Edit an example before sending. AI will perform the task once.'}</p>
      <div class="chat-quick-prompts">
        {examples.map(example => <button class="quick-chip" key={example} onClick={() => onFlowExample?.(example)}>
          {example}<span aria-hidden="true">↗</span>
        </button>)}
      </div>
    </div>
  }
  return <div class="chat-welcome welcome-home">
    {agentStatus === 'loading' ? <p role="status">{zh ? '正在检查本地 Agent…' : 'Checking for local agents…'}</p> : agentStatus === 'available' ? <>
      <PanelIllustration scene="chat" />
      <h2>{t.chatWelcomeTitle}</h2>
      <p>{t.chatWelcomeDesc}</p>
      <div class="chat-quick-prompts">
        {prompts.map(([text, icon], idx) => (
          <button key={text} type="button" class="quick-chip" data-q={String(idx)} disabled={panel.busy}
            onClick={() => onQuickPrompt(text)}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d={icon} /></svg>
            <span>{text}</span>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M20 5v8a3 3 0 0 1-3 3H4m5-5-5 5 5 5" />
            </svg>
          </button>
        ))}
      </div>
    </> : <>
      <PanelIllustration scene="connection" />
      <h2>{zh ? '连接本地 Agent' : 'Connect a local agent'}</h2>
      <p>{agentStatus === 'failed' ? t.chatAgentsFailed : t.chatNoAgents}</p>
      <div class="welcome-actions">
        <button type="button" class="welcome-record" disabled={panel.busy} onClick={panel.openRecorder}>
          {zh ? '去录制快捷流' : 'Record a flow'}
        </button>
        {agentStatus === 'failed'
          ? <button type="button" onClick={onRefreshAgents}>{zh ? '刷新列表' : 'Refresh agents'}</button>
          : <button type="button" class="welcome-agents" onClick={onOpenAgents}>{zh ? '设置 Agent' : 'Set up an agent'}</button>}
      </div>
    </>}
  </div>
}
