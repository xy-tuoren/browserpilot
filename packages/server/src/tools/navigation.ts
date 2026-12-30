import { assertNoPendingUserInput, waitForPageLoad, type BrowserPilotTab } from '@browserpilot/core'
import { wrapUntrustedPageContent, type TabGroupColor } from '@browserpilot/protocol'
import { actionResult, observePage } from './observation.js'
import { assertBrowserOnlyUrl, isBrowserOnlyUrl } from './access-policy.js'
import {
  formatFeedbackSuffix,
  normalizeNavigationUrl,
  textResult,
  type ToolDefinition,
  type ToolDispatchContext,
  type ToolExecutionResult,
} from './types.js'

export const NAVIGATION_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'browser_tabs',
    description: 'List all open Chrome tabs with tabId, URL, title, group, active state, and CDP attach status.',
    inputSchema: { type: 'object', properties: { clientId: { type: 'string' } } },
  },
  {
    name: 'browser_tabs_context',
    description:
      'Read context across multiple open tabs in parallel (summary, markdown, or interactive snapshot in 1 call), or organize/group/ungroup Chrome tabs into Tab Groups by domain or topic.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read_all', 'group', 'ungroup', 'organize'], description: 'Action (default read_all)' },
        tabIds: { type: 'array', items: { type: 'number' }, description: 'Optional specific tab IDs. Without IDs, organize skips already grouped tabs.' },
        tabGroup: { type: 'string', description: 'Filter read_all by Chrome Tab Group name' },
        urlContains: { type: 'string', description: 'Filter read_all by URL or title substring' },
        mode: { type: 'string', enum: ['summary', 'markdown', 'snapshot'], description: 'Content mode for read_all (default summary)' },
        maxTabs: { type: 'number', description: 'Max tabs to read in parallel (default 8)' },
        maxCharsPerTab: { type: 'number', description: 'Max chars per tab (default 1800 for summary)' },
        title: { type: 'string', description: 'Tab Group title when action=group' },
        color: { type: 'string', description: 'Tab Group color when action=group' },
        collapsed: { type: 'boolean', description: 'Collapse group when action=group' },
        strategy: { type: 'string', enum: ['domain', 'topic'], description: 'Auto-grouping strategy for action=organize (default domain)' },
        minGroupSize: { type: 'number', description: 'Min tabs per auto-created group (default 2)' },
        collapseOthers: { type: 'boolean', description: 'Collapse inactive groups during organize' },
        clientId: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_find',
    description:
      'Find a control by English or Chinese description across DOM, shadow roots and frames. Returns ranked live refs.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural-language description of the element to locate' },
        limit: { type: 'number', description: 'Max matches to return (default 8)' },
        viewportOnly: { type: 'boolean', description: 'Only return elements visible in the current viewport' },
        frame: { type: 'string', description: 'One frame by ID, unique name, URL or iframe selector chain' },
        includeIframes: { type: 'boolean', description: 'Search child documents (default true)' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['query'],
    },
  },
  {
    name: 'browser_frames',
    description: 'List all frames and iframes (both same-origin and cross-origin OOPIF) in the active tab.',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'number' }, sessionId: { type: 'string' } },
    },
  },
  {
    name: 'browser_open_tab',
    description: 'Open a URL. In Chrome, reuse an idle exact match in this window if unclaimed or already in this task. Keep reused pages open.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to open (default about:blank)' },
        reuse: { type: 'boolean', description: 'Set false to force a new tab, e.g. to compare two copies.' },
        returnSnapshot: { type: 'boolean', description: 'Include the initial page and refs (up to 8000 chars)' },
        active: { type: 'boolean', description: 'Focus the new tab (default true)' },
        background: { type: 'boolean', description: 'Open in background without stealing window focus (alias for active: false)' },
        noGroup: { type: 'boolean', description: 'Do not place the tab into a Chrome Tab Group' },
        tabGroup: { type: 'string', description: 'Only for a named group requested by the user. Omit for automatic grouping by active task.' },
        tabGroupColor: { type: 'string', description: 'Optional Tab Group color' },
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_close_tab',
    description: 'Close a tab by tabId.',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'number' } },
      required: ['tabId'],
    },
  },
  {
    name: 'browser_select_tab',
    description: 'Focus and auto-attach an existing Chrome tab by tabId or URL/title substring.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        urlContains: { type: 'string' },
        tabGroup: { type: 'string', description: 'Omit unless the user requests a separate group.' },
        noGroup: { type: 'boolean', description: 'Skip grouping when attaching' },
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_navigate',
    description: 'Navigate a tab to a URL and wait for load, returning URL, title, and any console/network errors.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
        returnSnapshot: { type: 'boolean', description: 'Include the new page and refs (up to 8000 chars)' },
        waitUntil: { type: 'string', enum: ['none', 'domcontentloaded', 'load', 'networkidle'] },
        timeoutMs: { type: 'number' },
      },
      required: ['url'],
    },
  },
  {
    name: 'browser_history',
    description: 'Reload the page or navigate browser history back/forward.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['reload', 'back', 'forward'] },
        ignoreCache: { type: 'boolean' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_snapshot',
    description:
      'Read an accessibility snapshot with actionable refs (e1, e2...).',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
        search: { type: 'string', description: 'Filter lines by substring/regex' },
        scope: { type: 'string', description: 'Selector or ref to scope subtree' },
        frame: { type: 'string', description: 'Iframe locator (e.g. iframe#outer >> iframe#inner), frameId, name, or URL' },
        interactiveOnly: {
          type: 'boolean',
          description: 'Interactive elements & landmarks only (~70% fewer tokens)',
        },
        viewportOnly: {
          type: 'boolean',
          description: 'Visible viewport only for large tables and feeds',
        },
        maxChars: {
          type: 'number',
          description: 'Limit including headers, before wrapping (32000, search unlimited, 0 disables)',
        },
        showDiffSinceLastCall: { type: 'boolean', description: 'Diff since last snapshot (default true)' },
        includeText: { type: 'boolean' },
        includeIframes: { type: 'boolean' },
        wrapUntrusted: {
          type: 'boolean',
          description: 'Wrap output in <untrusted_page_content> boundary',
        },
        tabGroup: { type: 'string', description: 'Omit unless the user requests a separate group.' },
        noGroup: { type: 'boolean', description: 'Skip grouping when attaching' },
      },
    },
  },
  {
    name: 'browser_screenshot',
    description:
      'Capture a CSS-scaled page or region. Use grid or zoom for canvas and PDF targets.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
        fullPage: { type: 'boolean' },
        format: { type: 'string', enum: ['png', 'jpeg', 'webp'] },
        quality: { type: 'number' },
        maxDimension: { type: 'number', description: 'Downscale longest edge to save vision tokens (default 1440)' },
        path: { type: 'string', description: 'Local output file' },
        grid: { type: 'boolean', description: 'Overlay CSS pixel coordinates' },
        gridStep: { type: 'number', description: 'Grid spacing in CSS pixels (default 200, or 50 when zoomed)' },
        clip: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } },
        },
        zoom: {
          type: 'object',
          description: 'Crop and enlarge a viewport region',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
            scale: { type: 'number' },
          },
          required: ['x', 'y', 'width', 'height'],
        },
      },
    },
  },
  {
    name: 'browser_labeled_screenshot',
    description:
      'Capture a Vimium-style Set-of-Mark screenshot overlaid with color-coded ref labels (e1, e2...) synchronized with the AXTree snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
        maxLabels: { type: 'number' },
        maxDimension: { type: 'number' },
        path: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_clean_html',
    description: 'Extract stripped semantic HTML (removes scripts/styles/empty wrappers) with optional search and diffing.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
        selector: { type: 'string' },
        search: { type: 'string' },
        showDiffSinceLastCall: { type: 'boolean' },
        includeStyles: { type: 'boolean' },
        wrapUntrusted: { type: 'boolean' },
      },
    },
  },
  {
    name: 'browser_markdown',
    description: 'Extract main article/page content as clean Readability-style Markdown.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
        search: { type: 'string' },
        showDiffSinceLastCall: { type: 'boolean' },
        wrapUntrusted: { type: 'boolean' },
      },
    },
  },
  {
    name: 'browser_inspect_element',
    description: 'Inspect an element box, scroll overflow, visibility, input state, ARIA attributes, and computed styles.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Snapshot ref (e.g. e5) or CSS selector' },
        properties: { type: 'array', items: { type: 'string' } },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['target'],
    },
  },
  {
    name: 'browser_pinned',
    description:
      'Inspect the element last pinned by the user via right-click -> "Pin Element for BrowserPilot" (returns outerHTML, inspect box/styles, and React Fiber info).',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'number' }, sessionId: { type: 'string' } },
    },
  },
]

export async function executeNavigationTool(
  ctx: ToolDispatchContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolExecutionResult | null> {
  const { manager, sessionId, explicitTabId, resolveTab, groupTask, groupTaskLabel } = ctx
  const markObservation = (tab: BrowserPilotTab) => {
    ctx.observation = { tab, view: tab.page.navigationToken, session: sessionId ? manager.sessionToken(sessionId) : undefined }
  }

  switch (name) {
    case 'browser_tabs': {
      const tabs = (await manager.listTabs()).filter((tab) => ctx.accessPolicy !== 'browser-only' || isBrowserOnlyUrl(tab.url))
      const formatted = tabs
        .map(
          (t) =>
            `[${t.tabId}]${t.active ? ' *' : ''}${t.attached ? ' [CDP]' : ''}${t.groupTitle ? ` [${t.groupTitle}]` : ''} ${t.title || '(untitled)'} — ${t.url}`,
        )
        .join('\n')
      return textResult(formatted || '(no tabs open)', { tabs })
    }

    case 'browser_tabs_context': {
      const action = String(args.action ?? 'read_all')
      const transport = manager.getTransport()
      if (action === 'group') {
        if (!transport.groupTabs) {
          throw new Error('Chrome Tab Group management requires the BrowserPilot Chrome extension transport.')
        }
        const tabIds = Array.isArray(args.tabIds) ? (args.tabIds as unknown[]).map(Number).filter(Number.isFinite) : []
        const res = await transport.groupTabs({
          tabIds,
          title: typeof args.title === 'string' ? args.title : undefined,
          color: args.color as TabGroupColor | undefined,
          collapsed: typeof args.collapsed === 'boolean' ? args.collapsed : undefined,
        })
        return textResult(
          `Grouped ${res.tabIds.length} tab(s) into group #${res.groupId}${res.title ? ` "${res.title}"` : ''}${res.color ? ` (${res.color})` : ''}`,
          res,
        )
      }
      if (action === 'ungroup') {
        if (!transport.ungroupTabs) {
          throw new Error('Chrome Tab Group management requires the BrowserPilot Chrome extension transport.')
        }
        const tabIds = Array.isArray(args.tabIds) ? (args.tabIds as unknown[]).map(Number).filter(Number.isFinite) : []
        const res = await transport.ungroupTabs(tabIds)
        return textResult(`Ungrouped ${res.ungrouped.length} tab(s)`, res)
      }
      if (action === 'organize') {
        if (!transport.organizeTabs) {
          throw new Error('Chrome Tab Group organization requires the BrowserPilot Chrome extension transport.')
        }
        const res = await transport.organizeTabs({
          tabIds: Array.isArray(args.tabIds) ? (args.tabIds as unknown[]).map(Number).filter(Number.isFinite) : undefined,
          strategy: args.strategy === 'topic' ? 'topic' : 'domain',
          minGroupSize: typeof args.minGroupSize === 'number' ? args.minGroupSize : undefined,
          collapseOthers: Boolean(args.collapseOthers),
        })
        const summary = res.groups.length
          ? res.groups.map((g) => `• ${g.title} (${g.color}): ${g.tabIds.length} tab(s) [${g.tabIds.join(', ')}]`).join('\n')
          : '(no tab groups created — need at least minGroupSize tabs per group)'
        return textResult(`Organized tabs (${res.groups.length} group(s), ${res.ungroupedCount} ungrouped):\n${summary}`, res)
      }

      let tabIds = Array.isArray(args.tabIds) ? (args.tabIds as unknown[]).map(Number).filter(Number.isFinite) : undefined
      if (ctx.accessPolicy === 'browser-only') {
        const requested = tabIds?.length ? new Set(tabIds) : null
        tabIds = (await manager.listTabs())
          .filter((tab) => isBrowserOnlyUrl(tab.url) && (!requested || requested.has(tab.tabId)))
          .map((tab) => tab.tabId)
        // readTabsContext treats an empty ID list as all tabs.
        if (!tabIds.length) return textResult('(no matching tabs)', { count: 0, tabs: [] })
      }
      const ctxRes = await manager.readTabsContext({
        tabIds,
        tabGroup: typeof args.tabGroup === 'string' ? args.tabGroup : undefined,
        urlContains: typeof args.urlContains === 'string' ? args.urlContains : undefined,
        mode: (args.mode as 'summary' | 'markdown' | 'snapshot' | undefined) ?? 'summary',
        maxTabs: typeof args.maxTabs === 'number' ? args.maxTabs : undefined,
        maxCharsPerTab: typeof args.maxCharsPerTab === 'number' ? args.maxCharsPerTab : undefined,
        validateTab: ctx.validateTab ? (tab) => ctx.validateTab!(tab, true) : undefined,
      })
      return textResult(ctxRes.formatted, { count: ctxRes.tabs.length, tabs: ctxRes.tabs })
    }

    case 'browser_find': {
      if (args.frame !== undefined && (args.includeIframes === false || !String(args.frame).trim())) {
        throw new Error('Use a frame selector or exclude iframes, not both.')
      }
      const tab = await resolveTab()
      const query = String(args.query ?? '')
      markObservation(tab)
      const matches = await tab.page.find(query, {
        frame: args.frame as string | undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        viewportOnly: Boolean(args.viewportOnly),
        includeIframes: args.includeIframes as boolean | undefined,
      })
      const structuredContent = { status: 'observed' as const, matches: matches.length }
      if (!matches.length) {
        return { ...textResult(`No elements matched "${query}". Try a broader query or browser_snapshot.`, { matches: [] }), structuredContent }
      }
      const lines = matches.map((m, i) => {
        const label = m.name || m.text || m.placeholder || '(unnamed)'
        const vpTag = m.inViewport ? '' : ' [offscreen]'
        const frameTag = m.frameId ? ` [frame=${m.frameId}]` : ''
        return `${i + 1}. [${m.ref}] ${m.role} "${label}" (score=${m.score}, locator=${m.recommendedLocator}, box=${m.box.x},${m.box.y},${m.box.width}x${m.box.height})${vpTag}${frameTag}`
      })
      return { ...textResult(`Found ${matches.length} match(es) for "${query}":\n${lines.join('\n')}`, { matches }), structuredContent }
    }

    case 'browser_frames': {
      const tab = await resolveTab()
      const frames = await tab.page.listFrames()
      const formatted = frames
        .map(
          (f, idx) =>
            `${idx + 1}. [${f.frameId}]${f.parentId ? ` (child) parent=${f.parentId}` : ' (main)'}${f.crossOrigin ? ' [cross-origin]' : ''}${f.name ? ` name="${f.name}"` : ''} — ${f.url}`,
        )
        .join('\n')
      return textResult(formatted || '(no frames)', { frames })
    }

    case 'browser_open_tab': {
      const targetUrl = normalizeNavigationUrl(args.url as string | undefined)
      const noGroup = Boolean(args.noGroup)
      const active = args.background === true ? false : (args.active as boolean | undefined)
      const { tab, reused } = await manager.openTabWithInfo({
        url: targetUrl,
        active,
        reuse: args.reuse !== false && !noGroup,
        noGroup,
        tabGroup: noGroup ? undefined : ((args.tabGroup as string | undefined) ?? ctx.tabGroup),
        tabGroupColor: noGroup ? undefined : ((args.tabGroupColor as TabGroupColor | undefined) ?? ctx.tabGroupColor),
        sessionId,
        groupTask,
        groupTaskLabel,
      })
      await ctx.validateTab?.(tab)
      if (sessionId) manager.getOrCreateSession(sessionId).activeTabId = tab.tabId
      if (!reused && /^https?:\/\//i.test(targetUrl)) {
        await waitForPageLoad(tab.session, { timeoutMs: 10_000, idleMs: 250, ignoreAboutBlank: true }).catch(() => {})
      }
      const meta = await tab.page.getUrlAndTitle().catch(() => ({ url: targetUrl, title: '' }))
      const message = `${reused ? 'Reused existing tab' : 'Opened and attached tab'} [${tab.tabId}]: ${meta.url}${meta.title ? ` ("${meta.title}")` : ''}`
      if (args.returnSnapshot === true) markObservation(tab)
      return actionResult(tab, message, args.returnSnapshot === true,
        { status: 'completed', next: 'observe', reused }, { tabId: tab.tabId, ...meta, reused })
    }

    case 'browser_close_tab': {
      await manager.closeTab(Number(args.tabId))
      return textResult(`Closed tab [${args.tabId}]`)
    }

    case 'browser_select_tab': {
      let targetId = explicitTabId
      if (targetId === undefined && typeof args.urlContains === 'string') {
        const all = await manager.listTabs()
        const hit = [...all]
          .reverse()
          .find((t) => t.url.includes(args.urlContains as string) || t.title.includes(args.urlContains as string))
        if (!hit) throw new Error(`No tab matching "${args.urlContains}"`)
        targetId = hit.tabId
      }
      if (targetId === undefined) throw new Error('Provide tabId or urlContains')
      if (ctx.accessPolicy === 'browser-only') {
        const target = (await manager.listTabs()).find((tab) => tab.tabId === targetId)
        assertBrowserOnlyUrl(target?.url ?? '')
      }
      assertNoPendingUserInput(manager.getTransport(), targetId)
      await manager.getTransport().activateTab(targetId)
      const selectNoGroup = Boolean(args.noGroup)
      const selectAttachOpts = selectNoGroup
        ? { noGroup: true, sessionId, groupTask, groupTaskLabel }
        : ctx.tabGroup || ctx.tabGroupColor || sessionId || groupTask
          ? { tabGroup: ctx.tabGroup, tabGroupColor: ctx.tabGroupColor, sessionId, groupTask, groupTaskLabel }
          : undefined
      const tab = await manager.getOrAttachTab(targetId, selectAttachOpts)
      await ctx.validateTab?.(tab)
      if (sessionId) manager.getOrCreateSession(sessionId).activeTabId = tab.tabId
      const meta = await tab.page.getUrlAndTitle()
      return textResult(`Selected and attached tab [${tab.tabId}]: ${meta.title} (${meta.url})`, {
        tabId: tab.tabId,
        ...meta,
      })
    }

    case 'browser_navigate': {
      const tab = await resolveTab()
      const targetUrl = normalizeNavigationUrl(String(args.url))
      const { result, feedback } = await tab.runWithFeedback(() =>
        tab.page.navigate(targetUrl, {
          waitUntil: (args.waitUntil as 'none' | 'domcontentloaded' | 'load' | 'networkidle') ?? 'domcontentloaded',
          timeoutMs: args.timeoutMs as number | undefined,
        }),
      )
      const message = `Navigated tab [${tab.tabId}] to ${result.url} ("${result.title}")\n${formatFeedbackSuffix(feedback)}`
      if (args.returnSnapshot === true) markObservation(tab)
      return actionResult(tab, message, args.returnSnapshot === true)
    }

    case 'browser_history': {
      const tab = await resolveTab()
      const action = String(args.action)
      if (ctx.accessPolicy === 'browser-only' && (action === 'back' || action === 'forward')) {
        const history = await tab.session.send<{
          currentIndex: number
          entries: Array<{ id: number; url: string }>
        }>('Page.getNavigationHistory')
        const target = history.entries[history.currentIndex + (action === 'back' ? -1 : 1)]
        if (target) {
          assertBrowserOnlyUrl(target.url)
          // Navigate to the entry we checked, rather than reading the history
          // index again after a concurrent page/user navigation.
          await tab.session.send('Page.navigateToHistoryEntry', { entryId: target.id })
          await waitForPageLoad(tab.session, { timeoutMs: 5_000 })
        }
        const res = await tab.page.getUrlAndTitle()
        return textResult(`History ${action} complete: ${res.url} ("${res.title}")`)
      }
      const res =
        action === 'reload'
          ? await tab.page.reload(Boolean(args.ignoreCache))
          : action === 'back'
            ? await tab.page.goBack()
            : await tab.page.goForward()
      return textResult(`History ${action} complete: ${res.url} ("${res.title}")`)
    }

    case 'browser_snapshot': {
      const tab = await resolveTab()
      const maxChars =
        typeof args.maxChars === 'number'
          ? args.maxChars
          : args.search !== undefined
            ? 0
            : 32_000
      markObservation(tab)
      const { text, scope } = await observePage(tab, {
        search: args.search as string | undefined,
        scope: args.scope as string | undefined,
        frame: args.frame as string | undefined,
        interactiveOnly: args.interactiveOnly as boolean | undefined,
        viewportOnly: args.viewportOnly as boolean | undefined,
        maxChars,
        showDiffSinceLastCall: args.showDiffSinceLastCall as boolean | undefined,
        includeText: args.includeText as boolean | undefined,
        includeIframes: args.includeIframes as boolean | undefined,
      }, args.wrapUntrusted === true)
      return { ...textResult(text, scope), structuredContent: { status: 'observed', ...scope } }
    }

    case 'browser_screenshot': {
      const tab = await resolveTab()
      const shot = await tab.page.screenshot({
        fullPage: args.fullPage as boolean | undefined,
        format: args.format as 'png' | 'jpeg' | 'webp' | undefined,
        quality: args.quality as number | undefined,
        maxDimension: (args.maxDimension as number | undefined) ?? 1440,
        path: args.path as string | undefined,
        grid: args.grid as boolean | undefined,
        gridStep: args.gridStep as number | undefined,
        clip: args.clip as { x: number; y: number; width: number; height: number } | undefined,
        zoom: args.zoom as { x: number; y: number; width: number; height: number; scale?: number } | undefined,
      })
      const regionNote = shot.region
        ? ` [region: x=${shot.region.x}, y=${shot.region.y}, ${shot.region.width}x${shot.region.height}, scale=${shot.region.scale}x]`
        : ''
      return {
        content: [
          {
            type: 'text',
            text: `${shot.path ? `Screenshot saved to ${shot.path}` : `Captured screenshot of tab [${tab.tabId}]`}${regionNote}`,
          },
          { type: 'image', data: shot.base64, mimeType: shot.mimeType },
        ],
        meta: { path: shot.path, tabId: tab.tabId, region: shot.region },
      }
    }

    case 'browser_labeled_screenshot': {
      const tab = await resolveTab()
      const som = await tab.captureLabeledScreenshot({
        maxLabels: args.maxLabels as number | undefined,
        maxDimension: (args.maxDimension as number | undefined) ?? 1440,
        path: args.path as string | undefined,
      })
      return {
        content: [
          { type: 'text', text: `Labeled ${som.labelsCount} interactive elements:\n\n${som.snapshot.text}` },
          { type: 'image', data: som.base64, mimeType: som.mimeType },
        ],
        meta: { labelsCount: som.labelsCount, path: som.path },
      }
    }

    case 'browser_clean_html': {
      const tab = await resolveTab()
      const html = await tab.extractor.getCleanHTML(tab.session, {
        selector: args.selector as string | undefined,
        search: args.search as string | undefined,
        showDiffSinceLastCall: args.showDiffSinceLastCall as boolean | undefined,
        includeStyles: args.includeStyles as boolean | undefined,
      })
      const shouldWrap = args.wrapUntrusted === true || process.env.BROWSERPILOT_UNTRUSTED_BOUNDARY === '1'
      if (shouldWrap) {
        const meta = await tab.page.getUrlAndTitle().catch(() => ({ url: '' }))
        return textResult(wrapUntrustedPageContent(html, { url: meta.url, kind: 'html' }))
      }
      return textResult(html)
    }

    case 'browser_markdown': {
      const tab = await resolveTab()
      const md = await tab.extractor.getPageMarkdown(tab.session, {
        search: args.search as string | undefined,
        showDiffSinceLastCall: args.showDiffSinceLastCall as boolean | undefined,
      })
      const shouldWrap = args.wrapUntrusted === true || process.env.BROWSERPILOT_UNTRUSTED_BOUNDARY === '1'
      if (shouldWrap) {
        const meta = await tab.page.getUrlAndTitle().catch(() => ({ url: '' }))
        return textResult(wrapUntrustedPageContent(md, { url: meta.url, kind: 'markdown' }))
      }
      return textResult(md)
    }

    case 'browser_inspect_element': {
      const tab = await resolveTab()
      const info = await tab.extractor.inspectElement(
        tab.session,
        tab.snapshots,
        String(args.target),
        args.properties as string[] | undefined,
      )
      return textResult(info.formatted, { info })
    }

    case 'browser_pinned': {
      const tab = await resolveTab()
      const pinnedMeta = await tab.session.transport.getPinnedElement?.(tab.tabId).catch(() => null)
      const target = pinnedMeta?.globalVar || 'pinned'
      const html = await tab.page.evaluate<string | null>(`(() => {
        const el = ${target === 'pinned' ? '(() => { const ks = Object.keys(globalThis).filter(k => k.startsWith("__browserpilotPinned")); return ks.length ? globalThis[ks[ks.length - 1]] : null; })()' : target};
        return el ? el.outerHTML.slice(0, 2000) : null;
      })()`)
      if (!html) {
        return textResult('No pinned element found on this tab. Right-click an element and choose "Pin Element for BrowserPilot".')
      }
      const inspected = await tab.extractor.inspectElement(tab.session, tab.snapshots, target).catch(() => null)
      const reactInfo = await tab.getReactInfo(target).catch(() => null)
      return textResult(
        [
          `Pinned Element (${target}):`,
          html,
          inspected ? `\n${inspected.formatted}` : '',
          reactInfo ? `\nReact: ${JSON.stringify(reactInfo, null, 2)}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      )
    }

    default:
      return null
  }
}
