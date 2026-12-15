import { useState } from 'preact/hooks'
import { MESSAGES } from '../../i18n.js'
import type { AgentStatus } from '../chat-utils.js'
import type { PanelFlows } from '../flows.js'
import { safeSendMessage } from '../api.js'

export interface WelcomeProps {
  panel: PanelFlows
  connected: boolean
  agentStatus: AgentStatus
  onRefreshAgents: () => void
  onOpenAgents?: () => void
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
  return <div class="chat-welcome">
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

export function DemoButton({ panel, compact }: { panel: PanelFlows; compact?: boolean }) {
  const zh = panel.lang === 'zh'
  return <>
    <button type="button" class={compact ? 'wf-open-demo' : 'chat-open-demo primary'}
      disabled={panel.busy || !!panel.blocked || panel.deletePending || !!panel.deleting}
      onClick={() => void panel.run('demo').catch(() => {})}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">
        <path d="M6 4v16l13-8z" />
      </svg>
      {panel.openingDemo ? (zh ? '正在打开示例…' : 'Opening demo…') : (zh ? '运行本地示例' : 'Run local demo')}
    </button>
    {panel.demoError && <p class="welcome-error" role="alert">{panel.demoError}</p>}
  </>
}

export function WelcomeView({ panel, connected, agentStatus, onRefreshAgents, onOpenAgents, onQuickPrompt }: WelcomeProps) {
  const zh = panel.lang === 'zh'
  if (!connected) return <Offline zh={zh} />
  const t = MESSAGES[panel.lang]
  const tried = panel.demoVerified
  return <div class="chat-welcome">
    {!tried && <>
      <div class="welcome-example">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true">
          <path d="M2 6 12 1 22 6V18L12 23 2 18Z M2 6 12 11 22 6 M12 11V23 M7 3.5 17 8.5" />
        </svg>
        {zh ? '松屿商店 · 3 步练习' : 'Pine Isle · 3 steps'}
      </div>
      <h2>{zh ? '试着核对 3 笔待处理订单' : 'Check 3 pending orders'}</h2>
      <p>{zh ? '在新标签页筛选虚构订单，核对列表和角标的数量。示例只在本机运行，无需 Agent。'
        : 'Filter sample orders in a new tab and check the list and badge counts. Runs locally without an agent.'}</p>
      <DemoButton panel={panel} />
      {panel.blocked && <p role="status">{panel.blocked}</p>}
    </>}
    <div class={tried ? 'welcome-next' : 'welcome-next divided'}>
      {agentStatus === 'loading' ? <p role="status">{zh ? '正在检查本地 Agent…' : 'Checking for local agents…'}</p> : agentStatus === 'available' ? <>
        <h2>{t.chatWelcomeTitle}</h2>
        {tried && <p>{t.chatWelcomeDesc}</p>}
        <div class="chat-quick-prompts">
          {[t.chatPromptSummarize, t.chatPromptDebug, t.chatPromptOrganize].map((text, idx) => (
            <button key={text} type="button" class="quick-chip" data-q={String(idx)} disabled={panel.busy}
              onClick={() => onQuickPrompt(text)}>
              <span>{text}</span>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="m9 6 6 6-6 6" />
              </svg>
            </button>
          ))}
        </div>
      </> : <>
        {tried && <h2>{zh ? '录制自己的第一个快捷流' : 'Record your own flow'}</h2>}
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
  </div>
}
