import type {
  AgentActiveTabContext,
  AgentChatRequest,
  AgentPermissionDecision,
  AgentStreamEvent,
  DetectedAgentInfo,
} from '@browserpilot/protocol'

export interface DaemonConnectionInfo {
  httpUrl: string
  token: string
  version?: string
  clientId?: string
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

export async function daemonFetchJson<T>(
  route: string,
  init: { method?: string; body?: unknown; keepalive?: boolean } = {},
): Promise<T> {
  const conn = await getDaemonConnection()
  if (!conn) throw new Error('BrowserPilot local daemon is offline')
  const res = await fetch(`${conn.httpUrl}${route}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${conn.token}`,
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    keepalive: init.keepalive,
  })
  const data = (await res.json()) as T & { error?: string }
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`)
  }
  return data
}

export async function fetchDetectedAgents(): Promise<DetectedAgentInfo[]> {
  const res = await daemonFetchJson<{ agents: DetectedAgentInfo[] }>('/api/agents')
  return res.agents ?? []
}

export async function cancelAgentRun(runId: string, keepalive = false): Promise<void> {
  await daemonFetchJson('/api/agent/cancel', { method: 'POST', body: { runId }, keepalive }).catch(() => {})
}

export async function submitAgentPermission(decision: AgentPermissionDecision): Promise<void> {
  await daemonFetchJson('/api/agent/permission', { method: 'POST', body: decision })
}

export async function streamDaemonChat(
  req: AgentChatRequest,
  onEvent: (event: AgentStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const conn = await getDaemonConnection()
  if (!conn) throw new Error('BrowserPilot local daemon is offline')

  const res = await fetch(`${conn.httpUrl}/api/agent/chat`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${conn.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(req),
    signal,
  })
  if (!res.ok || !res.body) {
    let errText = `HTTP ${res.status}`
    try {
      const data = (await res.json()) as { error?: string }
      if (data.error) errText = data.error
    } catch {}
    throw new Error(errText)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const chunks = buffer.split('\n\n')
      buffer = chunks.pop() ?? ''
      for (const chunk of chunks) {
        const dataLine = chunk.split('\n').find((l) => l.startsWith('data:'))
        if (!dataLine) continue
        try {
          onEvent(JSON.parse(dataLine.slice(5).trim()) as AgentStreamEvent)
        } catch {}
      }
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {}
  }
}
