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

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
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
 * Side Panel manager for Saved Shortcuts (Flows tab) and Local/Custom CLI Agents
 * (inside Settings -> Local & Custom Agents drawer).
 */
export class SidePanelWorkflowsController {
  private lang: ExtensionLanguage = 'zh'
  private initialized = false
  private onShortcutsChanged?: () => void
  private onAgentsChanged?: () => void
  private onOpenRecorder?: () => void

  constructor(
    onShortcutsChanged?: () => void,
    onAgentsChanged?: () => void,
    onOpenRecorder?: () => void,
  ) {
    this.onShortcutsChanged = onShortcutsChanged
    this.onAgentsChanged = onAgentsChanged
    this.onOpenRecorder = onOpenRecorder
  }

  init(): void {
    if (this.initialized) return
    this.initialized = true

    $('wf-agent-add')?.addEventListener('click', () => {
      void this.handleAddAgent()
    })

    $('sec-agents-drawer')?.addEventListener('toggle', (ev) => {
      const details = ev.currentTarget as HTMLDetailsElement
      if (details.open) {
        void this.refreshAgents()
      }
    })
  }

  setLanguage(lang: ExtensionLanguage): void {
    this.lang = lang
    this.renderLabels()
  }

  private setFormError(message: string): void {
    const el = $('wf-agent-error')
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
    const heading = $('wf-agent-heading')
    if (heading) heading.textContent = t.wfAddAgent
    const idEl = $<HTMLInputElement>('wf-agent-id')
    if (idEl) idEl.placeholder = t.wfAgentIdPh
    const nameEl = $<HTMLInputElement>('wf-agent-name')
    if (nameEl) nameEl.placeholder = t.wfAgentNamePh
    const cmdEl = $<HTMLInputElement>('wf-agent-cmd')
    if (cmdEl) cmdEl.placeholder = t.wfAgentCmdPh
    const argsEl = $<HTMLInputElement>('wf-agent-args')
    if (argsEl) argsEl.placeholder = t.wfAgentArgsPh
    const addBtn = $('wf-agent-add')
    if (addBtn) addBtn.textContent = t.addDomain
  }

  async refreshShortcuts(): Promise<void> {
    this.renderLabels()
    const t = MESSAGES[this.lang]
    const box = $('wf-shortcuts-list')
    if (!box) return
    try {
      const res = await daemonFetchJson<{ shortcuts: ShortcutItem[] }>('/api/shortcuts')
      const list = res.shortcuts ?? []
      box.innerHTML = ''
      if (!list.length) {
        box.innerHTML =
          `<div class="empty-box">` +
          `<div>${escapeHtml(t.wfNoShortcuts)}</div>` +
          `<button type="button" class="fmt-btn primary empty-cta wf-go-record">${escapeHtml(t.wfStartRecordingCta)}</button>` +
          `</div>`
        box.querySelector<HTMLButtonElement>('.wf-go-record')?.addEventListener('click', () => {
          this.onOpenRecorder?.()
        })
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
            void this.refreshShortcuts()
          })
        })
        box.appendChild(card)
      }
    } catch {
      box.innerHTML = `<div class="muted">${escapeHtml(t.chatOfflineHint)}</div>`
    }
  }

  async refreshAgents(): Promise<void> {
    this.renderLabels()
    const t = MESSAGES[this.lang]
    const box = $('wf-agents-list')
    if (!box) return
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
              void this.refreshAgents()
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
    if (!idEl || !protoEl || !nameEl || !cmdEl || !argsEl) return

    const id = idEl.value.trim()
    const protocol = (protoEl.value as AgentProtocol) || 'stdio'
    const name = nameEl.value.trim() || id
    const command = cmdEl.value.trim()
    const args = parseArgsInput(argsEl.value)

    if (!id || !command) {
      this.setFormError(t.wfAgentMissing)
      return
    }
    this.setFormError('')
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
      await this.refreshAgents()
    } catch (err) {
      this.setFormError(err instanceof Error ? err.message : String(err))
    }
  }
}
