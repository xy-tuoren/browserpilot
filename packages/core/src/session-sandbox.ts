import { createRequire } from 'node:module'
import util from 'node:util'
import vm from 'node:vm'
import {
  type BookmarkBatchItemInput,
  type BookmarkBatchResult,
  type BookmarkNode,
  type TabGroupColor,
  type TabInfo,
} from '@browserpilot/protocol'
import { formatConsoleLogs, type GetConsoleOptions } from './console-collector.js'
import { Locator } from './locator.js'
import { assertNoPendingUserInput } from './user-input.js'
import {
  formatNetworkEntries,
  type DynamicRouteHandler,
  type GetNetworkOptions,
  type LiveNetworkResponse,
  type RouteOptions,
  type RouteUrlPattern,
  type WaitForResponseOptions,
} from './network-inspector.js'
import type {
  ClickOptions,
  DragOptions,
  EmulateOptions,
  FillOptions,
  FormFieldInput,
  KeyModifier,
  MouseButton,
  PdfOptions,
  ScrollUntilOptions,
  SwipeOptions,
  WaitForFileChooserOptions,
} from './page-controller.js'
import { isPlainObjectCrossRealm, type PageEvaluateExpression } from './page/context.js'
import { createDemoVideo } from './recorder.js'
import { formatStylesAsText } from './styles-inspector.js'
import { BrowserPilotTab } from './tab.js'
import type { AttachTabOptions, CDPTransport, CreateTabOptions } from './transport.js'
import { sleep, waitForFunction, waitForPageLoad, waitForSelector, waitForText, waitForUrl, type WaitSelectorState } from './wait.js'

const requireFromHere = createRequire(import.meta.url)

const BLOCKED_EXTERNAL_BROWSER_LIBS = new Set([
  'playwright',
  '@playwright/test',
  'playwright-core',
  'puppeteer',
  'puppeteer-core',
])

const RESTRICTED_SANDBOX_BLOCKED_MODULES = new Set([
  'child_process',
  'fs',
  'fs/promises',
  'net',
  'tls',
  'dgram',
  'http',
  'https',
  'http2',
  'cluster',
  'worker_threads',
  'vm',
  'os',
  'module',
  'inspector',
  'v8',
  'perf_hooks',
  'dns',
])

/**
 * Execution sandbox mode for `browser_exec`:
 * - `'standard'`: allows Node built-ins via `require` (blocking external browser libs like Playwright/Puppeteer).
 * - `'restricted'`: guardrail mode blocking host I/O/process modules (`fs`, `child_process`, `net`, `http`, etc.)
 *   and disabling dynamic `eval`/`new Function` code generation inside the `node:vm` context.
 *   Note: `node:vm` is an accidental-misuse guardrail for AI-generated scripts, NOT a hardened OS isolation boundary
 *   against actively malicious untrusted code.
 */
export type ExecSandboxMode = 'standard' | 'restricted'

function createSafeSandboxRequire(sandboxMode: ExecSandboxMode): (id: string) => unknown {
  return (id: string) => {
    if (BLOCKED_EXTERNAL_BROWSER_LIBS.has(id)) {
      throw new Error(
        `BrowserPilot exec is 100% pure CDP ("${id}" is not used). Call built-in globals directly: tabs.open(url), tabs.current(), snapshot({ interactiveOnly: true }), click(target), fill(target, val), locator(sel), waitForSelector(sel), waitForText(str), route(pattern, fn).`,
      )
    }
    if (sandboxMode === 'restricted') {
      const normalized = id.startsWith('node:') ? id.slice('node:'.length) : id
      if (RESTRICTED_SANDBOX_BLOCKED_MODULES.has(normalized) || normalized.startsWith('.') || normalized.startsWith('/')) {
        throw new Error(
          `Blocked module "${id}" in restricted exec sandbox mode (BROWSERPILOT_SANDBOX_MODE=restricted). Use built-in BrowserPilot CDP globals instead.`,
        )
      }
    }
    return requireFromHere(id)
  }
}

function createPlaywrightMisuseGuard(globalName: 'page' | 'context' | 'browser' | 'expect'): unknown {
  if (globalName === 'expect') {
    return () => {
      throw new Error(
        'Playwright "expect()" is not used in BrowserPilot exec. Use built-in waits/checks instead: await waitForText("..."), await waitForSelector("#el"), or await (await locator("#el")).innerText().',
      )
    }
  }
  const hints: Record<string, string> = {
    goto: 'await tabs.open(url) (or (await tabs.current()).page.navigate(url))',
    newPage: 'await tabs.open(url)',
    pages: 'await tabs.list()',
    getByRole: 'await locator(\'role=button[name="Save"]\') or await click(\'role=button[name="Save"]\')',
    getByText: 'await locator(\'text="Save"\') or await click(\'text="Save"\')',
    getByLabel: 'await fill(\'label=Email\', value)',
    getByPlaceholder: 'await fill(\'placeholder=Search\', value)',
    getByTestId: 'await click(\'testid=submit\')',
    locator: 'await locator(selector)',
    click: 'await click(target)',
    fill: 'await fill(target, value)',
    waitForSelector: 'await waitForSelector(selector)',
    waitForURL: 'await waitForUrl(pattern)',
    waitForLoadState: 'await waitForPageLoad()',
    screenshot: 'await screenshot({ path })',
    evaluate: 'await evaluate(expression)',
  }
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop === 'symbol' || prop === 'then') return undefined
        const suggestion =
          hints[prop] ?? 'built-in BrowserPilot globals (tabs, snapshot, click, fill, locator, waitForSelector, route)'
        throw new Error(
          `Playwright "${globalName}.${prop}()" is not used in BrowserPilot exec (no global "${globalName}" object). Use ${suggestion}.`,
        )
      },
    },
  )
}

export interface SessionExecResult {
  stdout: string
  returnValue?: unknown
  error?: string
  durationMs: number
  uncaughtBrowserErrors: string[]
  tracePath?: string
}


export interface SandboxSessionRecord {
  id: string
  tabGroup: string
  tabGroupColor: TabGroupColor
  state: Record<string, unknown>
  activeTabId?: number
  createdAt: number
  lastUsedAt: number
}

export interface SessionExecOptions {
  groupTask?: string
  groupTaskLabel?: string
  timeoutMs?: number
  tabId?: number
  tabGroup?: string
  tabGroupColor?: TabGroupColor
  tracePath?: string
  sandboxMode?: ExecSandboxMode
}

export interface SessionSandboxHost {
  readonly transport: CDPTransport
  getOrCreateSession(id: string): SandboxSessionRecord
  resolveActiveTab(options?: AttachTabOptions & { tabId?: number }): Promise<BrowserPilotTab>
  getTrackedTab(tabId: number): BrowserPilotTab | undefined
  listTabs(): Promise<TabInfo[]>
  openTab(options?: CreateTabOptions): Promise<BrowserPilotTab>
  closeTab(tabId: number): Promise<void>
  readTabsContext(options?: {
    tabIds?: number[]
    tabGroup?: string
    urlContains?: string
    mode?: 'summary' | 'markdown' | 'snapshot'
    maxTabs?: number
    maxCharsPerTab?: number
  }): Promise<unknown>
  waitForPopup(options?: { action?: () => Promise<unknown>; timeoutMs?: number; sessionId?: string; signal?: AbortSignal }): Promise<BrowserPilotTab>
}

export async function executeInSessionSandbox(
  host: SessionSandboxHost,
  sessionId: string,
  code: string,
  options: SessionExecOptions = {},
): Promise<SessionExecResult> {
    const start = Date.now()
    const timeoutMs = options.timeoutMs ?? 30_000
    const sandboxMode: ExecSandboxMode =
      options.sandboxMode ?? (process.env.BROWSERPILOT_SANDBOX_MODE === 'restricted' ? 'restricted' : 'standard')
    const sess = host.getOrCreateSession(sessionId)

    const logs: string[] = []
    const captureLog = (...args: unknown[]) => {
      logs.push(args.map((a) => (typeof a === 'string' ? a : util.inspect(a, { depth: 4, maxArrayLength: 50 }))).join(' '))
    }

    // A script can yield, then resolve the same tab by ID again. Keep the original
    // control signal for this invocation even if a new request reconnects that tab.
    const controls = new Map<number, AbortSignal>()
    const initialId = options.tabId ?? sess.activeTabId
    if (initialId !== undefined) assertNoPendingUserInput(host.transport, initialId)
    const initial = initialId !== undefined ? host.getTrackedTab(initialId) : undefined
    if (initial) controls.set(initial.tabId, initial.session.takeoverSignal)
    const controlFor = (id = options.tabId ?? sess.activeTabId) => id === undefined ? undefined : controls.get(id)
    let autoTracedTab: BrowserPilotTab | null = null
    const trackTab = async (t: BrowserPilotTab): Promise<BrowserPilotTab> => {
      assertNoPendingUserInput(host.transport, t.tabId)
      controlFor(t.tabId)?.throwIfAborted()
      t.session.takeoverSignal.throwIfAborted()
      controls.set(t.tabId, t.session.takeoverSignal)
      if (options.tracePath && !autoTracedTab && !t.trace.isActive()) {
        autoTracedTab = t
        await t.trace.start({ title: `exec (${sessionId})` }).catch(() => {})
      }
      return t
    }

    const getTab = async (tabOrId?: BrowserPilotTab | number): Promise<BrowserPilotTab> => {
      if (tabOrId instanceof BrowserPilotTab) return await trackTab(tabOrId)
      controlFor(tabOrId)?.throwIfAborted()
      return await trackTab(await host.resolveActiveTab({
        tabId: tabOrId ?? options.tabId, sessionId,
        groupTask: options.groupTask,
        groupTaskLabel: options.groupTaskLabel,
        tabGroup: options.tabGroup, tabGroupColor: options.tabGroupColor,
      }))
    }

    // Track initial error cursor on current tab (if any)
    const trackedTab = sess.activeTabId !== undefined ? host.getTrackedTab(sess.activeTabId) : undefined
    if (trackedTab && options.tracePath) {
      await trackTab(trackedTab)
    }
    const beforeErrorId = trackedTab?.console.getLatestId() ?? 0

    const helpers = {
      state: sess.state,
      console: {
        log: captureLog,
        info: captureLog,
        warn: (...a: unknown[]) => captureLog('[warn]', ...a),
        error: (...a: unknown[]) => captureLog('[error]', ...a),
      },
      require: createSafeSandboxRequire(sandboxMode),
      setTimeout,
      clearTimeout,
      URL,
      Buffer,
      fetch,
      sleep,

      // Actionable guidance traps if an LLM accidentally writes Playwright globals (`page.goto`, `context.newPage`, `expect`)
      page: createPlaywrightMisuseGuard('page'),
      context: createPlaywrightMisuseGuard('context'),
      browser: createPlaywrightMisuseGuard('browser'),
      expect: createPlaywrightMisuseGuard('expect'),

      // Tab lifecycle helpers
      tabs: {
        list: () => host.listTabs(),
        open: async (
          url?: string,
          opts?: { active?: boolean; background?: boolean; noGroup?: boolean; tabGroup?: string; tabGroupColor?: TabGroupColor },
        ) => {
          const noGroup = Boolean(opts?.noGroup)
          const active = opts?.background === true ? false : opts?.active
          const t = await host.openTab({
            groupTask: options.groupTask,
            groupTaskLabel: options.groupTaskLabel,
            url: url ?? 'about:blank',
            active,
            noGroup,
            tabGroup: noGroup ? undefined : (opts?.tabGroup ?? options.tabGroup),
            tabGroupColor: noGroup ? undefined : (opts?.tabGroupColor ?? (opts?.tabGroup ? undefined : options.tabGroupColor)),
            sessionId,
          })
          sess.activeTabId = t.tabId
          return await trackTab(t)
        },
        use: async (tabOrIdOrUrl: BrowserPilotTab | { tabId: number } | number | string) => {
          if (tabOrIdOrUrl && typeof tabOrIdOrUrl === 'object' && typeof tabOrIdOrUrl.tabId === 'number') {
            return await getTab(tabOrIdOrUrl.tabId)
          }
          if (typeof tabOrIdOrUrl === 'number') {
            return await getTab(tabOrIdOrUrl)
          }
          if (typeof tabOrIdOrUrl !== 'string') {
            throw new Error('tabs.use() expects a tab object, numeric tabId, or URL/title substring')
          }
          const query = tabOrIdOrUrl
          const all = await host.listTabs()
          const match = [...all].reverse().find((t) => t.url.includes(query) || t.title.includes(query))
          if (!match) throw new Error(`No tab matching "${query}"`)
          return await getTab(match.tabId)
        },
        activate: async (tabOrId?: BrowserPilotTab | { tabId: number } | number) => {
          const targetId =
            typeof tabOrId === 'number'
              ? tabOrId
              : tabOrId && typeof tabOrId === 'object' && typeof tabOrId.tabId === 'number'
                ? tabOrId.tabId
                : sess.activeTabId
          if (targetId === undefined) {
            const current = await getTab()
            await host.transport.activateTab(current.tabId)
            sess.activeTabId = current.tabId
            return current
          }
          controlFor(targetId)?.throwIfAborted()
          assertNoPendingUserInput(host.transport, targetId)
          await host.transport.activateTab(targetId)
          return await getTab(targetId)
        },
        current: () => getTab(),
        close: (tabOrId?: BrowserPilotTab | { tabId: number } | number) => {
          const resolvedId =
            typeof tabOrId === 'number'
              ? tabOrId
              : tabOrId && typeof tabOrId === 'object' && typeof tabOrId.tabId === 'number'
                ? tabOrId.tabId
                : sess.activeTabId
          if (resolvedId === undefined || !Number.isInteger(resolvedId) || resolvedId < 0) {
            throw new Error('tabs.close() requires a tab object, numeric tabId, or an active session tab')
          }
          controlFor(resolvedId)?.throwIfAborted()
          return host.closeTab(resolvedId)
        },
        readAll: (opts?: {
          tabIds?: number[]
          tabGroup?: string
          urlContains?: string
          mode?: 'summary' | 'markdown' | 'snapshot'
          maxTabs?: number
          maxCharsPerTab?: number
        }) => {
          for (const id of opts?.tabIds ?? controls.keys()) controlFor(id)?.throwIfAborted()
          return host.readTabsContext(opts)
        },
        group: (opts: { tabIds: number[]; title?: string; color?: TabGroupColor; collapsed?: boolean }) => {
          if (!host.transport.groupTabs) throw new Error('Tab grouping requires the Chrome extension transport')
          return host.transport.groupTabs(opts)
        },
        ungroup: (tabIds: number[]) => {
          if (!host.transport.ungroupTabs) throw new Error('Tab ungrouping requires the Chrome extension transport')
          return host.transport.ungroupTabs(tabIds)
        },
        organize: (opts?: { tabIds?: number[]; strategy?: 'domain' | 'topic'; minGroupSize?: number; collapseOthers?: boolean }) => {
          if (!host.transport.organizeTabs) throw new Error('Tab organization requires the Chrome extension transport')
          return host.transport.organizeTabs(opts)
        },
      },

      // High-level helpers mirroring & expanding Playwriter's sandbox API
      navigate: async (
        url: string,
        opts?: { tab?: BrowserPilotTab | number; waitUntil?: 'none' | 'domcontentloaded' | 'load' | 'networkidle'; timeoutMs?: number },
      ) => {
        const t = await getTab(opts?.tab)
        return await t.page.navigate(url, { waitUntil: opts?.waitUntil, timeoutMs: opts?.timeoutMs })
      },
      locator: async (selector: string, opts?: { tab?: BrowserPilotTab }): Promise<Locator> => {
        const t = await getTab(opts?.tab)
        return t.locator(selector)
      },
      frameLocator: async (iframeSelector: string, opts?: { tab?: BrowserPilotTab }): Promise<Locator> => {
        const t = await getTab(opts?.tab)
        return t.frameLocator(iframeSelector)
      },
      snapshot: async (opts?: {
        tab?: BrowserPilotTab
        search?: string | RegExp
        showDiffSinceLastCall?: boolean
        interactiveOnly?: boolean
        viewportOnly?: boolean
        maxChars?: number
        scope?: string
        frame?: string
      }) => {
        const t = await getTab(opts?.tab)
        return (await t.snapshots.capture(t.session, opts)).text
      },
      find: async (query: string, opts?: { tab?: BrowserPilotTab; limit?: number; viewportOnly?: boolean; includeIframes?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await t.page.find(query, opts)
      },
      gif: {
        start: async (opts?: { tab?: BrowserPilotTab; clearExisting?: boolean; maxFrames?: number; captureInitial?: boolean }) =>
          (await getTab(opts?.tab)).gif.start(opts),
        frame: async (label?: string, opts?: { tab?: BrowserPilotTab; point?: { x: number; y: number } }) =>
          (await getTab(opts?.tab)).gif.captureFrame(label, opts?.point),
        stop: async (tab?: BrowserPilotTab) => (await getTab(tab)).gif.stop(),
        clear: async (tab?: BrowserPilotTab) => (await getTab(tab)).gif.clear(),
        export: async (opts?: {
          tab?: BrowserPilotTab
          outputPath?: string
          width?: number
          delayMs?: number
          showClickIndicators?: boolean
          showActionLabels?: boolean
          showProgressBar?: boolean
          loop?: number
        }) => (await getTab(opts?.tab)).gif.export(opts),
      },
      listFrames: async (opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.listFrames()
      },
      click: async (target: string | { x: number; y: number }, opts?: ClickOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.click(target, opts)
      },
      dblclick: async (target: string | { x: number; y: number }, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.dblclick(target)
      },
      rightClick: async (target: string | { x: number; y: number }, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.rightClick(target)
      },
      hover: async (target: string | { x: number; y: number }, opts?: { tab?: BrowserPilotTab; timeoutMs?: number }) => {
        const t = await getTab(opts?.tab)
        await t.page.hover(target, opts?.timeoutMs)
      },
      fill: async (target: string, value: string, opts?: FillOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.fill(target, value, opts)
      },
      type: async (target: string | null, text: string, opts?: { tab?: BrowserPilotTab; delayMs?: number }) => {
        const t = await getTab(opts?.tab)
        await t.page.type(target, text, opts)
      },
      pressKey: async (combo: string, opts?: { tab?: BrowserPilotTab; modifiers?: KeyModifier[]; action?: 'press' | 'down' | 'up'; repeat?: number }) => {
        const t = await getTab(opts?.tab)
        await t.page.pressKey(combo, opts)
      },
      check: async (target: string, opts?: { tab?: BrowserPilotTab; timeoutMs?: number; force?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await t.page.check(target, opts)
      },
      uncheck: async (target: string, opts?: { tab?: BrowserPilotTab; timeoutMs?: number; force?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await t.page.uncheck(target, opts)
      },
      selectOption: async (target: string, values: string | string[], opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.selectOption(target, values)
      },
      uploadFiles: async (target: string, filePaths: string[], opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.uploadFiles(target, filePaths)
      },
      waitForFileChooser: async (opts?: WaitForFileChooserOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.waitForFileChooser(opts)
      },
      scroll: async (opts: { tab?: BrowserPilotTab; target?: string; deltaX?: number; deltaY?: number; direction?: 'up' | 'down' | 'left' | 'right'; amount?: number } = {}) => {
        const t = await getTab(opts.tab)
        return await t.page.scroll(opts)
      },
      scrollUntil: async (target: string, opts?: ScrollUntilOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.scrollUntil(target, opts)
      },
      drag: async (from: string | { x: number; y: number }, to: string | { x: number; y: number }, opts?: DragOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.drag(from, to, opts)
      },
      tap: async (target: string | { x: number; y: number }, opts?: { tab?: BrowserPilotTab; timeoutMs?: number }) => {
        const t = await getTab(opts?.tab)
        await t.page.tap(target, opts?.timeoutMs)
      },
      swipe: async (from: string | { x: number; y: number }, to: string | { x: number; y: number }, opts?: SwipeOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.swipe(from, to, opts)
      },
      touch: {
        tap: async (target: string | { x: number; y: number }, opts?: { tab?: BrowserPilotTab; timeoutMs?: number }) =>
          (await getTab(opts?.tab)).page.tap(target, opts?.timeoutMs),
        swipe: async (from: string | { x: number; y: number }, to: string | { x: number; y: number }, opts?: SwipeOptions & { tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.swipe(from, to, opts),
      },
      mouseStroke: async (points: Array<{ x: number; y: number }>, opts?: { tab?: BrowserPilotTab; button?: MouseButton; stepsPerSegment?: number; delayMs?: number }) => {
        const t = await getTab(opts?.tab)
        await t.page.mouseStroke(points, opts)
      },
      mouse: {
        move: async (x: number, y: number, opts?: { steps?: number; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.mouseMove(x, y, opts),
        down: async (x?: number, y?: number, opts?: { button?: MouseButton; clickCount?: number; tab?: BrowserPilotTab }) => {
          const t = await getTab(opts?.tab)
          const pos = x !== undefined && y !== undefined ? { x, y } : { x: 0, y: 0 }
          await t.page.mouseDown(pos.x, pos.y, opts)
        },
        up: async (x?: number, y?: number, opts?: { button?: MouseButton; clickCount?: number; tab?: BrowserPilotTab }) => {
          const t = await getTab(opts?.tab)
          const pos = x !== undefined && y !== undefined ? { x, y } : { x: 0, y: 0 }
          await t.page.mouseUp(pos.x, pos.y, opts)
        },
        click: async (x: number, y: number, opts?: { button?: MouseButton; clickCount?: number; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.mouseClick(x, y, opts),
        wheel: async (deltaX: number, deltaY: number, opts?: { x?: number; y?: number; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.wheel(deltaX, deltaY, opts?.x !== undefined && opts?.y !== undefined ? { x: opts.x, y: opts.y } : undefined),
        stroke: async (points: Array<{ x: number; y: number }>, opts?: { button?: MouseButton; stepsPerSegment?: number; delayMs?: number; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.mouseStroke(points, opts),
      },
      keyboard: {
        press: async (key: string, opts?: { modifiers?: KeyModifier[]; repeat?: number; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.pressKey(key, { ...opts, action: 'press' }),
        down: async (key: string, opts?: { modifiers?: KeyModifier[]; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.pressKey(key, { ...opts, action: 'down' }),
        up: async (key: string, opts?: { modifiers?: KeyModifier[]; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.pressKey(key, { ...opts, action: 'up' }),
        type: async (text: string, opts?: { delayMs?: number; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.type(null, text, opts),
      },
      evaluate: async <T = unknown>(
        expression: PageEvaluateExpression,
        ...rest: unknown[]
      ) => {
        const isEvalOpts = (
          val: unknown,
          fnArity: number,
          argCount: number,
        ): val is { tab?: BrowserPilotTab | number; frame?: string } => {
          if (!isPlainObjectCrossRealm(val)) return false
          const keys = Object.keys(val)
          if (keys.length === 0) return argCount > fnArity
          if (!keys.every((k) => k === 'tab' || k === 'frame')) return false
          if (
            'tab' in val &&
            !(
              val.tab instanceof BrowserPilotTab ||
              (typeof val.tab === 'number' && Number.isFinite(val.tab)) ||
              val.tab === undefined
            )
          ) {
            return false
          }
          if ('frame' in val && typeof val.frame !== 'string' && val.frame !== undefined) {
            return false
          }
          if (argCount <= fnArity && !(val.tab instanceof BrowserPilotTab)) return false
          return true
        }

        let args: unknown[] | undefined
        let opts: { tab?: BrowserPilotTab | number; frame?: string } | undefined
        if (typeof expression === 'function') {
          if (rest.length > 0 && isEvalOpts(rest[rest.length - 1], expression.length, rest.length)) {
            opts = rest[rest.length - 1] as { tab?: BrowserPilotTab | number; frame?: string }
            const fnArgs = rest.slice(0, -1)
            if (fnArgs.length > 0) args = fnArgs
          } else if (rest.length > 0) {
            args = rest
          }
        } else {
          opts = rest[0] as { tab?: BrowserPilotTab | number; frame?: string } | undefined
        }
        const t = await getTab(opts?.tab)
        return await t.page.evaluate<T>(expression, { frame: opts?.frame, args })
      },
      getLocatorString: async (target: string, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.getLocatorString(target)
      },
      screenshot: async (opts?: {
        tab?: BrowserPilotTab
        path?: string
        fullPage?: boolean
        maxDimension?: number
        grid?: boolean
        gridStep?: number
        zoom?: { x: number; y: number; width: number; height: number; scale?: number }
      }) => {
        const t = await getTab(opts?.tab)
        return await t.page.screenshot(opts)
      },
      pdf: async (opts?: PdfOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.printToPDF(opts)
      },
      handoff: async (message: string, opts?: { tab?: BrowserPilotTab; timeoutMs?: number }) => {
        const t = await getTab(opts?.tab)
        return await t.page.requestHumanHandoff(message, { timeoutMs: opts?.timeoutMs })
      },
      fillForm: async (fields: FormFieldInput[], opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.fillForm(fields)
      },
      clipboard: {
        read: async (tab?: BrowserPilotTab) => (await getTab(tab)).page.readClipboard(),
        write: async (text: string, html?: string, tab?: BrowserPilotTab) => (await getTab(tab)).page.writeClipboard(text, html),
      },
      addInitScript: async (script: string, opts?: { tab?: BrowserPilotTab; runNow?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await t.page.addInitScript(script, { runNow: opts?.runNow })
      },
      removeInitScript: async (id: string, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.removeInitScript(id)
      },
      grantPermissions: async (permissions: string[], opts?: { tab?: BrowserPilotTab; origin?: string }) => {
        const t = await getTab(opts?.tab)
        await t.page.grantPermissions(permissions, opts?.origin)
      },
      emulate: async (opts: EmulateOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts.tab)
        await t.page.emulate(opts)
      },
      screenshotWithLabels: async (opts?: { tab?: BrowserPilotTab; path?: string; maxLabels?: number }) => {
        const t = await getTab(opts?.tab)
        return await t.captureLabeledScreenshot(opts)
      },
      cleanHTML: async (opts?: { tab?: BrowserPilotTab; selector?: string; search?: string | RegExp; showDiffSinceLastCall?: boolean; includeStyles?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await t.extractor.getCleanHTML(t.session, opts)
      },
      markdown: async (opts?: { tab?: BrowserPilotTab; search?: string | RegExp; showDiffSinceLastCall?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await t.extractor.getPageMarkdown(t.session, opts)
      },
      inspect: async (target: string, opts?: { tab?: BrowserPilotTab; properties?: string[] }) => {
        const t = await getTab(opts?.tab)
        return (await t.extractor.inspectElement(t.session, t.snapshots, target, opts?.properties)).formatted
      },
      getLatestLogs: async (opts?: GetConsoleOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return formatConsoleLogs(t.console.getLogs(opts))
      },
      getNetwork: async (opts?: GetNetworkOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return formatNetworkEntries(t.network.getRequests(opts))
      },
      onRequest: async (cb: (req: unknown) => void, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return t.network.onRequest(cb)
      },
      onResponse: async (cb: (res: LiveNetworkResponse) => void, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return t.network.onResponse(cb)
      },
      route: async (
        pattern: RouteUrlPattern,
        handler: DynamicRouteHandler,
        opts?: RouteOptions & { tab?: BrowserPilotTab },
      ) => {
        const t = await getTab(opts?.tab)
        return await t.network.route(pattern, handler, opts)
      },
      unroute: async (patternOrId?: RouteUrlPattern, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.network.unroute(patternOrId)
      },
      getStyles: async (target: string, opts?: { tab?: BrowserPilotTab; includeInherited?: boolean; computedProperties?: string[] }) => {
        const t = await getTab(opts?.tab)
        const styles = await t.styles.getStyles(target, t.snapshots, opts)
        return formatStylesAsText(styles)
      },
      getReactInfo: async (target: string, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.getReactInfo(target)
      },
      waitForPageLoad: async (opts?: { tab?: BrowserPilotTab; timeoutMs?: number }) => {
        const t = await getTab(opts?.tab)
        return await waitForPageLoad(t.session, opts)
      },
      waitForSelector: async (selector: string, opts?: { tab?: BrowserPilotTab; state?: WaitSelectorState; visible?: boolean; timeoutMs?: number; frame?: string }) => {
        const t = await getTab(opts?.tab)
        return await waitForSelector(t.session, selector, opts, t.snapshots)
      },
      waitForText: async (text: string | RegExp, opts?: { tab?: BrowserPilotTab; timeoutMs?: number; frame?: string; gone?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await waitForText(t.session, text, opts)
      },
      waitForUrl: async (pattern: string | RegExp, opts?: { tab?: BrowserPilotTab; timeoutMs?: number }) => {
        const t = await getTab(opts?.tab)
        return await waitForUrl(t.session, pattern, opts)
      },
      waitForResponse: async (opts: WaitForResponseOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts.tab)
        return await t.network.waitForResponse(opts)
      },
      waitForFunction: async <T = unknown>(expression: string, opts?: { tab?: BrowserPilotTab; timeoutMs?: number; frame?: string }) => {
        const t = await getTab(opts?.tab)
        return await waitForFunction<T>(t.session, expression, opts)
      },
      waitForPopup: async (opts?: { action?: () => Promise<unknown>; timeoutMs?: number }) => {
        return await trackTab(await host.waitForPopup({ ...opts, sessionId, signal: controlFor() }))
      },
      cdp: async (method: string, params?: Record<string, unknown>, tab?: BrowserPilotTab) => {
        const t = await getTab(tab)
        return await t.session.send(method, params)
      },
      getDebugger: async (tab?: BrowserPilotTab) => (await getTab(tab)).debugger,
      getLiveEditor: async (tab?: BrowserPilotTab) => (await getTab(tab)).editor,
      getRecorder: async (tab?: BrowserPilotTab) => (await getTab(tab)).recorder,
      getPerformance: async (tab?: BrowserPilotTab) => (await getTab(tab)).performance,
      downloads: {
        configure: async (downloadDir?: string, tab?: BrowserPilotTab) => (await getTab(tab)).downloads.configure(downloadDir),
        list: async (tab?: BrowserPilotTab) => (await getTab(tab)).downloads.list(),
        waitFor: async (opts?: { timeoutMs?: number; filenamePattern?: string | RegExp; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).downloads.waitForDownload(opts),
      },
      actionRecorder: {
        start: async (opts?: { maskPasswords?: boolean; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).actionRecorder.start(opts),
        stop: async (tab?: BrowserPilotTab) => (await getTab(tab)).actionRecorder.stop(),
        steps: async (tab?: BrowserPilotTab) => (await getTab(tab)).actionRecorder.getSteps(),
        setAssertMode: async (enabled: boolean, tab?: BrowserPilotTab) =>
          (await getTab(tab)).actionRecorder.setAssertMode(enabled),
      },
      trace: {
        start: async (opts?: { title?: string; screenshots?: boolean; snapshots?: boolean; networkBodies?: boolean; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).trace.start(opts),
        stop: async (opts?: { path?: string; format?: 'html' | 'json'; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).trace.stop(opts),
        status: async (tab?: BrowserPilotTab) => (await getTab(tab)).trace.getStatus(),
      },
      bookmarks: (() => {
        const rpc = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
          const transport = host.transport as { rpc?: (m: string, p?: Record<string, unknown>) => Promise<T> }
          if (typeof transport.rpc !== 'function') {
            throw new Error(
              'Chrome bookmarks require the BrowserPilot Chrome extension (not available in standalone Direct CDP mode).',
            )
          }
          return await transport.rpc(method, params)
        }
        return {
          tree: (opts?: { parentId?: string; folderPath?: string; maxDepth?: number; foldersOnly?: boolean }) =>
            rpc<{ roots: BookmarkNode[]; totalFolders: number; totalBookmarks: number }>('bookmarks.tree', opts ?? {}),
          search: (queryOrOpts: string | { query?: string; url?: string; title?: string; limit?: number }) =>
            rpc<{ matches: BookmarkNode[]; total: number }>(
              'bookmarks.search',
              typeof queryOrOpts === 'string' ? { query: queryOrOpts } : queryOrOpts,
            ),
          create: (opts: {
            title: string
            url?: string
            parentId?: string
            folderPath?: string
            index?: number
            ensureFolder?: boolean
            skipDuplicates?: boolean
            dedupeScope?: 'global' | 'folder'
          }) => rpc<{ node?: BookmarkNode; created?: boolean; skipped?: boolean; existingId?: string; existingPath?: string; createdFolders: BookmarkNode[] }>('bookmarks.create', opts),
          createFolder: (title: string, opts?: { parentId?: string; folderPath?: string; index?: number; ensureFolder?: boolean }) =>
            rpc<{ node: BookmarkNode; created: boolean; createdFolders: BookmarkNode[] }>('bookmarks.create', {
              ...(opts ?? {}),
              title,
            }),
          batchCreate: (
            items: BookmarkBatchItemInput[],
            opts?: { parentId?: string; folderPath?: string; ensureFolder?: boolean; skipDuplicates?: boolean; dedupeScope?: 'global' | 'folder' },
          ) => rpc<BookmarkBatchResult>('bookmarks.batchCreate', { ...(opts ?? {}), items }),
          update: (id: string, changes: { title?: string; url?: string }) =>
            rpc<{ node: BookmarkNode }>('bookmarks.update', { id, ...changes }),
          move: (id: string, destination: { parentId?: string; folderPath?: string; index?: number; ensureFolder?: boolean }) =>
            rpc<{ node: BookmarkNode; createdFolders: BookmarkNode[] }>('bookmarks.move', { id, ...destination }),
          remove: (id: string, opts?: { recursive?: boolean }) =>
            rpc<{ removed: boolean; id: string; recursive: boolean }>('bookmarks.remove', { id, ...(opts ?? {}) }),
        }
      })(),
      createDemoVideo,
    }

    const context = vm.createContext(
      helpers,
      sandboxMode === 'restricted'
        ? { codeGeneration: { strings: false, wasm: false } }
        : undefined,
    )
    const wrapped = `(async () => {\n${code}\n})()`

    let savedTracePath: string | undefined
    const finalizeAutoTrace = async () => {
      const targetTab: BrowserPilotTab | null = autoTracedTab
      if (options.tracePath && targetTab && targetTab.trace.isActive()) {
        const stopped = await targetTab.trace.stop({ path: options.tracePath }).catch(() => null)
        savedTracePath = stopped?.summary.path
      }
    }

    try {
      const script = new vm.Script(wrapped, { filename: `browserpilot-session-${sessionId}.js` })
      const promise = script.runInContext(context, { timeout: timeoutMs }) as Promise<unknown>
      const returnValue = await Promise.race([
        promise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Execution timed out after ${timeoutMs}ms`)), timeoutMs),
        ),
      ])

      await finalizeAutoTrace()

      const activeTabAfter = sess.activeTabId !== undefined ? host.getTrackedTab(sess.activeTabId) : trackedTab
      const uncaughtBrowserErrors = activeTabAfter
        ? activeTabAfter.console.getErrorsSince(activeTabAfter === trackedTab ? beforeErrorId : 0).map((e) => e.text)
        : []

      return {
        stdout: logs.join('\n'),
        returnValue,
        durationMs: Date.now() - start,
        uncaughtBrowserErrors,
        ...(savedTracePath ? { tracePath: savedTracePath } : {}),
      }
    } catch (err) {
      await finalizeAutoTrace()
      return {
        stdout: logs.join('\n'),
        error: err instanceof Error ? err.stack || err.message : String(err),
        durationMs: Date.now() - start,
        uncaughtBrowserErrors: [],
        ...(savedTracePath ? { tracePath: savedTracePath } : {}),
      }
    }
}
