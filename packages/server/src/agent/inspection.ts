import { createHash, randomBytes } from 'node:crypto'
import type { AgentChatRequest } from '@browserpilot/protocol'
import { createMountedMcpHttpHandler, resolveMcpToolDefinitions } from '../mcp.js'
import { executeTool, type ToolExecutionResult, type ToolRuntimeContext } from '../tools.js'

export interface InspectionLease {
  token: string
  close(): Promise<void>
}

/** One credential, MCP session pool and original target per diagnosis. Revoke at turn end. */
export async function openInspection(req: AgentChatRequest, ctx: ToolRuntimeContext, maxBodyBytes: number) {
  const clientId = req.clientId
  const tabId = req.activeTab?.tabId
  if (!clientId || typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || !req.inspectPageDigest) {
    throw new Error('Select the failed page before inspecting it.')
  }
  const manager = ctx.getManager(clientId)
  const tab = await manager.getOrAttachTab(tabId, { noGroup: true })
  const version = tab.page.navigationToken
  let closed = false
  const checkPage = async () => {
    const { url } = await tab.page.getUrlAndTitle()
    if (closed || ctx.getManager(clientId) !== manager || tab.page.navigationToken !== version ||
        !/^https?:\/\//.test(url) || createHash('sha256').update(url).digest('hex') !== req.inspectPageDigest) {
      throw new Error('The failed page has changed. Inspect it again from Tasks.')
    }
  }
  await checkPage()
  const tools = resolveMcpToolDefinitions({}, 'browser-only').filter(
    t => t.name === 'browser_snapshot' || t.name === 'browser_find')
  const denied = (message: string): ToolExecutionResult => ({ isError: true, content: [{ type: 'text', text: message }] })
  const callTool = async (name: string, args: Record<string, unknown>): Promise<ToolExecutionResult> => {
    if (!tools.some(t => t.name === name) || (args.clientId !== undefined && args.clientId !== clientId) ||
        (args.tabId !== undefined && args.tabId !== tabId) || args.browser !== undefined || args.profile !== undefined) {
      return denied('Inspection only supports browser_snapshot and browser_find on the failed page.')
    }
    try {
      await checkPage()
      const result = await executeTool(ctx, name, {
        ...args, clientId, tabId, sessionId: undefined,
        ...(name === 'browser_snapshot' && { showDiffSinceLastCall: false }),
      })
      await checkPage()
      return result
    } catch {
      return denied('The original page is no longer available for inspection.')
    }
  }
  const mcp = createMountedMcpHttpHandler({ advertisedTools: tools, callTool, maxBodyBytes })
  return {
    token: randomBytes(32).toString('hex'), mcp, callTool,
    async close() {
      closed = true
      await mcp.close()
    },
  }
}
