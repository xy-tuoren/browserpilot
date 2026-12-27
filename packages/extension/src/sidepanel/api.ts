import type {
  AgentActiveTabContext,
  AgentChatRequest,
  AgentPermissionDecision,
  AgentStreamEvent,
  DetectedAgentInfo,
  ExtensionLanguage,
  ResolvedBrowserTarget,
  ShortcutStreamEvent,
} from '@browserpilot/protocol'
import { isRestrictedUrl, readAgentEventStream, readShortcutEventStream } from '@browserpilot/protocol'
import { MESSAGES } from '../i18n.js'

export interface DaemonConnectionInfo {
  httpUrl: string
  token: string
  version?: string
  clientId?: string
  browser?: string
  profile?: string
}

export function safeSendMessage<T = unknown>(message: unknown): Promise<T | null> {
  try {
    return Promise.resolve(chrome.runtime.sendMessage(message) as Promise<T>).catch(() => null)
  } catch {
    return Promise.resolve(null)
  }
}

export async function getDaemonConnection(): Promise<DaemonConnectionInfo | null> {
  return await safeSendMessage<DaemonConnectionInfo>({ type: 'browserpilot:get-daemon-connection' })
}

export async function getActiveTabContext(): Promise<AgentActiveTabContext | null> {
  return await safeSendMessage<AgentActiveTabContext>({ type: 'browserpilot:get-active-tab-context' })
}

/** A closed or navigated selection must never fall back to another active tab. */
export async function getChosenPage(selected: AgentActiveTabContext | null): Promise<AgentActiveTabContext | null> {
  if (selected?.tabId === undefined || !selected.url) return null
  const tab = await chrome.tabs.get(selected.tabId).catch(() => null)
  if (!tab || tab.id !== selected.tabId || tab.url !== selected.url || tab.pendingUrl || isRestrictedUrl(tab.url)) return null
  return { tabId: tab.id, url: tab.url, title: tab.title }
}

export class DaemonHttpError extends Error {
  constructor(readonly status: number, message?: string) {
    super(message || 'HTTP ' + status)
  }
}

export async function daemonFetchJson<T>(
  route: string,
  init: { method?: string; body?: unknown; keepalive?: boolean; connection?: DaemonConnectionInfo; signal?: AbortSignal } = {},
): Promise<T> {
  const conn = init.connection ?? await getDaemonConnection()
  if (!conn) throw new Error('BrowserPilot local daemon is offline')
  const res = await fetch(`${conn.httpUrl}${route}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${conn.token}`,
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    keepalive: init.keepalive,
    signal: init.signal,
  })
  if (!res.ok) {
    const data = await res.json().catch(() => null) as { error?: string } | null
    throw new DaemonHttpError(res.status, data?.error)
  }
  return await res.json() as T
}

export type PanelShortcutResult = Extract<ShortcutStreamEvent, { type: 'finish' }> |
  { type: 'legacy'; status: 'done' | 'failed'; output: string }
export type PanelRunMode = { kind: 'run' | 'step' } | { kind: 'recheck'; index: number }

/** Never resend this request, including when a daemon returns the older JSON response. */
export async function runPanelShortcut(
  request: ResolvedBrowserTarget & { name: string; revision?: string; pageDigest?: string; mode: PanelRunMode; demo?: boolean; inputs?: Record<string, string> },
  connection: DaemonConnectionInfo,
  lang: ExtensionLanguage,
  onProgress: (event: Exclude<ShortcutStreamEvent, { type: 'finish' }>) => void,
): Promise<PanelShortcutResult> {
  const t = MESSAGES[lang]
  const { mode, demo, ...body } = request
  const res = await fetch(connection.httpUrl + (demo ? '/api/demo/' : '/api/shortcuts/') + mode.kind, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + connection.token,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(mode.kind === 'recheck' ? { ...body, index: mode.index } : body),
  })
  if (res.ok && res.headers.get('content-type')?.startsWith('text/event-stream') && res.body) {
    return readShortcutEventStream(res.body.getReader(), onProgress, t.wfUnknown)
  }

  const response = await res.json() as {
    ok?: boolean
    reason?: string
    result?: { content?: Array<{ text?: string }>; isError?: boolean }
  }
  if (res.status === 409 && response?.reason === 'busy') {
    return { type: 'legacy', status: 'failed', output: lang === 'zh' ? '此页面已有快捷流在运行。' : 'A flow is already running on this tab.' }
  }
  if (res.status >= 400 && res.status < 500) return { type: 'legacy', status: 'failed', output: t.wfTargetMissing }
  if (demo) throw new Error(t.wfUnknown)
  const content = response?.result?.content
  const output = Array.isArray(content) ? content.map((item) => item?.text).filter(Boolean).join('\n') : ''
  if (response?.ok === false || response?.result?.isError) {
    return { type: 'legacy', status: 'failed', output: output ? t.wfRunFailed + ' · ' + output : t.wfRunFailed }
  }
  if (!res.ok || response?.ok !== true || !Array.isArray(content) || !content.length) throw new Error(t.wfUnknown)
  return { type: 'legacy', status: 'done', output: output || t.wfRanOk }
}

export async function fetchDetectedAgents(): Promise<DetectedAgentInfo[]> {
  const res = await daemonFetchJson<{ agents: DetectedAgentInfo[] }>('/api/agents')
  return res.agents ?? []
}

export async function cancelAgentRun(runId: string, keepalive = false): Promise<boolean> {
  const reply = await daemonFetchJson<{ cancelled: boolean }>('/api/agent/cancel', {
    method: 'POST', body: { runId }, keepalive, signal: AbortSignal.timeout(5000),
  }).catch(() => null)
  return reply?.cancelled === true
}

export async function submitAgentPermission(decision: AgentPermissionDecision): Promise<boolean> {
  // The daemon also returns HTTP 200 for a request it no longer has.
  const result = await daemonFetchJson<{ ok: boolean; resolved: boolean }>('/api/agent/permission', {
    method: 'POST', body: decision, signal: AbortSignal.timeout(10_000),
  })
  if (result?.ok !== true || typeof result.resolved !== 'boolean') throw new Error('Invalid permission acknowledgement')
  return result.resolved
}

export async function streamDaemonChat(
  req: AgentChatRequest,
  onEvent: (event: AgentStreamEvent) => void,
  signal: AbortSignal,
  lang: ExtensionLanguage = 'zh',
): Promise<void> {
  const conn = await getDaemonConnection()
  const t = MESSAGES[lang]
  if (!conn?.clientId || req.activeTab?.tabId === undefined ||
      (req.clientId && req.clientId !== conn.clientId)) throw new Error(t.wfTargetMissing)

  // Older daemons must reject scoped requests they cannot verify.
  const endpoint = req.inspectPageDigest ? 'inspect' : req.replyPageDigest ? 'reply' : 'chat'
  const res = await fetch(`${conn.httpUrl}/api/agent/${endpoint}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${conn.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ...req, clientId: conn.clientId }),
    signal,
  }).catch((err) => {
    if (signal.aborted) throw err
    throw new Error(t.wfUnknown, { cause: err })
  })
  if (!res.ok || !res.body) {
    if (req.replyPageDigest && res.status === 409) {
      throw new Error(lang === 'zh' ? '原网页已变化，回答未发送。' : 'The original page changed. Answer not sent.')
    }
    if (req.replyPageDigest && res.status === 404) {
      throw new Error(lang === 'zh' ? '请先更新本地服务，再发送回答。' : 'Update the local service before answering.')
    }
    if (req.inspectPageDigest && res.status === 404) {
      throw new Error(lang === 'zh' ? '请先更新本地服务，再使用只读排查。' : 'Update the local service to inspect a page.')
    }
    let errText = `HTTP ${res.status}`
    try {
      const data = (await res.json()) as { error?: string }
      if (data.error) errText = data.error
    } catch {}
    throw new Error(errText)
  }

  await readAgentEventStream(res.body.getReader(), onEvent, t.wfUnknown)
}
