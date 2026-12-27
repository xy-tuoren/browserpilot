import type { AssertionDiagnostic, FrameInfo } from '@browserpilot/protocol'
import type { TabCDPSession } from './cdp-client.js'
import { Locator, STABLE_LOCATOR_FUNCTION } from './locator.js'
import { sampleLocator } from './locator/evaluator.js'
import {
  readElementViewportBox,
  releaseResolvedElement,
  resolveActionableForClick,
  resolveActionableForFill,
  resolveElement,
} from './page/actionability.js'
import { capturePageScreenshot, exportPageToPDF } from './page/capture.js'
import { findElementsByQuery, type FindElementMatch, type FindElementsOptions } from './page/find.js'
import {
  clearWebStorage,
  deletePageCookies,
  emulatePageEnvironment,
  evaluateInPage,
  getPageCookies,
  getWebStorage,
  grantBrowserPermissions,
  isPlainObjectCrossRealm,
  PageInitScriptRegistry,
  probeAndScrollPage,
  readPageClipboard,
  resetBrowserPermissions,
  scrollPageUntilTarget,
  WAIT_FOR_SCROLL_PAINT,
  setPageCookie,
  setPageViewport,
  setWebStorage,
  writePageClipboard,
  type PageEvaluateExpression,
  type PageEvaluateOptions,
} from './page/context.js'
import {
  fillElement,
  fillFormFields,
  selectDropdownOption,
  setCheckboxState,
  setRangeInputValue,
  typeIntoElement,
  uploadElementFiles,
  waitForPageFileChooser,
  type PageFormsDeps,
} from './page/forms.js'
import { requestActionApproval, requestHumanHandoff, type ActionApprovalOptions, type ActionApprovalResult, type HumanHandoffOptions } from './page/handoff.js'
import { modifierBitmask, PageInputDriver } from './page/input.js'
import { READ_ASSERTION_TEXT, textMismatch } from './page/assertion.js'
import { isSensitiveInput } from './page/sensitive-input.js'
import type {
  ClickOptions,
  DragOptions,
  EmulateOptions,
  FileChooserHandle,
  FillOptions,
  FormFieldInput,
  FormFillResult,
  HumanHandoffResult,
  InitScriptEntry,
  KeyModifier,
  MouseButton,
  PageActionReadyMeta,
  PageActionTraceInput,
  PageTraceHook,
  PdfOptions,
  ResolvedElement,
  ScreenshotOptions,
  ScrollResult,
  ScrollUntilOptions,
  ScrollUntilResult,
  SwipeOptions,
  WaitForFileChooserOptions,
} from './page/types.js'
import { SnapshotRefError, isSnapshotRefSyntax, type SnapshotEngine } from './snapshot.js'
import { sleep, waitForCondition, waitForPageLoad, waitForSelector, WaitTimeoutError, type WaitSelectorState } from './wait.js'

export type { ActionApprovalResult, FindElementMatch, FindElementsOptions }
export type {
  ClickOptions,
  DragOptions,
  EmulateOptions,
  FileChooserHandle,
  FillOptions,
  FormFieldInput,
  FormFillResult,
  HumanHandoffResult,
  InitScriptEntry,
  KeyModifier,
  MouseButton,
  PageActionReadyMeta,
  PageActionTraceInput,
  PageTraceHook,
  PdfOptions,
  ResolvedElement,
  ScreenshotOptions,
  ScrollResult,
  ScrollUntilOptions,
  ScrollUntilResult,
  SwipeOptions,
  WaitForFileChooserOptions,
} from './page/types.js'

/**
 * Pure-CDP Page Controller executing browser-trusted (`isTrusted === true`)
 * interactions, waits, uploads, captures, and context controls without Playwright/Puppeteer.
 */
export class PageController {
  readonly session: TabCDPSession
  readonly snapshotEngine: SnapshotEngine
  private readonly input: PageInputDriver
  private readonly initScripts: PageInitScriptRegistry
  private traceHook?: PageTraceHook
  private gifCaptureHook?: { isRecording: () => boolean; captureFrame: (label: string, point?: { x: number; y: number }) => Promise<unknown> }
  private traceDepth = 0
  private view = Symbol()

  /** In-memory identity for actions tied to an observed page, including same-document route changes. */
  get navigationToken(): symbol { return this.view }

  constructor(session: TabCDPSession, snapshotEngine: SnapshotEngine) {
    this.session = session
    this.snapshotEngine = snapshotEngine
    session.on('Page.frameNavigated', ({ frame }, sessionId) => {
      if (!sessionId && frame && !(frame as { parentId?: string }).parentId) {
        this.invalidateDocument()
      }
    })
    session.on('Page.navigatedWithinDocument', (_params, sessionId) => {
      if (!sessionId) this.view = Symbol()
    })
    this.input = new PageInputDriver(session)
    this.initScripts = new PageInitScriptRegistry(session, <T = unknown>(expr: string) => this.evaluate<T>(expr))
  }

  /** A detached session may have missed a reload while CDP events were unavailable. */
  invalidateDocument(): void {
    this.view = Symbol()
    this.snapshotEngine.documentChanged(this.session.tabId)
  }

  setTraceHook(hook?: PageTraceHook): void {
    this.traceHook = hook
  }

  setGifHook(
    hook?: { isRecording: () => boolean; captureFrame: (label: string, point?: { x: number; y: number }) => Promise<unknown> },
  ): void {
    this.gifCaptureHook = hook
  }

  private async runTraced<T>(
    input: PageActionTraceInput,
    fn: (markReady: (meta?: PageActionReadyMeta) => Promise<void>) => Promise<T>,
    onInputSensitivity?: (sensitive: boolean) => void,
  ): Promise<T> {
    const needTrace = this.traceDepth === 0 && Boolean(this.traceHook?.isActive())
    const needGif = this.traceDepth === 0 && Boolean(this.gifCaptureHook?.isRecording())
    const recordsInput = (input.action === 'fill' || input.action === 'type') && input.value !== undefined
    if (!needTrace && !needGif && !(recordsInput && onInputSensitivity)) {
      return await fn(async () => {})
    }
    // Start redacted so failed resolution never writes an unclassified secret to a trace.
    const recordedInput = recordsInput
      ? { ...input, title: `${input.action} ${input.target ?? 'keyboard'} = "<REDACTED>"`, value: '<REDACTED>' }
      : input
    this.traceDepth++
    let capturedPoint = input.point
    let observedSensitive = false
    let inputSensitive = true
    const wrappedFn = async (traceMarkReady: (meta?: PageActionReadyMeta) => Promise<void>) => {
      const res = await fn(async (meta) => {
        if (meta?.point) capturedPoint = meta.point
        if (recordsInput) {
          observedSensitive ||= /password|passwd|pwd|secret|token/i.test(input.target ?? '') ||
            await isSensitiveInput(this.session, meta?.element, meta?.inspectFocused)
          inputSensitive = observedSensitive
          recordedInput.title = observedSensitive
            ? `${input.action} ${input.target ?? 'keyboard'} = "<REDACTED>"`
            : input.title
          recordedInput.value = observedSensitive ? '<REDACTED>' : input.value
        }
        await traceMarkReady(meta)
      })
      if (needGif) {
        await this.gifCaptureHook?.captureFrame(recordedInput.title, capturedPoint).catch(() => {})
      }
      return res
    }
    try {
      if (needTrace && this.traceHook) {
        return await this.traceHook.runStep(recordedInput, wrappedFn)
      }
      return await wrappedFn(async () => {})
    } finally {
      this.traceDepth--
      if (recordsInput) onInputSensitivity?.(inputSensitive)
    }
  }

  private get actionabilityDeps() {
    return {
      session: this.session,
      snapshotEngine: this.snapshotEngine,
      evaluate: <T = unknown>(expr: string) => this.evaluate<T>(expr),
    }
  }

  private get formsDeps(): PageFormsDeps {
    return {
      session: this.session,
      evaluate: <T = unknown>(expr: string) => this.evaluate<T>(expr),
      resolveElement: (t, timeout, opts) => this.resolveElement(t, timeout, opts),
      resolveActionableForClick: (t, opts) => resolveActionableForClick(this.actionabilityDeps, t, opts),
      resolveActionableForFill: (t, opts) => resolveActionableForFill(this.actionabilityDeps, t, opts),
      mouseClick: (x, y, underOwnPill) => this.clickPoint(x, y, underOwnPill),
      pressKey: (combo) => this.pressKey(combo),
      click: (target, opts) => this.click(target, opts),
    }
  }

  locator(selector: string): Locator {
    return new Locator(this, selector)
  }

  frameLocator(iframeSelector: string): Locator {
    return new Locator(this, iframeSelector)
  }

  async listFrames(): Promise<FrameInfo[]> {
    return await this.session.listFrames()
  }

  async waitForLocator(
    selector: string,
    options: { state?: WaitSelectorState; timeoutMs?: number; frame?: string; signal?: AbortSignal } = {},
  ): Promise<boolean> {
    return this.runTraced(
      { action: 'waitForSelector', target: selector, title: `wait for ${options.state ?? 'visible'} ${selector}`, captureBeforeImmediately: true },
      () => waitForSelector(this.session, selector, options, this.snapshotEngine),
    )
  }

  /** Poll after re-renders. Keep both the form value and the expectation out of trace labels and errors. */
  async assertLocator(
    selector: string, kind: 'text' | 'text_exact' | 'value', expected: string, timeoutMs = 5_000,
    onFailure?: (diagnostic: AssertionDiagnostic) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const action = `assert_${kind}`
    const title = `${action} ${selector}`
    const text = kind !== 'value'
    const read = text ? READ_ASSERTION_TEXT
      : `function() { return { text: this.isContentEditable ? this.innerText : ('value' in this ? String(this.value) : null) }; }`
    const wanted = text ? expected.replace(/\s+/g, ' ').trim() : expected
    if (text && !wanted) throw new Error('Expected text cannot be empty')
    await this.runTraced({ action, title, target: selector, captureBeforeImmediately: true }, async () => {
      const diagnosticKind = text ? 'text' : 'value'
      let diagnostic: AssertionDiagnostic = { kind: diagnosticKind, problem: 'unreadable' }
      try {
        await waitForCondition(async () => {
          const sample = await sampleLocator<{ text: string | null; preview?: boolean }>(
            this.session, selector, { snapshots: this.snapshotEngine }, read,
          )
          if (sample.state === 'detached' && isSnapshotRefSyntax(selector)) {
            throw new SnapshotRefError(`Stale snapshot ref "${selector}". Take a fresh snapshot before checking again.`)
          }
          if (sample.state !== 'visible') {
            diagnostic = { kind: diagnosticKind, problem: 'not-visible' }
            return false
          }
          if (text) {
            const actual = (sample.value.text ?? '').replace(/\s+/g, ' ').trim()
            if (kind === 'text_exact' ? actual === wanted : actual.includes(wanted)) return true
            if (onFailure) diagnostic = textMismatch(selector, wanted, actual, Boolean(sample.value.preview))
            return false
          }
          diagnostic = { kind: 'value', problem: 'mismatch' }
          return sample.value.text === wanted
        }, { timeoutMs, description: title, signal })
      } catch (cause) {
        signal?.throwIfAborted()
        if (cause instanceof SnapshotRefError) throw cause
        onFailure?.(diagnostic)
        throw new Error(`Assertion failed (${title}) after ${timeoutMs}ms`, { cause })
      }
    })
  }

  get tabId(): number {
    return this.session.tabId
  }

  // ============================================================================
  // Navigation
  // ============================================================================

  async getUrlAndTitle(): Promise<{ url: string; title: string }> {
    const res = await this.session.send<{ result?: { value?: { url: string; title: string } } }>('Runtime.evaluate', {
      expression: '({ url: location.href, title: document.title })',
      returnByValue: true,
    })
    return res.result?.value ?? { url: '', title: '' }
  }

  async navigate(
    url: string,
    options: { waitUntil?: 'none' | 'domcontentloaded' | 'load' | 'networkidle'; timeoutMs?: number } = {},
  ): Promise<{ url: string; title: string }> {
    return await this.runTraced(
      { action: 'navigate', title: `navigate ${url}`, value: url, captureBeforeImmediately: true },
      async () => {
        await this.session.ensureBaseDomains()
        const waitUntil = options.waitUntil ?? 'domcontentloaded'
        const timeoutMs = options.timeoutMs ?? 30_000

        const domContentLoaded =
          waitUntil === 'domcontentloaded' || waitUntil === 'load' || waitUntil === 'networkidle'
            ? this.session.once('Page.domContentEventFired', undefined, timeoutMs).catch(() => null)
            : null
        const loadEvent =
          waitUntil === 'load'
            ? this.session.once('Page.loadEventFired', undefined, timeoutMs).catch(() => null)
            : null

        this.session.showActivity('navigate')
        const navRes = await this.session.send<{ errorText?: string }>('Page.navigate', { url }, { timeoutMs })
        if (navRes.errorText) {
          throw new Error(`Navigation to "${url}" failed: ${navRes.errorText}`)
        }

        if (domContentLoaded) await domContentLoaded
        if (loadEvent) await loadEvent
        if (waitUntil === 'networkidle') {
          await waitForPageLoad(this.session, { timeoutMs: Math.min(timeoutMs, 8_000) })
        }

        return await this.getUrlAndTitle()
      },
    )
  }

  async reload(ignoreCache = false): Promise<{ url: string; title: string }> {
    return await this.runTraced(
      { action: 'reload', title: 'reload page', captureBeforeImmediately: true },
      async () => {
        await this.session.ensureBaseDomains()
        const loaded = this.session.once('Page.domContentEventFired', undefined, 20_000).catch(() => null)
        this.session.showActivity('navigate')
        await this.session.send('Page.reload', { ignoreCache })
        await loaded
        return await this.getUrlAndTitle()
      },
    )
  }

  async goBack(): Promise<{ url: string; title: string }> {
    return await this.runTraced(
      { action: 'goBack', title: 'goBack', captureBeforeImmediately: true },
      async () => {
        const hist = await this.session.send<{ currentIndex: number; entries: Array<{ id: number }> }>(
          'Page.getNavigationHistory',
        )
        if (hist.currentIndex > 0) {
          await this.session.send('Page.navigateToHistoryEntry', {
            entryId: hist.entries[hist.currentIndex - 1].id,
          })
          await waitForPageLoad(this.session, { timeoutMs: 5_000 })
        }
        return await this.getUrlAndTitle()
      },
    )
  }

  async goForward(): Promise<{ url: string; title: string }> {
    return await this.runTraced(
      { action: 'goForward', title: 'goForward', captureBeforeImmediately: true },
      async () => {
        const hist = await this.session.send<{ currentIndex: number; entries: Array<{ id: number }> }>(
          'Page.getNavigationHistory',
        )
        if (hist.currentIndex < hist.entries.length - 1) {
          await this.session.send('Page.navigateToHistoryEntry', {
            entryId: hist.entries[hist.currentIndex + 1].id,
          })
          await waitForPageLoad(this.session, { timeoutMs: 5_000 })
        }
        return await this.getUrlAndTitle()
      },
    )
  }

  // ============================================================================
  // Element Resolution & Trusted Mouse / Keyboard Interaction
  // ============================================================================

  async resolveElement(
    target: string,
    timeoutMs: number = 8_000,
    options: { allowHidden?: boolean; strict?: boolean; needBackendNodeId?: boolean } = {},
  ): Promise<ResolvedElement> {
    return await resolveElement(this.actionabilityDeps, target, timeoutMs, options)
  }

  async find(query: string, options: FindElementsOptions = {}): Promise<FindElementMatch[]> {
    return await findElementsByQuery(this.actionabilityDeps, query, options)
  }

  async readElementProperty<T = unknown>(target: string | ResolvedElement, functionDeclaration: string, timeoutMs = 8_000): Promise<T> {
    const el = typeof target === 'string' ? await this.resolveElement(target, timeoutMs, { allowHidden: true }) : target
    try {
      const res = await this.session.send<{
        result?: { value?: T }
        exceptionDetails?: { text?: string; exception?: { description?: string } }
      }>(
        'Runtime.callFunctionOn',
        {
          objectId: el.objectId,
          functionDeclaration,
          returnByValue: true,
          awaitPromise: true,
        },
        { sessionId: el.sessionId },
      )
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Evaluation error')
      }
      return res.result?.value as T
    } finally {
      if (typeof target === 'string') releaseResolvedElement(this.session, el)
    }
  }

  async getLocatorString(target: string, timeoutMs = 8_000): Promise<string> {
    return await this.readElementProperty<string>(target, STABLE_LOCATOR_FUNCTION, timeoutMs)
  }

  /** Resolve snapshot refs before activation. A local selector from a child frame
   * must round-trip to the exact same DOM node, including its CDP session. */
  async getReplayLocator(ref: string): Promise<string | undefined> {
    const options = { allowHidden: true, strict: true, needBackendNodeId: true }
    const original = await this.resolveElement(ref, 250, options)
    try {
      let selector = await this.readElementProperty<string>(original, STABLE_LOCATOR_FUNCTION)
      // The DOM selector already ascends same-origin frames. At an out-of-process
      // boundary only the parent CDP session can resolve the frame owner.
      let childId = original.sessionId
      const seen = new Set<string>()
      while (childId) {
        const child = this.session.getChildSessions().find(item => item.sessionId === childId)
        if (!child?.targetId || seen.has(childId)) return
        seen.add(childId)
        childId = child.parentSessionId
        const route = { sessionId: childId }
        const { backendNodeId } = await this.session.send<{ backendNodeId: number }>(
          'DOM.getFrameOwner', { frameId: child.targetId }, route)
        const { object } = await this.session.send<{ object: { objectId: string } }>('DOM.resolveNode', { backendNodeId }, route)
        try {
          const { result } = await this.session.send<{ result: { value?: string } }>('Runtime.callFunctionOn', {
            objectId: object.objectId, functionDeclaration: STABLE_LOCATOR_FUNCTION, returnByValue: true,
          }, route)
          if (!result.value) return
          selector = result.value + ' >> ' + selector
        } finally {
          void this.session.send('Runtime.releaseObject', { objectId: object.objectId }, route).catch(() => {})
        }
      }
      if (!selector || !original.backendNodeId || />>\s*nth=/.test(selector)) return
      const check = await this.resolveElement(selector, 250, options)
      try {
        if (check.sessionId === original.sessionId && check.backendNodeId === original.backendNodeId) return selector
      } finally {
        releaseResolvedElement(this.session, check)
      }
    } finally {
      releaseResolvedElement(this.session, original)
    }
  }

  async click(targetOrCoords: string | { x: number; y: number }, options: ClickOptions = {}): Promise<void> {
    const button = options.button ?? 'left'
    const clickCount = options.clickCount ?? 1
    const modifiers = modifierBitmask(options.modifiers)
    const actionName = clickCount >= 2 ? 'dblclick' : button === 'right' ? 'rightClick' : 'click'
    const label =
      typeof targetOrCoords === 'string'
        ? targetOrCoords
        : `(${Math.round(targetOrCoords.x)}, ${Math.round(targetOrCoords.y)})`

    await this.runTraced(
      {
        action: actionName,
        title: `${actionName} ${label}`,
        ...(typeof targetOrCoords === 'string' ? { target: targetOrCoords } : { point: targetOrCoords }),
      },
      async (markReady) => {
        let x: number
        let y: number
        let underOwnPill = false
        if (typeof targetOrCoords === 'string') {
          const checked = await resolveActionableForClick(this.actionabilityDeps, targetOrCoords, {
            timeoutMs: options.timeoutMs,
            force: options.force,
            strict: options.strict,
          })
          const el = checked.el
          try {
            await options.beforeActivate?.(el)
          } finally {
            releaseResolvedElement(this.session, el)
          }
          underOwnPill = checked.underOwnPill
          x = el.center.x
          y = el.center.y
          await markReady({ box: el.box, point: el.center })
          this.session.showActivity(actionName, { point: el.center, box: el.box })
        } else {
          x = targetOrCoords.x
          y = targetOrCoords.y
          await options.beforeActivate?.()
          await markReady({ point: { x, y } })
          this.session.showActivity(actionName, { point: { x, y } })
        }

        await this.clickPoint(x, y, underOwnPill, { button, clickCount, modifiers })
      },
    )
  }

  private async clickPoint(
    x: number, y: number, underOwnPill = false,
    options: { button?: MouseButton; clickCount?: number; modifiers?: number } = {},
  ): Promise<void> {
    await this.dispatchAtTarget(underOwnPill, () => this.mouseClick(x, y, options))
  }

  private async dispatchAtTarget(underOwnPill: boolean, dispatch: () => Promise<void>): Promise<void> {
    if (underOwnPill) {
      await this.evaluate(
        `(() => { const h = document.getElementById('__browserpilot_ui_host'); if (h) h.style.display = 'none'; })()`,
      ).catch(() => {})
    }
    try {
      await dispatch()
    } finally {
      if (underOwnPill) {
        await this.evaluate(
          `(() => { const h = document.getElementById('__browserpilot_ui_host'); if (h) h.style.display = ''; })()`,
        ).catch(() => {})
      }
    }
  }

  async dblclick(targetOrCoords: string | { x: number; y: number }): Promise<void> {
    await this.click(targetOrCoords, { clickCount: 2 })
  }

  async rightClick(targetOrCoords: string | { x: number; y: number }): Promise<void> {
    await this.click(targetOrCoords, { button: 'right' })
  }

  async hover(targetOrCoords: string | { x: number; y: number }, timeoutMs?: number): Promise<void> {
    const label =
      typeof targetOrCoords === 'string'
        ? targetOrCoords
        : `(${Math.round(targetOrCoords.x)}, ${Math.round(targetOrCoords.y)})`
    await this.runTraced(
      {
        action: 'hover',
        title: `hover ${label}`,
        ...(typeof targetOrCoords === 'string' ? { target: targetOrCoords } : { point: targetOrCoords }),
      },
      async (markReady) => {
        let x: number
        let y: number
        if (typeof targetOrCoords === 'string') {
          const el = await this.resolveElement(targetOrCoords, timeoutMs)
          releaseResolvedElement(this.session, el)
          x = el.center.x
          y = el.center.y
          await markReady({ box: el.box, point: el.center })
          this.session.showActivity('hover', { point: el.center, box: el.box })
        } else {
          x = targetOrCoords.x
          y = targetOrCoords.y
          await markReady({ point: { x, y } })
          this.session.showActivity('hover', { point: { x, y } })
        }
        await this.mouseMove(x, y)
      },
    )
  }

  mouseMove(x: number, y: number, options: { steps?: number } = {}): Promise<void> {
    return this.input.mouseMove(x, y, options)
  }

  mouseDown(
    x: number,
    y: number,
    opts: { button?: MouseButton; clickCount?: number; modifiers?: number } = {},
  ): Promise<void> {
    return this.input.mouseDown(x, y, opts)
  }

  mouseUp(
    x: number,
    y: number,
    opts: { button?: MouseButton; clickCount?: number; modifiers?: number } = {},
  ): Promise<void> {
    return this.input.mouseUp(x, y, opts)
  }

  mouseClick(
    x: number,
    y: number,
    opts: { button?: MouseButton; clickCount?: number; modifiers?: number } = {},
  ): Promise<void> {
    return this.input.mouseClick(x, y, opts)
  }

  wheel(deltaX: number, deltaY: number, pos?: { x: number; y: number }): Promise<void> {
    return this.input.wheel(deltaX, deltaY, pos)
  }

  async drag(
    from: string | { x: number; y: number },
    to: string | { x: number; y: number },
    options: DragOptions = {},
  ): Promise<void> {
    const mode = options.mode ?? 'auto'
    const startEl = typeof from === 'string' ? await this.resolveElement(from) : null
    const endEl = typeof to === 'string' ? await this.resolveElement(to) : null
    try {
      // Refresh startEl coordinates in case resolving `to` scrolled the viewport
      let start = startEl ? startEl.center : (from as { x: number; y: number })
      if (startEl && endEl) {
        const refreshedStart = await readElementViewportBox(this.session, startEl)
        if (refreshedStart) {
          start = {
            x: Math.round(refreshedStart.x + refreshedStart.width / 2),
            y: Math.round(refreshedStart.y + refreshedStart.height / 2),
          }
        }
      }
      const end = endEl ? endEl.center : (to as { x: number; y: number })

      this.session.showActivity('drag', { point: start })
      let useHtml5 = mode === 'html5'
      if (mode === 'auto') {
        const checkDraggable = await this.evaluate<boolean>(
          `(() => {
            const deepHit = (root, x, y) => {
              let h = root.elementFromPoint(x, y);
              while (h && h.shadowRoot) {
                const inner = h.shadowRoot.elementFromPoint(x, y);
                if (!inner || inner === h) break;
                h = inner;
              }
              return h;
            };
            const el = deepHit(document, ${Math.round(start.x)}, ${Math.round(start.y)});
            if (!el) return false;
            const d = el.closest?.('[draggable="true"]');
            return Boolean(d || el.draggable === true);
          })()`,
        ).catch(() => false)
        useHtml5 = Boolean(checkDraggable)
      }

      if (useHtml5) {
        await this.mouseMove(start.x, start.y)
        await this.evaluate(
          `(() => {
            const deepHit = (root, x, y) => {
              let h = root.elementFromPoint(x, y);
              while (h && h.shadowRoot) {
                const inner = h.shadowRoot.elementFromPoint(x, y);
                if (!inner || inner === h) break;
                h = inner;
              }
              return h;
            };
            const sx = ${Math.round(start.x)}, sy = ${Math.round(start.y)};
            const ex = ${Math.round(end.x)}, ey = ${Math.round(end.y)};
            const rawSrc = deepHit(document, sx, sy);
            const src = rawSrc?.closest?.('[draggable="true"]') || rawSrc;
            const dst = deepHit(document, ex, ey);
            if (!src || !dst) return false;
            const dt = new DataTransfer();
            const fire = (target, type, x, y) => {
              const ev = new DragEvent(type, {
                bubbles: true,
                cancelable: true,
                composed: true,
                clientX: x,
                clientY: y,
                dataTransfer: dt,
              });
              target.dispatchEvent(ev);
            };
            fire(src, 'dragstart', sx, sy);
            fire(dst, 'dragenter', ex, ey);
            fire(dst, 'dragover', ex, ey);
            fire(dst, 'drop', ex, ey);
            fire(src, 'dragend', ex, ey);
            return true;
          })()`,
        )
        await this.mouseMove(end.x, end.y, { steps: Math.min(6, options.steps ?? 6) })
        return
      }

      await this.mouseStroke([start, end], { stepsPerSegment: options.steps ?? 12 })
    } finally {
      releaseResolvedElement(this.session, startEl)
      releaseResolvedElement(this.session, endEl)
    }
  }

  async tap(targetOrCoords: string | { x: number; y: number }, timeoutMs?: number, beforeActivate?: ClickOptions['beforeActivate']): Promise<void> {
    const label =
      typeof targetOrCoords === 'string'
        ? targetOrCoords
        : `(${Math.round(targetOrCoords.x)}, ${Math.round(targetOrCoords.y)})`
    await this.runTraced(
      {
        action: 'tap',
        title: `tap ${label}`,
        ...(typeof targetOrCoords === 'string' ? { target: targetOrCoords } : { point: targetOrCoords }),
      },
      async (markReady) => {
        if (typeof targetOrCoords === 'string') {
          const { el, underOwnPill } = await resolveActionableForClick(this.actionabilityDeps, targetOrCoords, { timeoutMs })
          try {
            await beforeActivate?.(el)
          } finally {
            releaseResolvedElement(this.session, el)
          }
          await markReady({ box: el.box, point: el.center })
          this.session.showActivity('tap', { point: el.center, box: el.box })
          await this.dispatchAtTarget(underOwnPill, () => this.input.touchTap(el.center.x, el.center.y))
        } else {
          await beforeActivate?.()
          await markReady({ point: targetOrCoords })
          this.session.showActivity('tap', { point: targetOrCoords })
          await this.input.touchTap(targetOrCoords.x, targetOrCoords.y)
        }
      },
    )
  }

  async swipe(
    from: string | { x: number; y: number },
    to: string | { x: number; y: number },
    options: SwipeOptions = {},
  ): Promise<void> {
    const startEl = typeof from === 'string' ? await this.resolveElement(from) : null
    const endEl = typeof to === 'string' ? await this.resolveElement(to) : null
    releaseResolvedElement(this.session, startEl)
    releaseResolvedElement(this.session, endEl)
    const start = startEl ? startEl.center : (from as { x: number; y: number })
    const end = endEl ? endEl.center : (to as { x: number; y: number })
    await this.runTraced(
      {
        action: 'swipe',
        title: `swipe (${Math.round(start.x)},${Math.round(start.y)}) -> (${Math.round(end.x)},${Math.round(end.y)})`,
        point: start,
      },
      async () => {
        this.session.showActivity('swipe', { point: start })
        await this.input.touchSwipe(start, end, options)
      },
    )
  }

  scrollUntil(target: string, options: ScrollUntilOptions = {}): Promise<ScrollUntilResult> {
    return scrollPageUntilTarget(
      {
        revealTarget: async (sel, settleMs) => {
          const locator = this.locator(sel)
          // Probe without scrolling. Once a virtual row is present, don't advance the wheel
          // while centering it can synchronously or asynchronously replace its DOM node.
          if (!isSnapshotRefSyntax(sel) && !(await locator.isVisible())) return false
          const renderBudget = Math.max(400, Math.min(settleMs * 4, 1_500))
          try {
            return await waitForCondition(async () => {
              const match = await this.resolveElement(sel, 0)
              try {
                await this.readElementProperty(match, WAIT_FOR_SCROLL_PAINT)
                await sleep(settleMs)
                // A replacement may match the selector but still be mid-render.
                // Require one node to survive the whole interval before returning.
                const connected = await this.readElementProperty<boolean>(match, 'function() { return this.isConnected }')
                return connected && await locator.isVisible()
              } finally {
                releaseResolvedElement(this.session, match)
              }
            }, {
              timeoutMs: renderBudget + settleMs, intervalMs: 40, description: 'the revealed row to render',
              signal: this.session.takeoverSignal,
            })
          } catch (error) {
            if (error instanceof WaitTimeoutError) return false
            throw error
          }
        },
        scroll: (opts) => this.scroll(opts),
      },
      target,
      options,
    )
  }

  mouseStroke(
    points: Array<{ x: number; y: number }>,
    options: { button?: MouseButton; stepsPerSegment?: number; delayMs?: number } = {},
  ): Promise<void> {
    return this.input.mouseStroke(points, options)
  }

  async pressKey(
    combo: string,
    options: { modifiers?: KeyModifier[]; action?: 'press' | 'down' | 'up'; repeat?: number } = {},
  ): Promise<void> {
    await this.runTraced(
      { action: 'pressKey', title: `pressKey ${combo}`, key: combo, captureBeforeImmediately: true },
      async () => {
        this.session.showActivity('key')
        await this.input.pressKey(combo, options)
      },
    )
  }

  keyDown(keyName: string, modifiers = 0): Promise<void> {
    return this.input.keyDown(keyName, modifiers)
  }

  keyUp(keyName: string, modifiers = 0): Promise<void> {
    return this.input.keyUp(keyName, modifiers)
  }

  scroll(options: {
    target?: string
    deltaX?: number
    deltaY?: number
    direction?: 'up' | 'down' | 'left' | 'right'
    amount?: number
    settleMs?: number
  }): Promise<ScrollResult> {
    return probeAndScrollPage(
      {
        session: this.session,
        evaluate: <T = unknown>(expr: string) => this.evaluate<T>(expr),
        resolveElement: (target) => this.resolveElement(target),
        wheel: (dx, dy, pos) => this.wheel(dx, dy, pos),
      },
      options,
    )
  }

  // ============================================================================
  // Forms, Inputs, Checkboxes, Selects & File Uploads
  // ============================================================================

  async fill(target: string, value: string, options: FillOptions = {}): Promise<void> {
    const preview = /password|passwd|pwd|secret|token/i.test(target)
      ? '<REDACTED>'
      : value.length > 40
        ? `${value.slice(0, 40)}…`
        : value
    await this.runTraced(
      { action: 'fill', title: `fill ${target} = ${JSON.stringify(preview)}`, target, value },
      (markReady) => fillElement(this.formsDeps, target, value, options, markReady),
      options.onInputSensitivity,
    )
  }

  async type(
    target: string | null,
    text: string,
    options: { delayMs?: number; onInputSensitivity?: (sensitive: boolean) => void } = {},
  ): Promise<void> {
    await this.runTraced(
      {
        action: 'type',
        title: target ? `type ${target}` : 'type keyboard',
        ...(target ? { target } : {}),
        value: text,
        captureBeforeImmediately: !target,
      },
      (markReady) => typeIntoElement(this.formsDeps, target, text, options, markReady),
      options.onInputSensitivity,
    )
  }

  async check(target: string, options: Pick<ClickOptions, 'timeoutMs' | 'force' | 'strict'> = {}): Promise<boolean> {
    return await this.runTraced({ action: 'check', title: `check ${target}`, target }, (markReady) =>
      setCheckboxState(this.formsDeps, target, true, options, markReady),
    )
  }

  async uncheck(target: string, options: Pick<ClickOptions, 'timeoutMs' | 'force' | 'strict'> = {}): Promise<boolean> {
    return await this.runTraced({ action: 'uncheck', title: `uncheck ${target}`, target }, (markReady) =>
      setCheckboxState(this.formsDeps, target, false, options, markReady),
    )
  }

  setRangeValue(target: string, value: number | string, timeoutMs?: number): Promise<string> {
    return setRangeInputValue(this.formsDeps, target, value, timeoutMs)
  }

  fillForm(fields: FormFieldInput[]): Promise<FormFillResult> {
    return fillFormFields(
      {
        ...this.formsDeps,
        fill: (t, v) => this.fill(t, v),
        check: (t) => this.check(t),
        uncheck: (t) => this.uncheck(t),
        selectOption: (t, vals) => this.selectOption(t, vals),
        setRangeValue: (t, val) => this.setRangeValue(t, val),
        uploadFiles: (t, paths) => this.uploadFiles(t, paths),
      },
      fields,
    )
  }

  async selectOption(
    target: string, valueOrLabels: string | string[], options: Pick<ClickOptions, 'timeoutMs' | 'strict'> = {},
  ): Promise<string[]> {
    const wanted = Array.isArray(valueOrLabels) ? valueOrLabels : [valueOrLabels]
    return await this.runTraced(
      {
        action: 'selectOption',
        title: `selectOption ${target} = ${JSON.stringify(wanted.join(','))}`,
        target,
        value: wanted.join(','),
      },
      (markReady) => selectDropdownOption(this.formsDeps, target, wanted, markReady, options),
    )
  }

  waitForFileChooser(options: WaitForFileChooserOptions = {}): Promise<FileChooserHandle> {
    return waitForPageFileChooser(this.session, options)
  }

  uploadFiles(target: string, filePaths: string[]): Promise<void> {
    return uploadElementFiles(this.formsDeps, target, filePaths)
  }

  // ============================================================================
  // Human Handoff, Capture, PDF & Evaluation
  // ============================================================================

  requestHumanHandoff(message: string, options: HumanHandoffOptions = {}): Promise<HumanHandoffResult> {
    return requestHumanHandoff(
      {
        session: this.session,
        evaluate: <T = unknown>(expr: string) => this.evaluate<T>(expr),
        getUrlAndTitle: () => this.getUrlAndTitle(),
      },
      message,
      options,
    )
  }

  requestActionApproval(options: ActionApprovalOptions): Promise<ActionApprovalResult> {
    return requestActionApproval(
      {
        session: this.session,
        evaluate: <T = unknown>(expr: string) => this.evaluate<T>(expr),
        getUrlAndTitle: () => this.getUrlAndTitle(),
      },
      options,
    )
  }

  printToPDF(options: PdfOptions = {}): Promise<{ base64: string; path?: string; sizeBytes: number }> {
    return exportPageToPDF(
      { session: this.session, evaluate: <T = unknown>(expr: string) => this.evaluate<T>(expr) },
      options,
    )
  }

  screenshot(options: ScreenshotOptions = {}) {
    return capturePageScreenshot(
      { session: this.session, evaluate: <T = unknown>(expr: string) => this.evaluate<T>(expr) },
      options,
    )
  }

  evaluate<T = unknown>(
    expression: PageEvaluateExpression,
    ...rest: unknown[]
  ): Promise<T> {
    if (typeof expression === 'function') {
      if (rest.length === 0) {
        return evaluateInPage<T>(this.session, expression, {})
      }
      const last = rest[rest.length - 1]
      const isPageEvalOpts = (val: unknown, allowSingleFrame: boolean): val is PageEvaluateOptions => {
        if (!isPlainObjectCrossRealm(val)) return false
        const keys = Object.keys(val)
        if (keys.length === 0) return allowSingleFrame
        if (!keys.every((k) => k === 'frame' || k === 'args')) return false
        if ('frame' in val && typeof val.frame !== 'string' && val.frame !== undefined) return false
        if ('args' in val && !Array.isArray(val.args) && val.args !== undefined) return false
        return 'args' in val || allowSingleFrame
      }
      // Single explicit `{ frame, args }` object from internal callers (`helpers.evaluate`)
      if (rest.length === 1 && isPageEvalOpts(last, expression.length === 0)) {
        return evaluateInPage<T>(this.session, expression, last)
      }
      // Variadic `page.evaluate(fn, arg1, arg2, ..., { frame })` when trailing arg exceeds fn.length
      if (rest.length > expression.length && isPageEvalOpts(last, true)) {
        return evaluateInPage<T>(this.session, expression, {
          frame: last.frame,
          args: last.args ?? rest.slice(0, -1),
        })
      }
      return evaluateInPage<T>(this.session, expression, { args: rest })
    }
    return evaluateInPage<T>(
      this.session,
      expression,
      (rest[0] as PageEvaluateOptions | undefined) ?? {},
    )
  }

  // ============================================================================
  // Clipboard, Init Scripts, Permissions, Emulation, Cookies & Storage
  // ============================================================================

  readClipboard(): Promise<{ text: string; html?: string }> {
    return readPageClipboard(this.session, <T = unknown>(expr: string) => this.evaluate<T>(expr))
  }

  writeClipboard(text: string, html?: string): Promise<void> {
    return writePageClipboard(this.session, <T = unknown>(expr: string) => this.evaluate<T>(expr), text, html)
  }

  addInitScript(script: string, options: { runNow?: boolean } = {}): Promise<InitScriptEntry> {
    return this.initScripts.add(script, options)
  }

  removeInitScript(id: string): Promise<boolean> {
    return this.initScripts.remove(id)
  }

  listInitScripts(): InitScriptEntry[] {
    return this.initScripts.list()
  }

  grantPermissions(permissions: string[], origin?: string): Promise<void> {
    return grantBrowserPermissions(
      this.session,
      <T = unknown>(expr: string) => this.evaluate<T>(expr),
      permissions,
      origin,
    )
  }

  resetPermissions(): Promise<void> {
    return resetBrowserPermissions(this.session)
  }

  setViewport(width: number, height: number, deviceScaleFactor = 1, mobile = false): Promise<void> {
    return setPageViewport(this.session, width, height, deviceScaleFactor, mobile)
  }

  emulate(options: EmulateOptions): Promise<void> {
    return emulatePageEnvironment(this.session, options)
  }

  getCookies(urls?: string[]): Promise<Array<Record<string, unknown>>> {
    return getPageCookies(this.session, () => this.getUrlAndTitle(), urls)
  }

  setCookie(cookie: {
    name: string
    value: string
    url?: string
    domain?: string
    path?: string
    secure?: boolean
    httpOnly?: boolean
    sameSite?: 'Strict' | 'Lax' | 'None'
    expires?: number
  }): Promise<boolean> {
    return setPageCookie(this.session, () => this.getUrlAndTitle(), cookie)
  }

  deleteCookies(name: string, options: { url?: string; domain?: string; path?: string } = {}): Promise<void> {
    return deletePageCookies(this.session, () => this.getUrlAndTitle(), name, options)
  }

  getStorage(kind: 'local' | 'session'): Promise<Record<string, string>> {
    return getWebStorage(<T = unknown>(expr: string) => this.evaluate<T>(expr), kind)
  }

  setStorage(kind: 'local' | 'session', key: string, value: string): Promise<void> {
    return setWebStorage(<T = unknown>(expr: string) => this.evaluate<T>(expr), kind, key, value)
  }

  clearStorage(kind: 'local' | 'session'): Promise<void> {
    return clearWebStorage(<T = unknown>(expr: string) => this.evaluate<T>(expr), kind)
  }
}
