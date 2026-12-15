import type { DemoSession, ExtensionLanguage } from '@browserpilot/protocol'
import { DaemonHttpError, daemonFetchJson, getActiveTabContext, getDaemonConnection } from './api.js'
import { previewFlow, type FlowPreview, type FlowTarget } from './flow-model.js'

const key = 'bp_demo_verified_v1'

export function demoVerified(): boolean {
  try { return localStorage.getItem(key) === '1' } catch { return false }
}

export function rememberDemo(): void {
  try { localStorage.setItem(key, '1') } catch { /* Storage can be disabled. */ }
}

export async function openDemo(language: ExtensionLanguage): Promise<{ flow: FlowPreview; target: FlowTarget }> {
  const [connection, previous] = await Promise.all([getDaemonConnection(), getActiveTabContext()])
  if (!connection?.clientId) throw new DaemonHttpError(503)
  const { clientId, tabId, pageDigest, title, flow } = await daemonFetchJson<DemoSession>('/api/demo/open', {
    connection, method: 'POST', body: { clientId: connection.clientId, language },
  })
  if (clientId !== connection.clientId || !Number.isSafeInteger(tabId) || !/^[a-f0-9]{64}$/.test(pageDigest) ||
      !flow?.revision || flow.name !== 'demo-orders' || !Array.isArray(flow.steps) ||
      flow.steps.map((s) => s.action).join(',') !== 'click,assert_text,assert_text') {
    throw new Error('Unconfirmed demo')
  }
  return {
    target: { clientId, tabId, pageDigest, title, host: '127.0.0.1' },
    flow: { ...previewFlow(flow), demo: { language, returnTabId: previous?.tabId === tabId ? undefined : previous?.tabId } },
  }
}

export function demoOpenError(status: number, lang: ExtensionLanguage): string {
  const zh = lang === 'zh'
  if (status === 403) return zh ? '请检查浏览器控制是否暂停，以及站点规则是否允许访问 127.0.0.1。'
    : 'Check whether browser control is paused and whether site rules allow 127.0.0.1.'
  if (status === 404) return zh ? '本地服务暂不支持示例。请更新 BrowserPilot 并重启本地服务。'
    : 'Update BrowserPilot and restart the daemon to use the local demo.'
  if (status === 503) return zh ? '未连接到此浏览器。请先重连本地服务。' : 'Reconnect to the local daemon in this browser.'
  return zh ? '未能确认示例页。请检查连接和当前标签页后重试。' : 'Could not confirm the demo. Check the connection and active tab, then try again.'
}
