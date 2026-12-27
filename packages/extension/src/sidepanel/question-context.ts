import { isRestrictedUrl, type AgentActiveTabContext, type AgentPermissionMode } from '@browserpilot/protocol'
import { getDaemonConnection, type DaemonConnectionInfo } from './api.js'
import { identifyPage } from './flow-model.js'

/** An answer continues the original task. Keep a digest, never the original URL,
 * form data, pinned text, or a daemon credential in the conversation history. */
export interface QuestionContext {
  runId: string
  agentId: string
  sessionId?: string
  permissionMode: AgentPermissionMode
  includePageContext: boolean
  clientId: string
  tabId: number
  pageDigest: string
  host?: string
}

async function readTab(tabId: number): Promise<AgentActiveTabContext | undefined> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  if (!tab?.url || tab.id !== tabId || tab.pendingUrl || isRestrictedUrl(tab.url)) return
  return { tabId, url: tab.url, title: tab.title }
}

export async function rememberQuestion(
  connection: DaemonConnectionInfo | null, tabId: number,
  context: Pick<QuestionContext, 'runId' | 'agentId' | 'sessionId' | 'permissionMode' | 'includePageContext'>,
): Promise<QuestionContext | null> {
  if (!connection?.clientId || !context.agentId || !context.sessionId) return null
  // The agent may have navigated the original tab during its turn.
  const page = await identifyPage(connection, await readTab(tabId))
  if (!page?.pageDigest) return null
  return {
    ...context, tabId, clientId: page.clientId, pageDigest: page.pageDigest,
    ...(context.includePageContext && { host: page.host }),
  }
}

export async function questionPage(context: QuestionContext | null, zh: boolean) {
  const connection = await getDaemonConnection()
  if (context && context.clientId === connection?.clientId && Number.isSafeInteger(context.tabId)) {
    const tab = await readTab(context.tabId)
    const current = await identifyPage(connection, tab)
    if (tab && current?.pageDigest && current.pageDigest === context.pageDigest) return tab
  }
  throw new Error(zh ? '原网页已变化或连接已失效，回答未发送。' : 'The original page or connection changed. Answer not sent.')
}

export function questionLabel(context: QuestionContext | null | undefined, zh: boolean) {
  if (!context) return undefined
  const tab = (zh ? '标签页 ' : 'Tab ') + context.tabId
  const mode = context.permissionMode === 'auto' ? zh ? '完全放行' : 'Auto'
    : context.permissionMode === 'ask' ? zh ? '需确认' : 'Ask' : zh ? '仅浏览器' : 'Browser only'
  const label = context.host || (zh ? '原标签页' : 'Original tab')
  return { text: label, title: [tab, context.host, context.agentId, mode].filter(Boolean).join(' · '), mode }
}
