import { createHash } from 'node:crypto'
import { isUrlAllowedByDomainRules, type DemoSession, type ExtensionLanguage } from '@browserpilot/protocol'
import { demoShortcut, startDemoSite } from './demo-page.js'
import { HttpRequestError } from './http-utils.js'
import { shortcutRevision } from './shortcut-run.js'
import { executeTool, type ToolRuntimeContext } from './tools.js'

interface DemoTab {
  tabId: number
  site: Awaited<ReturnType<typeof startDemoSite>>
  pageDigest: string
  unsubscribe?: () => void
}

/** One temporary, privately served example per browser. No shortcut files or user URLs. */
export class DemoSessions {
  private readonly tabs = new Map<string, DemoTab>()
  private readonly opening = new Set<string>()

  async open(ctx: ToolRuntimeContext, clientId: string, language: ExtensionLanguage): Promise<DemoSession> {
    if (!ctx.listClients().some((client) => client.clientId === clientId)) {
      throw new HttpRequestError(409, 'The selected browser is no longer connected.')
    }
    if (this.opening.has(clientId)) throw new HttpRequestError(409, 'A demo is already opening.')
    this.opening.add(clientId)
    try {
      const manager = ctx.getManager(clientId)
      const transport = manager.getTransport()
      const config = await transport.getExtensionConfig?.()
      if (config && (config.paused || !isUrlAllowedByDomainRules('http://127.0.0.1/', config.domainRules))) {
        throw new HttpRequestError(403, 'The extension is paused or disallows the local demo.')
      }
      const previous = this.tabs.get(clientId)
      const reuse = previous && previous.site.language === language && (await manager.listTabs())
        .some((tab) => tab.tabId === previous.tabId && tab.url === previous.site.url)
      if (!reuse) this.remove(clientId)
      const site = reuse ? previous.site : await startDemoSite(language)
      try {
        const result = reuse
          ? await executeTool(ctx, 'browser_select_tab', { clientId, tabId: previous.tabId })
          : await executeTool(ctx, 'browser_open_tab', { clientId, url: site.url, active: true, noGroup: true })
        const tabId = result.meta?.tabId
        if (result.isError || typeof tabId !== 'number' || result.meta?.url !== site.url ||
            result.meta?.title !== site.title || !ctx.listClients().some((c) => c.clientId === clientId)) {
          throw new HttpRequestError(422, 'Could not confirm the local demo tab.')
        }
        const pageDigest = createHash('sha256').update(site.url).digest('hex')
        if (!reuse) {
          const unsubscribe = transport.onTabDetached?.((id) => {
            if (id === tabId && this.tabs.get(clientId)?.site === site) this.remove(clientId)
          })
          this.tabs.set(clientId, { tabId, site, pageDigest, unsubscribe })
        }
        const demo = demoShortcut(language)
        const steps = demo.steps.map(({ action, target }) => ({ action, target }))
        return {
          clientId, tabId, title: site.title, pageDigest,
          flow: { name: demo.name, description: demo.description, revision: shortcutRevision(demo), steps },
        }
      } catch (error) {
        if (!reuse) site.close()
        throw error
      }
    } finally {
      this.opening.delete(clientId)
    }
  }

  resolve(clientId: string, tabId: number, pageDigest: string | undefined, revision: string | undefined, name: unknown) {
    const demo = this.tabs.get(clientId)
    if (demo?.tabId !== tabId || demo.pageDigest !== pageDigest) {
      throw new HttpRequestError(409, 'Reopen the local demo in this browser.')
    }
    const flow = demoShortcut(demo.site.language)
    if (name !== flow.name || revision !== shortcutRevision(flow)) {
      throw new HttpRequestError(409, 'The demo definition does not match.')
    }
    return flow
  }

  remove(clientId: string): void {
    const demo = this.tabs.get(clientId)
    if (!demo) return
    this.tabs.delete(clientId)
    demo.unsubscribe?.()
    demo.site.close()
  }

  close(): void {
    for (const clientId of this.tabs.keys()) this.remove(clientId)
  }
}
