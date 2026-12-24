import type { BrowserPilotTab, CDPEventPacket, CDPTransport } from '@browserpilot/core'
import { normalizeNavigationUrl, type ToolDefinition, type ToolRuntimeContext } from './types.js'

// Keep this allowlist explicit: newly introduced tools must be reviewed before
// receiving credentials that promise browser-only access. Arbitrary host JS and
// raw CDP are intentionally absent; Node's vm is not a security boundary.
const BROWSER_ONLY_TOOLS = new Set([
  'browser_status', 'browser_tabs', 'browser_open_tab', 'browser_select_tab',
  'browser_close_tab', 'browser_navigate', 'browser_snapshot', 'browser_find',
  'browser_screenshot', 'browser_labeled_screenshot', 'browser_click', 'browser_fill',
  'browser_select_option', 'browser_press_key', 'browser_scroll', 'browser_wait',
  'browser_handoff', 'browser_console', 'browser_network', 'browser_check',
  'browser_fill_form', 'browser_type', 'browser_hover', 'browser_drag', 'browser_touch',
  'browser_handle_dialog', 'browser_batch', 'browser_tabs_context', 'browser_frames',
  'browser_clean_html', 'browser_markdown', 'browser_inspect_element', 'browser_pinned',
  'browser_evaluate', 'browser_network_intercept', 'browser_styles', 'browser_react_info',
  'browser_debugger', 'browser_live_edit', 'browser_performance', 'browser_history',
  'browser_clipboard', 'browser_pdf', 'browser_permissions',
  'browser_emulate', 'browser_cookies', 'browser_storage', 'browser_shortcuts',
  'browser_schedule', 'browser_memory', 'browser_bookmarks', 'browser_gif', 'browser_downloads',
  'browser_action_recorder',
])

const BROWSER_ONLY_ACTIONS: Record<string, readonly string[]> = {
  // Stored scripts and scheduled jobs execute outside this request's policy.
  // Declarative workflow steps can be saved safely; host JS ("code") and stored runs remain blocked.
  browser_shortcuts: ['list', 'get', 'save'],
  browser_schedule: ['list'],
  browser_downloads: ['list', 'wait', 'clear'],
  browser_gif: ['start', 'frame', 'stop', 'clear', 'status'],
  browser_history: ['back', 'forward', 'reload'],
}

const RESTRICTED_ARGUMENTS: Record<string, readonly string[]> = {
  browser_screenshot: ['path'],
  browser_labeled_screenshot: ['path'],
  browser_pdf: ['path'],
  browser_action_recorder: ['outputPath'],
  browser_shortcuts: ['code'],
}

export function enforceToolAccessPolicy(
  policy: ToolRuntimeContext['accessPolicy'],
  name: string,
  args: Record<string, unknown>,
): void {
  if (policy !== 'browser-only') return
  if (name === 'browser_open_tab' || name === 'browser_navigate') {
    assertBrowserOnlyUrl(normalizeNavigationUrl(args.url as string | undefined))
  }
  if (name === 'browser_batch' && Array.isArray(args.steps)) {
    for (const step of args.steps as Array<Record<string, unknown>>) {
      if (step.action === 'navigate') assertBrowserOnlyUrl(normalizeNavigationUrl(String(step.url ?? '')))
    }
  }
  if (name === 'browser_bookmarks') {
    if (typeof args.url === 'string' && args.url.trim()) {
      assertBrowserOnlyUrl(args.url.trim())
    }
    if (Array.isArray(args.items)) {
      for (const item of args.items as Array<Record<string, unknown>>) {
        if (typeof item?.url === 'string' && item.url.trim()) {
          assertBrowserOnlyUrl(item.url.trim())
        }
      }
    }
  }
  if (name === 'browser_shortcuts' && args.action === 'save' && Array.isArray(args.steps)) {
    for (const step of args.steps as Array<Record<string, unknown>>) {
      if ((step?.action === 'navigate' || step?.action === 'goto') && typeof step.url === 'string') {
        assertBrowserOnlyUrl(normalizeNavigationUrl(step.url))
      }
    }
  }
  const actions = BROWSER_ONLY_ACTIONS[name]
  const hasRestrictedArg = RESTRICTED_ARGUMENTS[name]?.some((key) => args[key] !== undefined && args[key] !== '')
  if (!BROWSER_ONLY_TOOLS.has(name) || (actions && !actions.includes(String(args.action))) || hasRestrictedArg) {
    throw new Error(`${name}${args.action ? ` (${args.action})` : ''} requires Allow Local Tools. Browser-only access cannot execute host code, read/write local files, or launch stored workflows.`)
  }
}

export function isBrowserOnlyUrl(url: string, frame = false): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return true
    if (parsed.protocol === 'about:' && (parsed.pathname === 'blank' || (frame && parsed.pathname === 'srcdoc'))) return true
    // Sandboxed data frames and web-origin blobs cannot access local files. They
    // are allowed only beneath a separately verified web top-level document.
    if (frame && parsed.protocol === 'data:') return true
    if (frame && parsed.protocol === 'blob:') return /^https?:$/.test(new URL(parsed.pathname).protocol)
  } catch {}
  return false
}

export function assertBrowserOnlyUrl(url: string, frame = false): void {
  if (!isBrowserOnlyUrl(url, frame)) {
    throw new Error('This page requires Allow Local Tools. Browser-only access is limited to HTTP(S) pages and about:blank; local files and privileged browser pages are unavailable.')
  }
}

export function isNonWebNavigation(event: CDPEventPacket): boolean {
  const params = event.params
  if (event.method === 'Page.frameNavigated') {
    const frame = params.frame as { url?: string; parentId?: string } | undefined
    return typeof frame?.url === 'string' && !isBrowserOnlyUrl(frame.url, Boolean(frame.parentId || event.sessionId))
  }
  if (event.method === 'Page.navigatedWithinDocument') {
    return typeof params.url === 'string' && !isBrowserOnlyUrl(params.url, true)
  }
  if (event.method === 'Target.attachedToTarget' || event.method === 'Target.targetInfoChanged') {
    const target = params.targetInfo as { url?: string } | undefined
    return Boolean(target?.url) && !isBrowserOnlyUrl(target!.url!, true)
  }
  return false
}

/** Reject results if a tab visits a local document during a multi-RPC operation. */
export class BrowserOnlyTabGuard {
  private tabs = new Set<BrowserPilotTab>()
  private checkedTabIds = new Set<number>()
  private nonWebTabs = new Set<number>()
  private unsubscribe: () => void

  constructor(transport: CDPTransport) {
    this.unsubscribe = transport.onEvent((event) => {
      if (isNonWebNavigation(event)) this.nonWebTabs.add(event.tabId)
    })
  }

  async check(tab: BrowserPilotTab, retain = true): Promise<void> {
    this.checkedTabIds.add(tab.tabId)
    if (retain) this.tabs.add(tab)
    if (this.nonWebTabs.has(tab.tabId)) assertBrowserOnlyUrl('file:///')
    assertBrowserOnlyUrl((await tab.page.getUrlAndTitle()).url)
    for (const frame of await tab.page.listFrames()) assertBrowserOnlyUrl(frame.url, Boolean(frame.parentId))
    if (this.nonWebTabs.has(tab.tabId)) assertBrowserOnlyUrl('file:///')
  }

  async verify(): Promise<void> {
    for (const tabId of this.checkedTabIds) {
      if (this.nonWebTabs.has(tabId)) assertBrowserOnlyUrl('file:///')
    }
    for (const tab of this.tabs) await this.check(tab)
  }

  dispose(): void { this.unsubscribe() }
}

/** Advertise the same restrictions that are enforced for every tools/call. */
export function browserOnlyToolDefinitions(definitions: ToolDefinition[]): ToolDefinition[] {
  return definitions.filter((def) => BROWSER_ONLY_TOOLS.has(def.name)).map((def) => {
    const properties = { ...def.inputSchema.properties }
    for (const key of RESTRICTED_ARGUMENTS[def.name] ?? []) delete properties[key]
    if (BROWSER_ONLY_ACTIONS[def.name]) {
      properties.action = { type: 'string', enum: [...BROWSER_ONLY_ACTIONS[def.name]] }
    }
    return { ...def, inputSchema: { ...def.inputSchema, properties } }
  })
}
