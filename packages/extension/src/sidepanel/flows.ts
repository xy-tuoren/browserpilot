import {
  isWorkflowAssertion,
  shortcutInputNames,
  type ActivityLogEntry,
  type AgentActiveTabContext,
  type ExtensionLanguage,
  type ExtensionState,
  type ShortcutControl,
  type PageApproval,
  type TaskSummary,
} from '@browserpilot/protocol'
import { MESSAGES } from '../i18n.js'
import { DaemonHttpError, daemonFetchJson, getActiveTabContext, getChosenPage, getDaemonConnection, runPanelShortcut, safeSendMessage, type PanelRunMode } from './api.js'
import { demoOpenError, openDemo } from './demo.js'
import { askFlowInputs } from './components/FlowInputs.js'
import type { AgentTask, PendingReply } from './task-model.js'
import { renderFlows } from './components/FlowView.js'
import { runMessage, runStatus } from './flow-copy.js'
import {
  fetchFlowPreviews, identifyPage, samePage, sameTab, saveFlowDisplay, sortFlows, flowOrigins, originOf,
  type FlowPreview, type FlowTarget, type PanelRun,
} from './flow-model.js'

/** Shared by saved flows and slash commands. A view refresh never replaces a live run. */
export class PanelFlows {
  lang: ExtensionLanguage = 'zh'
  items: FlowPreview[] = []
  recent: PanelRun[] = []
  current?: PanelRun
  agentTask?: AgentTask
  agentHistory: AgentTask[] = []
  pendingReplies: PendingReply[] = []
  activities: ActivityLogEntry[] = []
  summaries: TaskSummary[] = []
  approvals: PageApproval[] = []
  controlledCount = 0
  controlledTab?: (tabId: number) => ExtensionState['attachedTabs'][number] | undefined
  showTask?: () => void
  openChat?: (task: Pick<AgentTask, 'runId' | 'conversationId' | 'replyId'>) => void
  archivedTitle?: (task: TaskSummary) => string | undefined
  stopChat?: (task: AgentTask) => void
  onTaskChange?: () => void
  private latestActivity?: string
  target?: FlowTarget
  error = ''
  busy = false
  private demoFailure?: number
  get demoError(): string {
    return this.demoFailure === undefined ? '' : demoOpenError(this.demoFailure, this.lang)
  }
  openingDemo = false
  confirming = false
  deleting?: string
  private deleteRevision?: string
  renaming?: string
  private renameRevision?: string
  deletePending = false
  pendingControl?: ShortcutControl
  show?: () => void
  openAgent?: (run?: PanelRun, page?: AgentActiveTabContext) => void
  unread = false
  private visible = false
  onBusyChange?: () => void
  private agentRunning = false
  private paused = false
  private refreshId = 0
  private targetId = 0

  constructor(
    readonly openRecorder?: () => void,
    readonly onChanged?: () => void,
  ) {}

  setLanguage(lang: ExtensionLanguage): void {
    if (this.lang === lang) return
    this.lang = lang
    this.render()
  }

  private render(): void {
    renderFlows(this)
    this.onTaskChange?.()
  }

  get blocked(): string {
    if (this.paused) return this.lang === 'zh' ? '浏览器控制已暂停，请先点击顶部的继续按钮。'
      : 'Browser control is paused. Resume it from the top bar.'
    if (this.agentRunning) return this.lang === 'zh' ? '对话任务正在操作页面，请等待完成或回到对话停止。'
      : 'A chat task is active. Wait for it to finish or stop it in Chat.'
    return ''
  }

  setActivities(entries: ActivityLogEntry[], controlledCount: number, summaries: TaskSummary[] = [], approvals: PageApproval[] = []): void {
    const latest = entries.at(-1)?.id
    if (latest === this.latestActivity && this.controlledCount === controlledCount &&
        JSON.stringify(this.summaries) === JSON.stringify(summaries) && JSON.stringify(this.approvals) === JSON.stringify(approvals)) return
    this.summaries = summaries
    this.approvals = approvals
    this.controlledCount = controlledCount
    this.latestActivity = latest
    this.activities = entries
    this.render()
  }

  updateAgent(task: AgentTask): void {
    if (!task.finishedAt && this.agentTask !== task) {
      if (task.previousRunId) {
        this.agentHistory = this.agentHistory.filter(t => t.runId !== task.previousRunId)
        this.summaries = this.summaries.filter(t => t.runId !== task.previousRunId)
      }
      this.current = undefined
      this.unread = false
      this.agentTask = task
    }
    if (this.agentTask === task) this.agentRunning = !task.finishedAt
    if (task.finishedAt) {
      this.agentHistory = [task, ...this.agentHistory.filter(t => t !== task)].slice(0, 8)
      const { runId, startedAt, finishedAt, tabId, conversationId, replyId, agent, status } = task
      if (status !== 'stopping') {
        const summary: TaskSummary = {
          runId, source: 'chat', startedAt, finishedAt, tabId, conversationId, replyId, agent,
          action: 'chat',
          status: status === 'approval' || status === 'running' ? 'unknown' : status,
        }
        void safeSendMessage({ type: 'browserpilot:task-history', task: summary, replaceId: task.previousRunId })
      }
    }
    this.render()
  }

  // Session task summaries and local conversations load independently. The
  // reply link and its title can appear even when no pending questions changed.
  refreshArchivedChats(): void {
    if (this.summaries.some(item => item.source === 'chat')) this.render()
  }

  forgetChat(conversationId: string): void {
    this.summaries = this.summaries.filter(item => item.conversationId !== conversationId)
    void safeSendMessage({ type: 'browserpilot:task-history', clear: true, conversationId })
    this.agentHistory = this.agentHistory.filter(task => task.conversationId !== conversationId)
    if (this.agentTask?.conversationId === conversationId) {
      this.agentTask = undefined
      this.agentRunning = false
    }
    this.render()
  }

  get runningAgent() { return this.agentRunning }

  setPendingReplies(replies: PendingReply[]): void {
    if (JSON.stringify(replies) === JSON.stringify(this.pendingReplies)) return
    this.pendingReplies = replies
    this.render()
  }

  get hasTask() {
    return this.busy || this.agentRunning || this.unread || this.pendingReplies.length > 0 || this.agentTask?.status === 'choice' ||
      this.approvals.length > 0 || this.summaries.some(s => s.status === 'running')
  }

  reviewAgent(task: AgentTask): void {
    if (this.busy || this.agentRunning) return
    this.current = undefined
    this.agentTask = task
    this.unread = false
    this.render()
    this.showTask?.()
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return
    this.paused = paused
    this.onBusyChange?.()
    this.render()
  }

  setVisible(visible: boolean): void {
    this.visible = visible
    if (visible && this.unread) this.dismiss()
  }

  dismiss(): void {
    this.unread = false
    this.render()
  }

  watchTarget(): void {
    const update = () => void this.refreshTarget()
    chrome.tabs?.onActivated?.addListener(update)
    chrome.tabs?.onUpdated?.addListener((_id, change, tab) => {
      if (tab.active && (change.url || change.title || change.status === 'complete')) update()
    })
    chrome.windows?.onFocusChanged?.addListener(update)
  }

  async refreshTarget(): Promise<void> {
    const id = ++this.targetId
    const [conn, tab] = await Promise.all([getDaemonConnection(), getActiveTabContext()])
    const target = await identifyPage(conn, tab)
    if (id !== this.targetId) return
    this.target = target
    this.render()
  }

  get onRunTab(): boolean {
    return sameTab(this.current?.target, this.target)
  }

  async diagnose(run: PanelRun) {
    if (this.busy || this.blocked || this.current !== run || run.status !== 'failed') return
    const [conn, tab] = await Promise.all([getDaemonConnection(), getActiveTabContext()])
    const current = await identifyPage(conn, tab)
    if (this.current !== run || this.busy || this.blocked) return
    if (!tab?.url || !current?.pageDigest || !samePage(current, run.checkedPage ?? run.target)) {
      this.error = MESSAGES[this.lang].wfTargetMissing
      this.render()
      return
    }
    this.error = ''
    this.openAgent?.(run, { tabId: tab.tabId, title: tab.title, url: tab.url })
  }

  async focusTarget(destination: 'run' | 'previous' = 'run'): Promise<void> {
    const run = this.current
    if (!run) return
    const tabId = destination === 'previous' ? run.flow.demo?.returnTabId : run.target.tabId
    if (tabId === undefined) return
    try {
      const connection = await getDaemonConnection()
      if (this.current !== run || connection?.clientId !== run.target.clientId) throw new Error('Connection changed')
      const tab = await chrome.tabs.update(tabId, { active: true })
      if (!tab || tab.id !== tabId) throw new Error('Tab missing')
      await chrome.windows.update(tab.windowId, { focused: true })
      this.error = ''
      await this.refreshTarget()
    } catch {
      if (this.current !== run) return
      this.error = destination === 'previous'
        ? this.lang === 'zh' ? '原标签页已关闭或无法切换。' : 'The previous tab was closed or is unavailable.'
        : MESSAGES[this.lang].wfTargetMissing
      this.render()
    }
  }

  async refresh(): Promise<void> {
    const id = ++this.refreshId
    const targetId = ++this.targetId
    try {
      const [connection, tab] = await Promise.all([getDaemonConnection(), getActiveTabContext()])
      if (!connection) throw new Error('Offline')
      const [list, target] = await Promise.all([
        fetchFlowPreviews(connection),
        identifyPage(connection, tab),
      ])
      if (id !== this.refreshId) return
      this.items = list
      if (!list.some(flow => flow.name === this.renaming)) this.renaming = undefined
      if (!list.some(flow => flow.name === this.deleting)) this.deleting = undefined
      if (targetId === this.targetId) this.target = target
      if (!this.current) this.error = ''
    } catch {
      if (id !== this.refreshId) return
      this.items = []
      if (targetId === this.targetId) this.target = undefined
      this.error = MESSAGES[this.lang].chatOfflineHint
    }
    this.render()
  }

  editTitle(flow?: FlowPreview): void {
    if (this.busy || this.deletePending) return
    this.renaming = flow?.name
    this.renameRevision = flow?.revision
    this.error = ''
    this.render()
  }

  updateDisplay(flow: FlowPreview, patch: { title?: string; pinned?: boolean }): void {
    if (this.busy || this.deletePending || !this.items.includes(flow)) return
    const zh = this.lang === 'zh'
    if (patch.title && (flow.revision !== this.renameRevision || flow.name !== this.renaming)) {
      this.error = zh ? '快捷流已变化，请重新打开后再编辑。' : 'This flow changed. Open it again to edit.'
    } else if (!saveFlowDisplay(flow, patch)) {
      this.error = zh ? '浏览器未能保存偏好，请检查存储空间。' : 'Could not save preferences in this browser.'
    } else {
      if (patch.title) flow.description = patch.title
      if (patch.pinned !== undefined) flow.pinned = patch.pinned
      sortFlows(this.items)
      this.renaming = undefined
      this.error = ''
      this.onChanged?.()
    }
    this.render()
  }

  confirmDelete(name?: string): void {
    if (this.busy || this.deletePending) return
    this.deleting = name
    this.deleteRevision = this.items.find(flow => flow.name === name)?.revision
    this.error = ''
    this.render()
  }

  async remove(name: string): Promise<void> {
    if (this.busy || this.deletePending || this.deleting !== name) return
    const flow = this.items.find(f => f.name === name)
    if (!flow || flow.revision !== this.deleteRevision) {
      this.error = this.lang === 'zh' ? '快捷流已变化，请重新确认。' : 'Flow changed. Review it again.'
      this.deleting = undefined
      this.render()
      return
    }
    this.deletePending = true
    this.onBusyChange?.()
    this.render()
    try {
      const params = new URLSearchParams({ name })
      if (flow.revision) params.set('revision', flow.revision)
      const result = await daemonFetchJson<{ deleted: boolean }>('/api/shortcuts?' + params, { method: 'DELETE' })
      if (!result.deleted) throw new Error('Not deleted')
      saveFlowDisplay(flow)
      this.deleting = undefined
      this.onChanged?.()
      await this.refresh()
    } catch {
      this.deleting = undefined
      this.error = this.lang === 'zh' ? '删除失败，请刷新列表后重试。' : 'Delete failed. Refresh the list and try again.'
    } finally {
      this.deletePending = false
      this.onBusyChange?.()
      this.render()
    }
  }

  confirmReplay(confirming: boolean): void {
    if (this.busy) return
    this.error = ''
    this.confirming = confirming
    this.render()
  }

  review(run: PanelRun): void {
    if (this.busy || this.agentRunning) return
    this.agentTask = undefined
    this.current = run
    this.unread = false
    this.confirming = false
    this.deleting = undefined
    this.error = ''
    this.showTask?.()
    this.render()
  }

  closeTask(): void {
    if (this.busy || this.agentRunning) return
    this.agentTask = undefined
    this.current = undefined
    this.unread = false
    this.confirming = false
    this.error = ''
    this.render()
  }

  clearHistory(): void {
    this.summaries = this.summaries.filter(item => item.status === 'running')
    void safeSendMessage({ type: 'browserpilot:task-history', clear: true })
    this.recent = []
    this.agentHistory = []
    if (!this.agentRunning) this.agentTask = undefined
    this.unread = false
    if (!this.busy && this.current?.finishedAt) {
      this.current = undefined
      this.confirming = false
      this.error = ''
    }
    this.render()
  }

  back(): void {
    if (this.busy) return
    this.confirming = false
    this.current = undefined
    this.error = ''
    this.unread = false
    this.render()
    this.show?.()
  }

  async control(action: ShortcutControl): Promise<void> {
    const run = this.current
    if (!run?.runId || !this.busy || this.pendingControl || (this.blocked && action !== 'stop')) return
    this.pendingControl = action
    this.error = ''
    this.render()
    const { clientId, tabId } = run.target
    const missing = MESSAGES[this.lang].wfTargetMissing
    try {
      const reviewed = this.target
      const connection = await getDaemonConnection()
      if (connection?.clientId !== clientId) throw new Error(missing)
      let pageDigest: string | undefined
      if (action === 'resume' || action === 'next') {
        const page = await identifyPage(connection, await getActiveTabContext())
        if (!page || page.tabId !== tabId || !samePage(page, reviewed)) throw new Error(missing)
        pageDigest = page.pageDigest
      }
      if (this.current !== run || run.finishedAt) return
      await daemonFetchJson('/api/shortcuts/control', {
        method: 'POST', connection,
        body: { action, clientId, tabId, runId: run.runId, pageDigest },
      })
      // Only the stream confirms when the page is idle.
    } catch (error) {
      if (this.current !== run || run.finishedAt || this.pendingControl !== action) return
      this.pendingControl = undefined
      this.error = error instanceof Error && error.message === missing
        ? missing
        : this.lang === 'zh' ? '控制请求未确认，请检查当前进度。' : 'Control request not confirmed. Check the current step.'
      this.render()
    }
  }

  runFromChat(flow: FlowPreview, tab: AgentActiveTabContext | null, fixed = false): Promise<string> {
    return this.run(flow, { tab, fixed })
  }

  get canRecheck(): boolean {
    const task = this.current
    return !!task?.flow.revision && task.reason === 'assertion' && !!task.target.pageDigest &&
      isWorkflowAssertion(task.flow.steps[task.completed]?.action)
  }

  recheck(): void {
    const task = this.current
    if (!task || !this.canRecheck || this.busy) return
    const index = task.recheckIndex ?? task.completed
    const flow = { ...task.flow, steps: [task.flow.steps[task.completed]] }
    void this.run(flow, task.checkedPage ?? task.target, { kind: 'recheck', index }).catch(() => {})
  }

  async run(
    requested: FlowPreview | 'demo',
    expected: FlowTarget | { tab: AgentActiveTabContext | null; fixed?: boolean } | undefined = this.target,
    mode: PanelRunMode = { kind: 'run' },
  ): Promise<string> {
    const t = MESSAGES[this.lang]
    if (this.busy || this.deletePending) throw new Error(t.wfRunning)
    if (this.blocked) throw new Error(this.blocked)
    this.deleting = undefined
    this.busy = true
    this.confirming = false
    this.demoFailure = undefined
    this.error = ''
    this.openingDemo = requested === 'demo'
    this.onBusyChange?.()
    this.render()
    let task: PanelRun | undefined
    try {
      let flow: FlowPreview
      if (requested === 'demo') {
        const demo = await openDemo(this.lang)
        flow = demo.flow
        expected = demo.target
      } else {
        flow = requested
      }
      const relevant = mode.kind === 'recheck' ? flow.steps.slice(mode.index, mode.index + 1) : flow.steps
      const names = shortcutInputNames(relevant)
      const chosen = expected && 'tab' in expected && expected.fixed ? expected.tab : undefined
      const origin = expected && 'tab' in expected ? originOf(expected.tab?.url) : expected?.origin
      const start = flow.steps[0]?.expectedOrigin
      if (start && origin !== start) {
        this.error = this.lang === 'zh' ? '请先打开快捷流的起始网站 ' + start : 'Open the starting site first · ' + start
        throw new Error(this.error)
      }
      const sites = flowOrigins(flow)
      const crossesSite = mode.kind !== 'recheck' && sites.some(site => site !== origin)
      const inputs = names.length || crossesSite || chosen
        ? await askFlowInputs({ ...flow, steps: relevant }, names, this.lang, mode.kind === 'recheck', crossesSite ? sites : [], chosen ? origin : undefined)
        : undefined
      if (inputs === null) throw new DOMException(this.lang === 'zh' ? '已取消，未执行操作。' : 'Cancelled before running.', 'AbortError')
      const [conn, tab] = await Promise.all([getDaemonConnection(), getActiveTabContext()])
      const active = await identifyPage(conn, tab)
      const target = chosen ? await identifyPage(conn, await getChosenPage(chosen)) : active
      const reviewed = expected && 'tab' in expected ? await identifyPage(conn, expected.tab) : expected
      this.target = active
      if (this.blocked) throw new Error(this.blocked)
      if (!target || !conn || !samePage(target, reviewed)) {
        this.error = t.wfTargetMissing
        throw new Error(this.error)
      }
      const recheckIndex = mode.kind === 'recheck' ? mode.index : undefined
      const run: PanelRun = { flow, target, recheckIndex, status: 'starting', completed: 0, startedAt: Date.now() }
      const previous = this.current
      if (mode.kind === 'recheck' && previous) {
        run.original = previous.original ?? previous
        // Reference snapshots only. Retaining previous linked chains here would grow unbounded.
        run.checks = previous.original
          ? [...(previous.checks || []), { ...previous, original: undefined, checks: undefined }].slice(-7)
          : []
      }
      this.agentTask = undefined
      task = this.current = run
      this.openingDemo = false
      if (!expected || !('tab' in expected)) this.showTask?.()
      this.render()
      const { clientId, tabId, pageDigest } = target
      const result = await runPanelShortcut({
        clientId, tabId, pageDigest, name: flow.name, revision: flow.revision, mode, demo: !!flow.demo, ...(inputs && names.length && { inputs }),
      }, conn, this.lang, (event) => {
        if (event.type === 'start') {
          if (flow.demo && event.actions.join(',') !== flow.steps.map((s) => s.action).join(',')) throw new Error(t.wfUnknown)
          run.runId = event.runId
          run.status = 'running'
          run.flow = { ...flow, steps: event.actions.map((action, i) =>
            flow.steps[i]?.action === action ? flow.steps[i] : { action }) }
        } else {
          this.pendingControl = undefined
          run.status = event.status
          run.completed = event.completed
        }
        this.render()
      }).catch(() => undefined)
      run.status = result?.status ?? 'unknown'
      if (result?.type === 'finish') {
        run.completed = result.completed
        run.reason = result.reason
        run.diagnostic = result.diagnostic
        if (result.status === 'failed' && result.pageDigest && /^[0-9a-f]{64}$/.test(result.pageDigest)) {
          run.checkedPage = this.onRunTab && this.target?.pageDigest === result.pageDigest
            ? this.target : { ...target, pageDigest: result.pageDigest }
        }
      } else if (result?.type === 'legacy') {
        run.legacy = true
        if (result.status === 'done') run.completed = flow.steps.length
        else this.error = result.output
      }
      if (run.status !== 'done') {
        const detail = runMessage(run, this.lang)
        throw new Error(this.error || [runStatus(run, this.lang), detail].filter(Boolean).join(' · '))
      }
      return result?.output || t.wfRanOk
    } catch (error) {
      if (this.openingDemo) {
        this.demoFailure = error instanceof DaemonHttpError ? error.status : 0
        this.error = ''
      }
      throw error
    } finally {
      this.openingDemo = false
      if (task) {
        this.pendingControl = undefined
        task.finishedAt = Date.now()
        this.unread = !this.visible && !task.legacy
        const root = task.original
        if (task.runId) {
          const { runId, flow, startedAt, finishedAt, completed, status } = task
          const replaceId = root && this.recent.find(item => (item.original ?? item) === root)?.runId
          if (replaceId) this.summaries = this.summaries.filter(item => item.runId !== replaceId)
          const summary: TaskSummary = {
            runId, source: 'flow', startedAt, finishedAt, completed, total: flow.steps.length,
            tabId: task.target.tabId, action: task.original ? 'recheck' : 'shortcuts',
            command: flow.demo ? undefined : flow.name,
            status: status === 'failed' || status === 'done' || status === 'stopped' ? status : 'unknown',
          }
          void safeSendMessage({ type: 'browserpilot:task-history', task: summary, replaceId })
        }
        if (task.status === 'done' && mode.kind !== 'step' && !task.flow.demo) {
          void safeSendMessage({ type: 'browserpilot:auto-release-tabs', tabIds: [task.target.tabId], requestedAt: Date.now() })
        }
        const previous = root ? this.recent.filter(entry => (entry.original ?? entry) !== root) : this.recent
        this.recent = [task, ...previous].slice(0, 8)
      }
      this.busy = false
      this.onBusyChange?.()
      this.render()
    }
  }
}
