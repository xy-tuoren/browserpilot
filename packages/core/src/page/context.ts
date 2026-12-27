import type { TabCDPSession } from '../cdp-client.js'
import { sleep } from '../wait.js'
import { releaseResolvedElement } from './actionability.js'
import type {
  EmulateOptions,
  InitScriptEntry,
  ResolvedElement,
  ScrollResult,
  ScrollUntilOptions,
  ScrollUntilResult,
} from './types.js'

export type PageEvaluateExpression = string | ((...args: any[]) => unknown)

export interface PageEvaluateOptions {
  frame?: string
  args?: unknown[]
}

export function isPlainObjectCrossRealm(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false
  // Objects created inside vm.runInContext come from the sandbox realm,
  // so their prototype is the VM's Object.prototype (whose own prototype is null).
  const proto = Object.getPrototypeOf(val)
  if (proto !== null && Object.getPrototypeOf(proto) !== null) return false
  return Object.prototype.toString.call(val) === '[object Object]'
}

function normalizeFunctionSource(fnSource: string): string {
  const trimmed = fnSource.trim()
  if (/\{\s*\[native code\]\s*\}$/.test(trimmed)) {
    throw new TypeError('evaluate() cannot serialize native or bound functions')
  }
  if (/^(?:async\s+)?function(?:\s|\*|\()/.test(trimmed)) return trimmed
  if (trimmed.startsWith('(') || /^async\s*\(/.test(trimmed)) return trimmed
  if (/^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(trimmed)) return trimmed
  const asyncMethod = /^async\s+([A-Za-z_$][\w$]*\s*\()/.exec(trimmed)
  if (asyncMethod) return `async function ${trimmed.slice(trimmed.indexOf(asyncMethod[1]))}`
  if (/^[A-Za-z_$][\w$]*\s*\(/.test(trimmed)) return `function ${trimmed}`
  return trimmed
}

export function serializeEvaluateExpression(
  expression: PageEvaluateExpression,
  args?: unknown[],
): string {
  if (typeof expression === 'string') return expression
  if (typeof expression === 'function') {
    const fnSource = normalizeFunctionSource(expression.toString())
    const serializedArgs = (args ?? []).map((arg, index) => {
      if (arg === undefined) return 'undefined'
      let json: string | undefined
      try {
        json = JSON.stringify(arg)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new TypeError(`evaluate() argument at index ${index} is not JSON-serializable: ${msg}`)
      }
      if (json === undefined) {
        throw new TypeError(`evaluate() argument at index ${index} is not JSON-serializable`)
      }
      return json
    })
    return `(${fnSource})(${serializedArgs.join(', ')})`
  }
  throw new TypeError('evaluate() requires a JavaScript expression string or function')
}

export async function evaluateInPage<T = unknown>(
  session: TabCDPSession,
  expression: PageEvaluateExpression,
  options: PageEvaluateOptions = {},
): Promise<T> {
  const serialized = serializeEvaluateExpression(expression, options.args)
  let sessionId: string | undefined
  let contextId: number | undefined
  if (options.frame) {
    const frameCtx = await session.resolveFrame(options.frame)
    if (!frameCtx) throw new Error(`Frame not found: ${options.frame}`)
    sessionId = frameCtx.sessionId
    contextId = frameCtx.contextId
  }
  const evalParams: Record<string, unknown> = {
    expression: serialized,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  }
  if (contextId !== undefined) evalParams.contextId = contextId

  const res = await session.send<{
    result?: { value?: T; description?: string; type?: string }
    exceptionDetails?: { text?: string; exception?: { description?: string } }
  }>('Runtime.evaluate', evalParams, { sessionId })
  if (res.exceptionDetails) {
    const msg = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Evaluation error'
    throw new Error(msg)
  }
  return res.result?.value as T
}

interface ScrollContainerMetrics {
  x: number
  y: number
  visibleSpan: number
  scrollX: number
  scrollY: number
  maxScrollX: number
  maxScrollY: number
  container: string
}

const PROBE_TARGET_SCROLL_FN = `function(horizontal) {
  const doc = this.ownerDocument || document;
  const win = doc.defaultView || window;
  const vw = win.innerWidth || doc.documentElement.clientWidth || 1280;
  const vh = win.innerHeight || doc.documentElement.clientHeight || 720;
  let cur = this;
  while (cur && cur !== doc.body && cur !== doc.documentElement) {
    const maxY = Math.max(0, (cur.scrollHeight || 0) - (cur.clientHeight || 0));
    const maxX = Math.max(0, (cur.scrollWidth || 0) - (cur.clientWidth || 0));
    if (maxY > 1 || maxX > 1) {
      const st = win.getComputedStyle(cur);
      const canY = maxY > 1 && /(auto|scroll|overlay)/.test(st.overflowY);
      const canX = maxX > 1 && /(auto|scroll|overlay)/.test(st.overflowX);
      if ((horizontal && canX) || (!horizontal && canY) || (!horizontal && !canY && canX) || (horizontal && !canX && canY)) {
        const r = cur.getBoundingClientRect();
        const visLeft = Math.max(0, r.left);
        const visTop = Math.max(0, r.top);
        const visW = Math.max(0, Math.min(r.right, vw) - visLeft);
        const visH = Math.max(0, Math.min(r.bottom, vh) - visTop);
        const id = cur.id ? '#' + cur.id : '';
        return {
          x: Math.round(visW > 0 ? visLeft + visW / 2 : r.left + r.width / 2),
          y: Math.round(visH > 0 ? visTop + visH / 2 : r.top + r.height / 2),
          visibleSpan: horizontal ? Math.min(visW, cur.clientWidth) : Math.min(visH, cur.clientHeight),
          scrollX: Math.round(cur.scrollLeft),
          scrollY: Math.round(cur.scrollTop),
          maxScrollX: Math.round(maxX),
          maxScrollY: Math.round(maxY),
          container: (cur.tagName || 'div').toLowerCase() + id,
        };
      }
    }
    cur = cur.parentElement;
  }
  const docEl = doc.scrollingElement || doc.documentElement;
  const docMaxY = Math.max(0, (docEl?.scrollHeight || 0) - vh);
  const docMaxX = Math.max(0, (docEl?.scrollWidth || 0) - vw);
  return {
    x: Math.round(vw / 2),
    y: Math.round(vh / 2),
    visibleSpan: horizontal ? vw : vh,
    scrollX: Math.round(win.scrollX || docEl?.scrollLeft || 0),
    scrollY: Math.round(win.scrollY || docEl?.scrollTop || 0),
    maxScrollX: Math.round(docMaxX),
    maxScrollY: Math.round(docMaxY),
    container: 'window',
  };
}`

const FALLBACK_SCROLL_TARGET_FN = `async function(horizontal, dx, dy) {
  const doc = this.ownerDocument || document;
  const win = doc.defaultView || window;
  let cur = this;
  let scroller = null;
  while (cur && cur !== doc.body && cur !== doc.documentElement) {
    const maxY = Math.max(0, (cur.scrollHeight || 0) - (cur.clientHeight || 0));
    const maxX = Math.max(0, (cur.scrollWidth || 0) - (cur.clientWidth || 0));
    if (maxY > 1 || maxX > 1) {
      const st = win.getComputedStyle(cur);
      const canY = maxY > 1 && /(auto|scroll|overlay)/.test(st.overflowY);
      const canX = maxX > 1 && /(auto|scroll|overlay)/.test(st.overflowX);
      if ((horizontal && canX) || (!horizontal && canY) || (!horizontal && !canY && canX) || (horizontal && !canX && canY)) {
        scroller = cur;
        break;
      }
    }
    cur = cur.parentElement;
  }
  if (scroller) {
    scroller.scrollBy({ left: dx, top: dy, behavior: 'instant' });
  } else {
    win.scrollBy({ left: dx, top: dy, behavior: 'instant' });
  }
  await new Promise((r) => win.requestAnimationFrame(() => win.requestAnimationFrame(r)));
  return true;
}`

export async function probeAndScrollPage(
  deps: {
    session: TabCDPSession
    evaluate: <T = unknown>(expression: string) => Promise<T>
    resolveElement: (target: string) => Promise<ResolvedElement>
    wheel: (deltaX: number, deltaY: number, pos?: { x: number; y: number }) => Promise<void>
  },
  options: {
    target?: string
    deltaX?: number
    deltaY?: number
    direction?: 'up' | 'down' | 'left' | 'right'
    amount?: number
    settleMs?: number
    fitToViewport?: boolean
  },
): Promise<ScrollResult> {
  const amount = options.amount ?? 500
  let dx = options.deltaX ?? 0
  let dy = options.deltaY ?? 0
  if (options.direction === 'down') dy = amount
  else if (options.direction === 'up') dy = -amount
  else if (options.direction === 'right') dx = amount
  else if (options.direction === 'left') dx = -amount
  const isHorizontal = (options.direction === 'left' || options.direction === 'right') || (dx !== 0 && dy === 0)
  const settleMs = options.settleMs ?? 80

  deps.session.showActivity('scroll', {
    direction: options.direction ?? (isHorizontal ? (dx >= 0 ? 'right' : 'left') : (dy >= 0 ? 'down' : 'up')),
  })

  const probeMainScrollContainer = async (): Promise<ScrollContainerMetrics> => {
    return await deps.evaluate<ScrollContainerMetrics>(`(() => {
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 720;
      const docEl = document.scrollingElement || document.documentElement;
      const docMaxY = Math.max(0, (docEl?.scrollHeight || 0) - vh);
      const docMaxX = Math.max(0, (docEl?.scrollWidth || 0) - vw);
      const horiz = ${JSON.stringify(isHorizontal)};
      if ((!horiz && docMaxY > 24) || (horiz && docMaxX > 24)) {
        return {
          x: Math.round(vw / 2),
          y: Math.round(vh / 2),
          visibleSpan: horiz ? vw : vh,
          scrollX: Math.round(window.scrollX || docEl.scrollLeft || 0),
          scrollY: Math.round(window.scrollY || docEl.scrollTop || 0),
          maxScrollX: Math.round(docMaxX),
          maxScrollY: Math.round(docMaxY),
          container: 'window',
        };
      }
      let best = null;
      let bestArea = 0;
      const candidates = document.querySelectorAll('main, [role="main"], section, article, aside, nav, ul, ol, table, [role="grid"], [role="listbox"], div');
      for (const el of candidates) {
        // Cheap geometry pre-check skips >98% of non-scrollable nodes before getComputedStyle
        const maxY = el.scrollHeight - el.clientHeight;
        const maxX = el.scrollWidth - el.clientWidth;
        if ((!horiz && maxY <= 24) || (horiz && maxX <= 24)) continue;
        const st = getComputedStyle(el);
        const ov = horiz ? st.overflowX : st.overflowY;
        if (!/(auto|scroll|overlay)/.test(ov)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 120 || r.height < 120) continue;
        const visW = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
        const visH = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
        const area = visW * visH;
        if (area > bestArea) {
          bestArea = area;
          const id = el.id ? '#' + el.id : '';
          best = {
            x: Math.round(Math.max(r.left, 0) + visW / 2),
            y: Math.round(Math.max(r.top, 0) + visH / 2),
            visibleSpan: horiz ? Math.min(visW, el.clientWidth) : Math.min(visH, el.clientHeight),
            scrollX: Math.round(el.scrollLeft),
            scrollY: Math.round(el.scrollTop),
            maxScrollX: Math.round(Math.max(0, maxX)),
            maxScrollY: Math.round(Math.max(0, maxY)),
            container: el.tagName.toLowerCase() + id,
          };
        }
      }
      return best || {
        x: Math.round(vw / 2),
        y: Math.round(vh / 2),
        visibleSpan: horiz ? vw : vh,
        scrollX: Math.round(window.scrollX || 0),
        scrollY: Math.round(window.scrollY || 0),
        maxScrollX: Math.round(docMaxX),
        maxScrollY: Math.round(docMaxY),
        container: 'window',
      };
    })()`)
  }

  const probeTargetScrollContainer = async (el: ResolvedElement): Promise<ScrollContainerMetrics | null> => {
    const res = await deps.session
      .send<{ result?: { value?: ScrollContainerMetrics } }>(
        'Runtime.callFunctionOn',
        {
          objectId: el.objectId,
          arguments: [{ value: isHorizontal }],
          returnByValue: true,
          functionDeclaration: PROBE_TARGET_SCROLL_FN,
        },
        { sessionId: el.sessionId },
      )
      .catch(() => null)
    return res?.result?.value ?? null
  }

  const canScrollFurther = (m: ScrollContainerMetrics): boolean =>
    (dy > 0 && m.scrollY < m.maxScrollY - 1) ||
    (dy < 0 && m.scrollY > 1) ||
    (dx > 0 && m.scrollX < m.maxScrollX - 1) ||
    (dx < 0 && m.scrollX > 1)

  const hasMoved = (a: ScrollContainerMetrics, b: ScrollContainerMetrics): boolean =>
    a.scrollY !== b.scrollY || a.scrollX !== b.scrollX

  // Consecutive searches need overlapping viewports. A full-size wheel tick can
  // pass an entire set of virtual rows before any of them have been mounted.
  const fitSearchStep = ({ visibleSpan }: ScrollContainerMetrics) => {
    if (!options.fitToViewport || !(visibleSpan > 0)) return
    const step = Math.max(1, Math.floor(visibleSpan * 0.85))
    dx = Math.sign(dx) * Math.min(Math.abs(dx), step)
    dy = Math.sign(dy) * Math.min(Math.abs(dy), step)
  }

  let before: ScrollContainerMetrics
  let after: ScrollContainerMetrics
  if (options.target) {
    const el = await deps.resolveElement(options.target)
    try {
      before = (await probeTargetScrollContainer(el)) ?? (await probeMainScrollContainer())
      fitSearchStep(before)
      if (dx !== 0 || dy !== 0) {
        await deps.wheel(dx, dy, { x: before.x || el.center.x, y: before.y || el.center.y })
        if (settleMs > 0) await sleep(settleMs)
      }
      after = (await probeTargetScrollContainer(el)) ?? (await probeMainScrollContainer())
      if ((dx !== 0 || dy !== 0) && !hasMoved(before, after) && canScrollFurther(before)) {
        for (let retry = 0; retry < 2 && !hasMoved(before, after); retry++) {
          await sleep(70)
          after = (await probeTargetScrollContainer(el)) ?? (await probeMainScrollContainer())
        }
        if (!hasMoved(before, after)) {
          await deps.session
            .send(
              'Runtime.callFunctionOn',
              {
                objectId: el.objectId,
                arguments: [{ value: isHorizontal }, { value: dx }, { value: dy }],
                awaitPromise: true,
                returnByValue: true,
                functionDeclaration: FALLBACK_SCROLL_TARGET_FN,
              },
              { sessionId: el.sessionId },
            )
            .catch(() => null)
          after = (await probeTargetScrollContainer(el)) ?? (await probeMainScrollContainer())
        }
      }
    } finally {
      releaseResolvedElement(deps.session, el)
    }
  } else {
    before = await probeMainScrollContainer()
    fitSearchStep(before)
    await deps.wheel(dx, dy, { x: before.x, y: before.y })
    if (settleMs > 0) await sleep(settleMs)
    after = await probeMainScrollContainer()
    if ((dx !== 0 || dy !== 0) && !hasMoved(before, after) && canScrollFurther(before)) {
      for (let retry = 0; retry < 2 && !hasMoved(before, after); retry++) {
        await sleep(70)
        after = await probeMainScrollContainer()
      }
      if (!hasMoved(before, after)) {
        await deps
          .evaluate(
            `(async () => {
              const containerName = ${JSON.stringify(before.container)};
              if (containerName === 'window') {
                window.scrollBy({ left: ${dx}, top: ${dy}, behavior: 'instant' });
              } else {
                const el = document.elementFromPoint(${before.x}, ${before.y});
                let cur = el;
                while (cur && cur !== document.body && cur !== document.documentElement) {
                  if (cur.scrollHeight > cur.clientHeight + 1 || cur.scrollWidth > cur.clientWidth + 1) {
                    const st = getComputedStyle(cur);
                    if (/(auto|scroll|overlay)/.test(st.overflowY) || /(auto|scroll|overlay)/.test(st.overflowX)) {
                      cur.scrollBy({ left: ${dx}, top: ${dy}, behavior: 'instant' });
                      break;
                    }
                  }
                  cur = cur.parentElement;
                }
              }
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
              return true;
            })()`,
          )
          .catch(() => false)
        after = await probeMainScrollContainer()
      }
    }
  }

  const percentY = after.maxScrollY > 0 ? Math.min(100, Math.round((after.scrollY / after.maxScrollY) * 100)) : 100
  const atTop = isHorizontal ? after.scrollX <= 1 : after.scrollY <= 1
  const atBottom = isHorizontal
    ? after.maxScrollX <= 1 || after.scrollX >= after.maxScrollX - 2
    : after.maxScrollY <= 1 || after.scrollY >= after.maxScrollY - 2
  return {
    scrolled: after.scrollY !== before.scrollY || after.scrollX !== before.scrollX,
    scrollX: after.scrollX,
    scrollY: after.scrollY,
    maxScrollY: after.maxScrollY,
    percentY,
    atTop,
    atBottom,
    container: after.container,
  }
}

// Scroll events are delivered in a rendering step. Start the host-side settle
// delay after the target document has had a chance to run its scroll handlers.
// A background tab may suspend animation frames entirely.
export const WAIT_FOR_SCROLL_PAINT = `function() {
  const doc = this.ownerDocument;
  const win = doc?.defaultView;
  if (!this.isConnected || doc?.hidden || !win?.requestAnimationFrame) return;
  return new Promise(resolve => {
    let frame;
    const finish = () => {
      win.clearTimeout(timer);
      win.cancelAnimationFrame(frame);
      resolve();
    };
    const timer = win.setTimeout(finish, 180);
    frame = win.requestAnimationFrame(() => { frame = win.requestAnimationFrame(finish); });
  });
}`

export async function scrollPageUntilTarget(
  deps: {
    revealTarget: (target: string, settleMs: number) => Promise<boolean>
    scroll: (opts: {
      target?: string
      direction?: 'up' | 'down' | 'left' | 'right'
      amount?: number
      settleMs?: number
      fitToViewport?: boolean
    }) => Promise<ScrollResult>
  },
  target: string,
  options: ScrollUntilOptions = {},
): Promise<ScrollUntilResult> {
  const direction = options.direction ?? 'down'
  const amount = options.amount ?? 550
  const maxScrolls = Math.max(1, Math.min(100, Math.trunc(options.maxScrolls ?? 20)))
  const delayMs = Math.max(20, options.delayMs ?? 110)

  if (await deps.revealTarget(target, delayMs)) {
    return { found: true, attempts: 0 }
  }

  let lastScroll: ScrollResult | undefined
  let stoppedBy: ScrollUntilResult['stoppedBy'] = 'limit'
  let stalledCount = 0
  for (let i = 1; i <= maxScrolls; i++) {
    // Let scroll() own the single post-wheel settle wait so `after` reads the committed scroll position
    // and lazy-load listeners fire before we probe for the target — zero double-sleeping.
    lastScroll = await deps.scroll({
      target: options.container,
      direction,
      amount,
      settleMs: delayMs,
      fitToViewport: options.amount === undefined,
    })

    if (await deps.revealTarget(target, delayMs)) {
      return { found: true, attempts: i, lastScroll }
    }

    const atEdge = direction === 'down' || direction === 'right' ? lastScroll.atBottom : lastScroll.atTop
    stoppedBy = atEdge ? 'edge' : !lastScroll.scrolled ? 'stalled' : 'limit'
    if (stoppedBy !== 'limit') {
      stalledCount++
      // Allow one extra settle scroll for infinite-scroll / virtualized feeds fetching the next page
      if (stalledCount >= 2) {
        return { found: false, attempts: i, lastScroll, stoppedBy }
      }
      await sleep(Math.max(delayMs, 220))
      if (await deps.revealTarget(target, delayMs)) {
        return { found: true, attempts: i, lastScroll }
      }
    } else {
      stalledCount = 0
    }
  }
  return { found: false, attempts: maxScrolls, lastScroll, stoppedBy }
}

export async function grantBrowserPermissions(
  session: TabCDPSession,
  evaluate: <T = unknown>(expression: string) => Promise<T>,
  permissions: string[],
  origin?: string,
): Promise<void> {
  const targetOrigin = origin ?? (await evaluate<string>('location.origin').catch(() => ''))
  const map: Record<string, string> = {
    'clipboard-read': 'clipboardReadWrite',
    'clipboard-write': 'clipboardSanitizedWrite',
    camera: 'videoCapture',
    microphone: 'audioCapture',
  }
  const normalized = permissions.map((p) => map[p] ?? p)
  const params: Record<string, unknown> = { permissions: normalized }
  if (targetOrigin && targetOrigin !== 'null') params.origin = targetOrigin
  if (session.transport.sendBrowser) {
    await session.transport.sendBrowser('Browser.grantPermissions', params)
  } else {
    await session.send('Browser.grantPermissions', params)
  }
}

export async function resetBrowserPermissions(session: TabCDPSession): Promise<void> {
  if (session.transport.sendBrowser) {
    await session.transport.sendBrowser('Browser.resetPermissions', {})
  } else {
    await session.send('Browser.resetPermissions', {})
  }
}

export async function readPageClipboard(
  session: TabCDPSession,
  evaluate: <T = unknown>(expression: string) => Promise<T>,
): Promise<{ text: string; html?: string }> {
  await grantBrowserPermissions(session, evaluate, ['clipboardReadWrite']).catch(() => {})
  return await evaluate<{ text: string; html?: string }>(`(async () => {
    if (navigator.clipboard && typeof navigator.clipboard.read === 'function') {
      try {
        const items = await navigator.clipboard.read();
        let text = '';
        let html;
        for (const item of items) {
          if (item.types.includes('text/plain')) text = await (await item.getType('text/plain')).text();
          if (item.types.includes('text/html')) html = await (await item.getType('text/html')).text();
        }
        if (text || html) return html ? { text, html } : { text };
      } catch {}
    }
    if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
      return { text: await navigator.clipboard.readText() };
    }
    throw new Error('Clipboard API unavailable on this origin (requires HTTPS or localhost)');
  })()`)
}

export async function writePageClipboard(
  session: TabCDPSession,
  evaluate: <T = unknown>(expression: string) => Promise<T>,
  text: string,
  html?: string,
): Promise<void> {
  await grantBrowserPermissions(session, evaluate, ['clipboardReadWrite', 'clipboardSanitizedWrite']).catch(() => {})
  await evaluate(`(async () => {
    const plain = ${JSON.stringify(text)};
    const rich = ${html !== undefined ? JSON.stringify(html) : 'null'};
    if (rich && navigator.clipboard && typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard.write === 'function') {
      try {
        const item = new ClipboardItem({
          'text/plain': new Blob([plain], { type: 'text/plain' }),
          'text/html': new Blob([rich], { type: 'text/html' }),
        });
        await navigator.clipboard.write([item]);
        return true;
      } catch {}
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(plain);
        return true;
      } catch {}
    }
    const ta = document.createElement('textarea');
    ta.value = plain;
    ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    return true;
  })()`)
}

export class PageInitScriptRegistry {
  private readonly session: TabCDPSession
  private readonly evaluate: <T = unknown>(expression: string) => Promise<T>
  private entries: InitScriptEntry[] = []

  constructor(session: TabCDPSession, evaluate: <T = unknown>(expression: string) => Promise<T>) {
    this.session = session
    this.evaluate = evaluate
  }

  async add(script: string, options: { runNow?: boolean } = {}): Promise<InitScriptEntry> {
    await this.session.ensureBaseDomains()
    const res = await this.session.send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', {
      source: script,
    })
    const entry: InitScriptEntry = {
      id: res.identifier,
      preview: script.replace(/\s+/g, ' ').trim().slice(0, 100),
      createdAt: Date.now(),
    }
    this.entries.push(entry)
    if (options.runNow) await this.evaluate(script).catch(() => {})
    return entry
  }

  async remove(id: string): Promise<boolean> {
    await this.session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: id })
    const before = this.entries.length
    this.entries = this.entries.filter((s) => s.id !== id)
    return this.entries.length < before
  }

  list(): InitScriptEntry[] {
    return [...this.entries]
  }
}

export async function setPageViewport(
  session: TabCDPSession,
  width: number,
  height: number,
  deviceScaleFactor = 1,
  mobile = false,
): Promise<void> {
  await session.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor,
    mobile,
  })
}

export async function emulatePageEnvironment(session: TabCDPSession, options: EmulateOptions): Promise<void> {
  if (options.width && options.height) {
    await setPageViewport(session, options.width, options.height, options.deviceScaleFactor ?? 1, options.mobile ?? false)
  }
  if (options.userAgent) {
    await session.send('Emulation.setUserAgentOverride', { userAgent: options.userAgent })
  }
  if (options.colorScheme) {
    await session.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: options.colorScheme }],
    })
  }
  if (options.cpuThrottlingRate !== undefined) {
    await session.send('Emulation.setCPUThrottlingRate', { rate: options.cpuThrottlingRate })
  }
  if (options.networkPreset) {
    await session.enableDomain('Network')
    const presets: Record<string, { offline: boolean; latency: number; downloadThroughput: number; uploadThroughput: number }> = {
      online: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
      offline: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
      'slow-3g': { offline: false, latency: 2000, downloadThroughput: 50_000, uploadThroughput: 50_000 },
      'fast-3g': { offline: false, latency: 562, downloadThroughput: 180_000, uploadThroughput: 84_000 },
      '4g': { offline: false, latency: 170, downloadThroughput: 1_500_000, uploadThroughput: 750_000 },
    }
    const cfg = presets[options.networkPreset]
    if (cfg) await session.send('Network.emulateNetworkConditions', cfg)
  }
  if (options.timezone) {
    await session.send('Emulation.setTimezoneOverride', { timezoneId: options.timezone })
  }
  if (options.locale) {
    await session.send('Emulation.setLocaleOverride', { locale: options.locale })
  }
  if (options.geolocation) {
    await session.send('Emulation.setGeolocationOverride', {
      latitude: options.geolocation.latitude,
      longitude: options.geolocation.longitude,
      accuracy: options.geolocation.accuracy ?? 50,
    })
  }
}

export async function getPageCookies(
  session: TabCDPSession,
  getUrlAndTitle: () => Promise<{ url: string; title: string }>,
  urls?: string[],
): Promise<Array<Record<string, unknown>>> {
  const targetUrls = urls ?? [(await getUrlAndTitle()).url].filter((u) => u.startsWith('http'))
  const res = await session.send<{ cookies: Array<Record<string, unknown>> }>('Network.getCookies', {
    urls: targetUrls,
  })
  return res.cookies ?? []
}

export async function setPageCookie(
  session: TabCDPSession,
  getUrlAndTitle: () => Promise<{ url: string; title: string }>,
  cookie: {
    name: string
    value: string
    url?: string
    domain?: string
    path?: string
    secure?: boolean
    httpOnly?: boolean
    sameSite?: 'Strict' | 'Lax' | 'None'
    expires?: number
  },
): Promise<boolean> {
  const params: Record<string, unknown> = { ...cookie }
  if (!params.url && !params.domain) params.url = (await getUrlAndTitle()).url
  const res = await session.send<{ success?: boolean }>('Network.setCookie', params)
  return res.success !== false
}

export async function deletePageCookies(
  session: TabCDPSession,
  getUrlAndTitle: () => Promise<{ url: string; title: string }>,
  name: string,
  options: { url?: string; domain?: string; path?: string } = {},
): Promise<void> {
  const params: Record<string, unknown> = { name, ...options }
  if (!params.url && !params.domain) params.url = (await getUrlAndTitle()).url
  await session.send('Network.deleteCookies', params)
}

export async function getWebStorage(
  evaluate: <T = unknown>(expression: string) => Promise<T>,
  kind: 'local' | 'session',
): Promise<Record<string, string>> {
  const api = kind === 'local' ? 'localStorage' : 'sessionStorage'
  return await evaluate<Record<string, string>>(`(() => {
    const out = {};
    for (let i = 0; i < ${api}.length; i++) {
      const k = ${api}.key(i);
      if (k !== null) out[k] = ${api}.getItem(k) ?? '';
    }
    return out;
  })()`)
}

export async function setWebStorage(
  evaluate: <T = unknown>(expression: string) => Promise<T>,
  kind: 'local' | 'session',
  key: string,
  value: string,
): Promise<void> {
  const api = kind === 'local' ? 'localStorage' : 'sessionStorage'
  await evaluate(`${api}.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)})`)
}

export async function clearWebStorage(
  evaluate: <T = unknown>(expression: string) => Promise<T>,
  kind: 'local' | 'session',
): Promise<void> {
  const api = kind === 'local' ? 'localStorage' : 'sessionStorage'
  await evaluate(`${api}.clear()`)
}
