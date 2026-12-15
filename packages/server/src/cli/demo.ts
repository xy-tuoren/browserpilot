import { startDemoSite } from '../demo-page.js'
import type { DaemonClient } from '../client.js'

export type PageReadCheck =
  | { status: 'not-tested' }
  | { status: 'passed'; title: string }
  | { status: 'failed'; error: string }

/** Read a fresh loopback page through the actual browser bridge. Never navigate an existing tab. */
export async function checkDemoPage(client: Pick<DaemonClient, 'callTool'>, clientId: string): Promise<PageReadCheck> {
  let site: Awaited<ReturnType<typeof startDemoSite>> | undefined
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool(name, { ...args, clientId })
    if (result.isError) throw new Error(result.content[0]?.text || `${name} failed`)
    return result
  }

  try {
    site = await startDemoSite('en', 'smoke')
    const { url, title, pendingLabel } = site
    const opened = await tool('browser_open_tab', { url, background: true, noGroup: true })
    const tabId = opened.meta?.tabId
    if (typeof tabId !== 'number') throw new Error('Could not confirm the demo tab. Check the browser before retrying.')
    try {
      const snapshot = await tool('browser_snapshot', { tabId, showDiffSinceLastCall: false })
      if (opened.meta?.url !== url || opened.meta?.title !== title ||
          !snapshot.content.some(({ text }) => text?.includes(pendingLabel))) {
        throw new Error('Could not read the local demo page through the browser bridge.')
      }
      return { status: 'passed', title: opened.meta.title }
    } finally {
      await tool('browser_close_tab', { tabId })
    }
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) }
  } finally {
    site?.close()
  }
}
