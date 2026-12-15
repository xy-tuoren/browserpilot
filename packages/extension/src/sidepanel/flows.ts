import {
  isWorkflowAssertion,
  type AgentActiveTabContext,
  type ExtensionLanguage,
  type ShortcutControl,
} from '@browserpilot/protocol'
import { MESSAGES } from '../i18n.js'
import { DaemonHttpError, daemonFetchJson, getActiveTabContext, getDaemonConnection, runPanelShortcut, type PanelRunMode } from './api.js'
import { demoOpenError, demoVerified, openDemo, rememberDemo } from './demo.js'
import { renderFlows } from './components/FlowView.js'
import { runMessage, runStatus } from './flow-copy.js'
import {
  fetchFlowPreviews, identifyPage, samePage, sameTab,
  type FlowPreview, type FlowTarget, type PanelRun,
} from './flow-model.js'

/** Shared by saved flows and slash commands. A view refresh never replaces a live run. */
export class PanelFlows {
  lang: ExtensionLanguage = 'zh'
  items: FlowPreview[] = []
  recent: PanelRun[] = []
  current?: PanelRun
  target?: FlowTarget
  error = ''
  busy = false
  demoVerified = demoVerified()
  private demoFailure?: number
  get demoError(): string {
    return this.demoFailure === undefined ? '' : demoOpenError(this.demoFailure, this.lang)
  }
  openingDemo = false
  confirming = false
  deleting?: string
  deletePending = false
  pendingControl?: ShortcutControl
  show?: () => void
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
  }

  get blocked(): string {
    if (this.paused) return this.lang === 'zh' ? '浏览器控制已暂停，请先点击顶部的继续按钮。'
      : 'Browser control is paused. Resume it from the top bar.'
    if (this.agentRunning) return this.lang === 'zh' ? '对话任务正在操作页面，请等待完成或回到对话停止。'
      : 'A chat task is active. Wait for it to finish or stop it in Chat.'
    return ''
  }

  setAgentRunning(running: boolean): void {
    if (this.agentRunning === running) return
    this.agentRunning = running
    this.render()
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

  confirmDelete(name?: string): void {
    if (this.busy || this.deletePending) return
    this.deleting = name
    this.error = ''
    this.render()
  }

  async remove(name: string): Promise<void> {
    if (this.busy || this.deletePending || this.deleting !== name) return
    this.deletePending = true
    this.onBusyChange?.()
    this.render()
    try {
      const result = await daemonFetchJson<{ deleted: boolean }>('/api/shortcuts?name=' + encodeURIComponent(name), { method: 'DELETE' })
      if (!result.deleted) throw new Error('Not deleted')
      this.deleting = undefined
      this.onChanged?.()
      await this.refresh()
    } catch {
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
    if (this.busy) return
    this.current = run
    this.unread = false
    this.confirming = false
    this.deleting = undefined
    this.error = ''
    this.show?.()
    this.render()
  }

  clearHistory(): void {
    this.recent = []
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
    this.target = undefined
    this.items = []
    void this.refresh()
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

  runFromChat(flow: FlowPreview, tab: AgentActiveTabContext | null): Promise<string> {
    return this.run(flow, { tab })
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
    expected: FlowTarget | { tab: AgentActiveTabContext | null } | undefined = this.target,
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
      const [conn, tab] = await Promise.all([getDaemonConnection(), getActiveTabContext()])
      const target = await identifyPage(conn, tab)
      const reviewed = expected && 'tab' in expected ? await identifyPage(conn, expected.tab) : expected
      this.target = target
      if (this.blocked) throw new Error(this.blocked)
      if (!target || !conn || !samePage(target, reviewed)) {
        this.error = t.wfTargetMissing
        throw new Error(this.error)
      }
      const recheckIndex = mode.kind === 'recheck' ? mode.index : undefined
      const run: PanelRun = { flow, target, recheckIndex, status: 'starting', completed: 0, startedAt: Date.now() }
      task = this.current = run
      if (this.openingDemo) {
        this.openingDemo = false
        this.show?.()
      }
      this.render()
      const { clientId, tabId, pageDigest } = target
      const result = await runPanelShortcut({
        clientId, tabId, pageDigest, name: flow.name, revision: flow.revision, mode, demo: !!flow.demo,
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
        if (result.reason === 'assertion' && this.onRunTab) run.checkedPage = this.target
      } else if (result?.type === 'legacy') {
        run.legacy = true
        if (result.status === 'done') run.completed = flow.steps.length
        else this.error = result.output
      }
      if (run.status !== 'done') {
        const detail = runMessage(run, this.lang)
        throw new Error(this.error || [runStatus(run, this.lang), detail].filter(Boolean).join(' · '))
      }
      if (flow.demo && mode.kind === 'run' && result?.type === 'finish') {
        this.demoVerified = true
        rememberDemo()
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
        this.recent = [task, ...this.recent].slice(0, 8)
      }
      this.busy = false
      this.onBusyChange?.()
      this.render()
    }
  }
}
