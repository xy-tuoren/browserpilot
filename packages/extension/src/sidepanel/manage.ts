import type {
  AgentProtocol,
  AgentTestResult,
  DetectedAgentInfo,
  ExtensionLanguage,
} from '@browserpilot/protocol'
import { MESSAGES } from '../i18n.js'
import { daemonFetchJson, getActiveTabContext } from './api.js'

interface ShortcutItem {
  name: string
  description?: string
  steps?: unknown[]
  code?: string
}

interface ScheduleRunRecord {
  ranAt: number
  status: 'ok' | 'error'
  durationMs: number
  output?: string
  error?: string
}

interface ScheduleItem {
  id: string
  name: string
  every: string
  shortcut?: string
  flowPath?: string
  code?: string
  agentPrompt?: string
  agentId?: string
  enabled: boolean
  runCount: number
  lastRunAt?: number
  lastDurationMs?: number
  lastStatus?: 'ok' | 'error'
  lastError?: string
  lastOutput?: string
  recentRuns?: ScheduleRunRecord[]
}

interface MemoryItem {
  value: string
  note?: string
  updatedAt: number
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function fmtShortTime(ts?: number): string {
  if (!ts) return ''
  try {
    return new Date(ts).toLocaleString([], {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

function parseArgsInput(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
        return parsed
      }
    } catch {}
  }
  const out: string[] = []
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(trimmed)) !== null) {
    if (m[1] !== undefined) out.push(m[1].replace(/\\"/g, '"'))
    else if (m[2] !== undefined) out.push(m[2].replace(/\\'/g, "'"))
    else if (m[3] !== undefined) out.push(m[3])
  }
  return out
}

/**
 * Side Panel visual manager for Saved Shortcuts, Daemon Recurring Schedules
 * (including scheduled local CLI Agent tasks with persisted run output history),
 * Local-First Site Memory, and Local CLI Agent adapters (with live connectivity tests).
 */
export class SidePanelWorkflowsController {
  private lang: ExtensionLanguage = 'zh'
  private subTab: 'shortcuts' | 'schedules' | 'memory' | 'agents' = 'shortcuts'
  private initialized = false
  private currentDomain = ''
  private getAgents: () => DetectedAgentInfo[]
  private onShortcutsChanged?: () => void
  private onAgentsChanged?: () => void

  constructor(
    getAgents: () => DetectedAgentInfo[],
    onShortcutsChanged?: () => void,
    onAgentsChanged?: () => void,
  ) {
    this.getAgents = getAgents
    this.onShortcutsChanged = onShortcutsChanged
    this.onAgentsChanged = onAgentsChanged
  }

  init(): void {
    if (this.initialized) return
    this.initialized = true

    $('wf-sub-shortcuts').addEventListener('click', () => {
      this.subTab = 'shortcuts'
      void this.refresh()
    })
    $('wf-sub-schedules').addEventListener('click', () => {
      this.subTab = 'schedules'
      void this.refresh()
    })
    $('wf-sub-memory').addEventListener('click', () => {
      this.subTab = 'memory'
      void this.refresh()
    })
    $('wf-sub-agents').addEventListener('click', () => {
      this.subTab = 'agents'
      void this.refresh()
    })

    $('wf-sched-add').addEventListener('click', () => {
      void this.handleAddSchedule()
    })
    $('wf-mem-add').addEventListener('click', () => {
      void this.handleAddMemory()
    })
    $('wf-agent-add').addEventListener('click', () => {
      void this.handleAddAgent()
    })
  }

  setLanguage(lang: ExtensionLanguage): void {
    this.lang = lang
    this.renderLabels()
  }

  private setFormError(id: 'wf-sched-error' | 'wf-mem-error' | 'wf-agent-error', message: string): void {
    const el = $(id)
    if (!el) return
    if (message) {
      el.textContent = message
      el.style.display = 'block'
    } else {
      el.textContent = ''
      el.style.display = 'none'
    }
  }

  private renderLabels(): void {
    const t = MESSAGES[this.lang]
    $('wf-sub-shortcuts').textContent = t.wfShortcuts
    $('wf-sub-schedules').textContent = t.wfSchedules
    $('wf-sub-memory').textContent = t.wfMemory
    $('wf-sub-agents').textContent = t.wfAgents
    $('wf-sub-shortcuts').classList.toggle('active-pill', this.subTab === 'shortcuts')
    $('wf-sub-schedules').classList.toggle('active-pill', this.subTab === 'schedules')
    $('wf-sub-memory').classList.toggle('active-pill', this.subTab === 'memory')
    $('wf-sub-agents').classList.toggle('active-pill', this.subTab === 'agents')

    $('wf-shortcuts-pane').style.display = this.subTab === 'shortcuts' ? '' : 'none'
    $('wf-schedules-pane').style.display = this.subTab === 'schedules' ? '' : 'none'
    $('wf-memory-pane').style.display = this.subTab === 'memory' ? '' : 'none'
    $('wf-agents-pane').style.display = this.subTab === 'agents' ? '' : 'none'

    $('wf-sched-heading').textContent = t.wfAddSchedule
    $<HTMLInputElement>('wf-sched-name').placeholder = t.wfSchedNamePh
    $<HTMLInputElement>('wf-sched-every').placeholder = t.wfSchedEveryPh
    $<HTMLInputElement>('wf-sched-prompt').placeholder = t.wfSchedPromptPh
    $('wf-sched-add').textContent = t.addDomain

    $('wf-mem-heading').textContent = `${t.wfAddMemory}${this.currentDomain ? ` (${this.currentDomain})` : ''}`
    $<HTMLInputElement>('wf-mem-key').placeholder = t.wfMemKeyPh
    $<HTMLInputElement>('wf-mem-val').placeholder = t.wfMemValPh
    $('wf-mem-add').textContent = t.addDomain

    $('wf-agent-heading').textContent = t.wfAddAgent
    $<HTMLInputElement>('wf-agent-id').placeholder = t.wfAgentIdPh
    $<HTMLInputElement>('wf-agent-name').placeholder = t.wfAgentNamePh
    $<HTMLInputElement>('wf-agent-cmd').placeholder = t.wfAgentCmdPh
    $<HTMLInputElement>('wf-agent-args').placeholder = t.wfAgentArgsPh
    $('wf-agent-add').textContent = t.addDomain
  }

  async refresh(): Promise<void> {
    const tab = await getActiveTabContext()
    if (tab?.url) {
      try {
        this.currentDomain = new URL(tab.url).hostname.toLowerCase()
      } catch {
        this.currentDomain = ''
      }
    } else {
      this.currentDomain = ''
    }
    this.renderLabels()

    if (this.subTab === 'shortcuts') await this.renderShortcuts()
    else if (this.subTab === 'schedules') await this.renderSchedules()
    else if (this.subTab === 'memory') await this.renderMemory()
    else await this.renderAgents()
  }

  private async renderShortcuts(): Promise<void> {
    const t = MESSAGES[this.lang]
    const box = $('wf-shortcuts-list')
    try {
      const res = await daemonFetchJson<{ shortcuts: ShortcutItem[] }>('/api/shortcuts')
      const list = res.shortcuts ?? []
      box.innerHTML = ''
      if (!list.length) {
        box.innerHTML = `<div class="empty-box">${escapeHtml(t.wfNoShortcuts)}</div>`
        return
      }
      for (const sc of list) {
        const card = document.createElement('div')
        card.className = 'card'
        const meta = sc.steps?.length ? `${sc.steps.length} steps` : 'script'
        card.innerHTML =
          `<div class="entry-head"><span class="ok">/${escapeHtml(sc.name)}</span>` +
          `<div class="head-actions">` +
          `<button class="fmt-btn primary wf-run-sc">${escapeHtml(t.wfRun)}</button>` +
          `<button class="step-del wf-del-sc" title="Delete">×</button>` +
          `</div></div>` +
          `<div class="detail">${escapeHtml(sc.description || meta)}</div>`

        const runBtn = card.querySelector<HTMLButtonElement>('.wf-run-sc')!
        runBtn.addEventListener('click', () => {
          runBtn.disabled = true
          runBtn.textContent = t.wfRunning
          void getActiveTabContext()
            .then((tab) =>
              daemonFetchJson('/api/shortcuts/run', {
                method: 'POST',
                body: { name: sc.name, ...(tab?.tabId !== undefined ? { tabId: tab.tabId } : {}) },
              }),
            )
            .then(() => {
              runBtn.textContent = t.wfRanOk
              setTimeout(() => {
                runBtn.textContent = t.wfRun
                runBtn.disabled = false
              }, 1100)
            })
            .catch(() => {
              runBtn.textContent = t.wfRun
              runBtn.disabled = false
            })
        })

        card.querySelector<HTMLButtonElement>('.wf-del-sc')!.addEventListener('click', () => {
          void daemonFetchJson(`/api/shortcuts?name=${encodeURIComponent(sc.name)}`, { method: 'DELETE' }).then(() => {
            this.onShortcutsChanged?.()
            void this.renderShortcuts()
          })
        })
        box.appendChild(card)
      }
    } catch {
      box.innerHTML = `<div class="muted">${escapeHtml(t.chatOfflineHint)}</div>`
    }
  }

  private syncScheduleAgentOptions(): void {
    const t = MESSAGES[this.lang]
    const sel = $<HTMLSelectElement>('wf-sched-agent')
    const prev = sel.value
    const avail = this.getAgents().filter((a) => a.available)
    sel.innerHTML = ''

    const autoOpt = document.createElement('option')
    autoOpt.value = ''
    autoOpt.textContent = t.wfAutoAgent
    sel.appendChild(autoOpt)

    for (const a of avail) {
      const opt = document.createElement('option')
      opt.value = a.id
      opt.textContent = a.name
      if (a.id === prev) opt.selected = true
      sel.appendChild(opt)
    }
  }

  private async renderSchedules(): Promise<void> {
    const t = MESSAGES[this.lang]
    const box = $('wf-schedules-list')
    this.syncScheduleAgentOptions()
    try {
      const res = await daemonFetchJson<{ schedules: ScheduleItem[] }>('/api/schedules')
      const list = res.schedules ?? []
      box.innerHTML = ''
      if (!list.length) {
        box.innerHTML = `<div class="empty-box">${escapeHtml(t.wfNoSchedules)}</div>`
        return
      }
      for (const task of list) {
        const card = document.createElement('div')
        card.className = 'card'
        const targetDesc = task.agentPrompt
          ? `Agent (${task.agentId || 'auto'}): ${task.agentPrompt}`
          : task.shortcut
            ? `/${task.shortcut}`
            : task.flowPath || 'script'
        const statusCls = task.lastStatus === 'error' ? 'error' : task.enabled ? 'ok' : 'muted'
        const metaParts = [
          task.runCount > 0 ? `${task.runCount} ${t.wfRunsUnit}` : '',
          task.lastRunAt ? fmtShortTime(task.lastRunAt) : '',
          task.lastDurationMs !== undefined ? `${(task.lastDurationMs / 1000).toFixed(1)}s` : '',
        ].filter(Boolean)

        let outputBlockHtml = ''
        const recent = Array.isArray(task.recentRuns) ? [...task.recentRuns].reverse() : []
        if (task.lastOutput || recent.length > 0) {
          const lines: string[] = []
          if (task.lastOutput) {
            lines.push(task.lastOutput)
          }
          if (recent.length > 1) {
            lines.push('---')
            for (const r of recent.slice(0, 5)) {
              const snippet = (r.error || r.output || r.status).replace(/\s+/g, ' ').slice(0, 140)
              lines.push(`[${fmtShortTime(r.ranAt)}] ${r.status.toUpperCase()} (${r.durationMs}ms): ${snippet}`)
            }
          }
          const summaryLabel = `${t.wfLastOutput}${metaParts.length ? ` · ${metaParts.join(' · ')}` : ''}`
          outputBlockHtml =
            `<details class="wf-output"><summary>${escapeHtml(summaryLabel)}</summary>` +
            `<pre>${escapeHtml(lines.join('\n'))}</pre></details>`
        }

        card.innerHTML =
          `<div class="entry-head"><span class="${statusCls}">${escapeHtml(task.name)} · ${escapeHtml(task.every)}</span>` +
          `<div class="head-actions">` +
          `<button class="fmt-btn wf-tog-sched">${escapeHtml(task.enabled ? t.wfEnabled : t.wfPaused)}</button>` +
          `<button class="fmt-btn primary wf-run-sched">${escapeHtml(t.wfRun)}</button>` +
          `<button class="step-del wf-del-sched" title="Delete">×</button>` +
          `</div></div>` +
          `<div class="detail">${escapeHtml(targetDesc)}${task.lastError ? ` · ERR: ${escapeHtml(task.lastError)}` : ''}</div>` +
          outputBlockHtml

        card.querySelector<HTMLButtonElement>('.wf-tog-sched')!.addEventListener('click', () => {
          void daemonFetchJson('/api/schedules', {
            method: 'PATCH',
            body: { id: task.id, enabled: !task.enabled },
          }).then(() => this.renderSchedules())
        })

        const runBtn = card.querySelector<HTMLButtonElement>('.wf-run-sched')!
        runBtn.addEventListener('click', () => {
          runBtn.disabled = true
          runBtn.textContent = t.wfRunning
          void daemonFetchJson('/api/schedules/run', { method: 'POST', body: { id: task.id } })
            .finally(() => {
              runBtn.disabled = false
              runBtn.textContent = t.wfRun
              void this.renderSchedules()
            })
        })

        card.querySelector<HTMLButtonElement>('.wf-del-sched')!.addEventListener('click', () => {
          void daemonFetchJson(`/api/schedules?id=${encodeURIComponent(task.id)}`, { method: 'DELETE' }).then(() =>
            this.renderSchedules(),
          )
        })
        box.appendChild(card)
      }
    } catch {
      box.innerHTML = `<div class="muted">${escapeHtml(t.chatOfflineHint)}</div>`
    }
  }

  private async handleAddSchedule(): Promise<void> {
    const t = MESSAGES[this.lang]
    const nameEl = $<HTMLInputElement>('wf-sched-name')
    const everyEl = $<HTMLInputElement>('wf-sched-every')
    const promptEl = $<HTMLInputElement>('wf-sched-prompt')
    const agentEl = $<HTMLSelectElement>('wf-sched-agent')
    const name = nameEl.value.trim()
    const every = everyEl.value.trim() || '1h'
    const agentPrompt = promptEl.value.trim()
    if (!name || !agentPrompt) {
      this.setFormError('wf-sched-error', t.wfSchedMissing)
      return
    }
    this.setFormError('wf-sched-error', '')
    try {
      await daemonFetchJson('/api/schedules', {
        method: 'POST',
        body: {
          name,
          every,
          agentPrompt,
          ...(agentEl.value ? { agentId: agentEl.value } : {}),
        },
      })
      nameEl.value = ''
      promptEl.value = ''
      await this.renderSchedules()
    } catch (err) {
      this.setFormError('wf-sched-error', err instanceof Error ? err.message : String(err))
    }
  }

  private async renderMemory(): Promise<void> {
    const t = MESSAGES[this.lang]
    const box = $('wf-memory-list')
    try {
      const res = await daemonFetchJson<{ memory: Record<string, Record<string, MemoryItem>> }>('/api/memory')
      const store = res.memory ?? {}
      const domains = Object.keys(store).sort((a, b) => {
        if (a === this.currentDomain) return -1
        if (b === this.currentDomain) return 1
        return a.localeCompare(b)
      })
      box.innerHTML = ''
      if (!domains.length) {
        box.innerHTML = `<div class="empty-box">${escapeHtml(t.wfNoMemory)}</div>`
        return
      }
      for (const domain of domains) {
        const entries = store[domain]
        for (const [key, item] of Object.entries(entries)) {
          const card = document.createElement('div')
          card.className = 'card'
          const badge = domain === this.currentDomain ? ` (${t.wfCurrentSite})` : ''
          card.innerHTML =
            `<div class="entry-head"><span class="info">${escapeHtml(domain + badge)} · ${escapeHtml(key)}</span>` +
            `<button class="step-del wf-del-mem" title="Delete">×</button></div>` +
            `<div class="detail">${escapeHtml(item.value)}${item.note ? ` — ${escapeHtml(item.note)}` : ''}</div>`
          card.querySelector<HTMLButtonElement>('.wf-del-mem')!.addEventListener('click', () => {
            void daemonFetchJson(
              `/api/memory?domain=${encodeURIComponent(domain)}&key=${encodeURIComponent(key)}`,
              { method: 'DELETE' },
            ).then(() => this.renderMemory())
          })
          box.appendChild(card)
        }
      }
    } catch {
      box.innerHTML = `<div class="muted">${escapeHtml(t.chatOfflineHint)}</div>`
    }
  }

  private async handleAddMemory(): Promise<void> {
    const t = MESSAGES[this.lang]
    const keyEl = $<HTMLInputElement>('wf-mem-key')
    const valEl = $<HTMLInputElement>('wf-mem-val')
    const key = keyEl.value.trim()
    const value = valEl.value.trim()
    if (!key || !value || !this.currentDomain) {
      this.setFormError('wf-mem-error', t.wfMemMissing)
      return
    }
    this.setFormError('wf-mem-error', '')
    try {
      await daemonFetchJson('/api/memory', {
        method: 'POST',
        body: { domain: this.currentDomain, key, value },
      })
      keyEl.value = ''
      valEl.value = ''
      await this.renderMemory()
    } catch (err) {
      this.setFormError('wf-mem-error', err instanceof Error ? err.message : String(err))
    }
  }

  private async renderAgents(): Promise<void> {
    const t = MESSAGES[this.lang]
    const box = $('wf-agents-list')
    try {
      const res = await daemonFetchJson<{ agents: DetectedAgentInfo[] }>('/api/agents')
      const list = res.agents ?? []
      box.innerHTML = ''
      if (!list.length) {
        box.innerHTML = `<div class="empty-box">${escapeHtml(t.chatNoAgents)}</div>`
        return
      }
      for (const agent of list) {
        const card = document.createElement('div')
        card.className = 'card'
        const badgeCls = agent.available ? 'ok' : 'muted'
        const customTag = !agent.builtin ? ` · ${escapeHtml(t.wfAgentCustomBadge)}` : ''
        const delBtnHtml = !agent.builtin ? `<button class="step-del wf-del-agent" title="Delete">×</button>` : ''
        card.innerHTML =
          `<div class="entry-head"><span class="${badgeCls}">${escapeHtml(agent.name)} [${escapeHtml(agent.protocol)}]${customTag}</span>` +
          `<div class="head-actions">` +
          `<button class="fmt-btn wf-test-agent">${escapeHtml(t.wfTest)}</button>` +
          delBtnHtml +
          `</div></div>` +
          `<div class="detail">${escapeHtml(agent.resolvedPath || `${agent.command} (${t.chatNotInstalled})`)}</div>` +
          `<div class="detail wf-agent-test-out" style="display:none"></div>`

        const testBtn = card.querySelector<HTMLButtonElement>('.wf-test-agent')!
        const testOut = card.querySelector<HTMLDivElement>('.wf-agent-test-out')!
        testBtn.addEventListener('click', () => {
          testBtn.disabled = true
          testBtn.textContent = t.wfTesting
          testOut.style.display = 'none'
          void daemonFetchJson<AgentTestResult>('/api/agents/test', {
            method: 'POST',
            body: { agentId: agent.id },
          })
            .then((r) => {
              testOut.style.display = 'block'
              testOut.className = `detail wf-agent-test-out ${r.ok ? 'ok' : 'error'}`
              testOut.textContent = r.ok
                ? `✓ ${r.detail || r.resolvedPath || 'OK'} (${r.durationMs}ms)`
                : `✕ ${r.error || 'Failed'} (${r.durationMs}ms)`
            })
            .catch((err) => {
              testOut.style.display = 'block'
              testOut.className = 'detail wf-agent-test-out error'
              testOut.textContent = `✕ ${err instanceof Error ? err.message : String(err)}`
            })
            .finally(() => {
              testBtn.disabled = false
              testBtn.textContent = t.wfTest
            })
        })

        const delBtn = card.querySelector<HTMLButtonElement>('.wf-del-agent')
        if (delBtn) {
          delBtn.addEventListener('click', () => {
            void daemonFetchJson(`/api/agents?id=${encodeURIComponent(agent.id)}`, { method: 'DELETE' }).then(() => {
              this.onAgentsChanged?.()
              void this.renderAgents()
            })
          })
        }

        box.appendChild(card)
      }
    } catch {
      box.innerHTML = `<div class="muted">${escapeHtml(t.chatOfflineHint)}</div>`
    }
  }

  private async handleAddAgent(): Promise<void> {
    const t = MESSAGES[this.lang]
    const idEl = $<HTMLInputElement>('wf-agent-id')
    const protoEl = $<HTMLSelectElement>('wf-agent-proto')
    const nameEl = $<HTMLInputElement>('wf-agent-name')
    const cmdEl = $<HTMLInputElement>('wf-agent-cmd')
    const argsEl = $<HTMLInputElement>('wf-agent-args')

    const id = idEl.value.trim()
    const protocol = (protoEl.value as AgentProtocol) || 'stdio'
    const name = nameEl.value.trim() || id
    const command = cmdEl.value.trim()
    const args = parseArgsInput(argsEl.value)

    if (!id || !command) {
      this.setFormError('wf-agent-error', t.wfAgentMissing)
      return
    }
    this.setFormError('wf-agent-error', '')
    try {
      await daemonFetchJson('/api/agents', {
        method: 'POST',
        body: {
          id,
          name,
          protocol,
          command,
          ...(args.length ? { args } : {}),
          ...(protocol === 'acp'
            ? { mcpInjection: 'acp-native' }
            : protocol === 'jsonl'
              ? { jsonlFormat: 'generic', mcpInjection: 'env-only' }
              : { mcpInjection: 'env-only' }),
        },
      })
      idEl.value = ''
      nameEl.value = ''
      cmdEl.value = ''
      argsEl.value = ''
      this.onAgentsChanged?.()
      await this.renderAgents()
    } catch (err) {
      this.setFormError('wf-agent-error', err instanceof Error ? err.message : String(err))
    }
  }
}
