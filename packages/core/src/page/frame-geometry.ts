import type { BoundingBox } from '@browserpilot/protocol'
import type { TabCDPSession } from '../cdp-client.js'
import type { SnapshotEngine } from '../snapshot.js'
import { measureFrameBox } from './frame-viewport.js'
import type { ResolvedElement } from './types.js'

export interface ActionabilityDeps {
  session: TabCDPSession
  snapshotEngine: SnapshotEngine
  evaluate: <T = unknown>(expression: string) => Promise<T>
}

export interface RawViewportRectResult {
  x: number
  y: number
  width: number
  height: number
  offsetX: number
  offsetY: number
  connected: boolean
  needsScroll?: boolean
  inFrame?: boolean
  localOwner?: boolean
}

export const READ_ELEMENT_VIEWPORT_RECT_FN = `function() {
  if (!this.isConnected) return { x: 0, y: 0, width: 0, height: 0, offsetX: 0, offsetY: 0, connected: false };
  const doc = this.ownerDocument || document;
  let r = this.getBoundingClientRect();
  const tag = (this.tagName || '').toLowerCase();
  const inputType = (this.type || '').toLowerCase();
  if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio') && (!r || r.width <= 2 || r.height <= 2)) {
    const lbl = this.closest?.('label') || (this.id ? doc.querySelector('label[for="' + CSS.escape(this.id) + '"]') : null);
    if (lbl) {
      const lr = lbl.getBoundingClientRect();
      if (lr && lr.width > 2 && lr.height > 2) r = lr;
    }
  }
  if (!r || (r.width === 0 && r.height === 0)) return { x: 0, y: 0, width: 0, height: 0, offsetX: 0, offsetY: 0, connected: true };
  let ox = 0, oy = 0;
  let win = doc.defaultView;
  while (win && win !== win.parent) {
    try {
      const fe = win.frameElement;
      if (!fe) break;
      const fr = fe.getBoundingClientRect();
      const fst = win.parent.getComputedStyle(fe);
      ox += fr.left + (parseFloat(fst.borderLeftWidth) || 0) + (parseFloat(fst.paddingLeft) || 0);
      oy += fr.top + (parseFloat(fst.borderTopWidth) || 0) + (parseFloat(fst.paddingTop) || 0);
      win = win.parent;
    } catch { break; }
  }
  return { x: r.left, y: r.top, width: r.width, height: r.height, offsetX: ox, offsetY: oy, inFrame: doc.defaultView !== doc.defaultView.top, localOwner: !!doc.defaultView.frameElement, connected: true };
}`

export const CHECK_SCROLL_AND_READ_RECT_FN = `function() {
  if (!this.isConnected) return { x: 0, y: 0, width: 0, height: 0, offsetX: 0, offsetY: 0, connected: false, needsScroll: false };
  const doc = this.ownerDocument || document;
  const win = doc.defaultView || window;
  let r = this.getBoundingClientRect();
  const tag = (this.tagName || '').toLowerCase();
  const inputType = (this.type || '').toLowerCase();
  if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio') && (!r || r.width <= 2 || r.height <= 2)) {
    const lbl = this.closest?.('label') || (this.id ? doc.querySelector('label[for="' + CSS.escape(this.id) + '"]') : null);
    if (lbl) {
      const lr = lbl.getBoundingClientRect();
      if (lr && lr.width > 2 && lr.height > 2) r = lr;
    }
  }
  let needsScroll = false;
  if (!r || (r.width === 0 && r.height === 0)) {
    needsScroll = true;
  } else {
    const vw = win.innerWidth || doc.documentElement.clientWidth || 1280;
    const vh = win.innerHeight || doc.documentElement.clientHeight || 720;
    if (r.top < 0 || r.left < 0 || r.bottom > vh || r.right > vw) {
      needsScroll = true;
    } else {
      let cur = this.parentElement;
      while (cur && cur !== doc.body && cur !== doc.documentElement) {
        const st = win.getComputedStyle(cur);
        const clipY = /(auto|scroll|hidden|clip)/.test(st.overflowY) && cur.scrollHeight > cur.clientHeight + 2;
        const clipX = /(auto|scroll|hidden|clip)/.test(st.overflowX) && cur.scrollWidth > cur.clientWidth + 2;
        if (clipY || clipX) {
          const ar = cur.getBoundingClientRect();
          if (clipY && (r.top < ar.top - 1 || r.bottom > ar.bottom + 1)) { needsScroll = true; break; }
          if (clipX && (r.left < ar.left - 1 || r.right > ar.right + 1)) { needsScroll = true; break; }
        }
        cur = cur.parentElement;
      }
    }
  }
  if (!r || (r.width === 0 && r.height === 0)) {
    return { x: 0, y: 0, width: 0, height: 0, offsetX: 0, offsetY: 0, connected: true, needsScroll };
  }
  let ox = 0, oy = 0;
  let w = doc.defaultView;
  while (w && w !== w.parent) {
    try {
      const fe = w.frameElement;
      if (!fe) break;
      const fr = fe.getBoundingClientRect();
      const fst = w.parent.getComputedStyle(fe);
      ox += fr.left + (parseFloat(fst.borderLeftWidth) || 0) + (parseFloat(fst.paddingLeft) || 0);
      oy += fr.top + (parseFloat(fst.borderTopWidth) || 0) + (parseFloat(fst.paddingTop) || 0);
      const parentWin = w.parent;
      const parentDoc = fe.ownerDocument;
      const left = r.left + ox, top = r.top + oy;
      const right = left + r.width, bottom = top + r.height;
      const parentWidth = parentWin.innerWidth || parentDoc.documentElement.clientWidth;
      const parentHeight = parentWin.innerHeight || parentDoc.documentElement.clientHeight;
      if (left < 0 || top < 0 || right > parentWidth || bottom > parentHeight) needsScroll = true;
      // An iframe can be inside a clipped/scrolled panel even when its child viewport is visible.
      let ancestor = fe.parentElement;
      while (ancestor && ancestor !== parentDoc.body && ancestor !== parentDoc.documentElement) {
        const style = parentWin.getComputedStyle(ancestor);
        const ar = ancestor.getBoundingClientRect();
        if (/(auto|scroll|hidden|clip)/.test(style.overflowY) && (top < ar.top - 1 || bottom > ar.bottom + 1)) needsScroll = true;
        if (/(auto|scroll|hidden|clip)/.test(style.overflowX) && (left < ar.left - 1 || right > ar.right + 1)) needsScroll = true;
        ancestor = ancestor.parentElement;
      }
      w = parentWin;
    } catch { break; }
  }
  return { x: r.left, y: r.top, width: r.width, height: r.height, offsetX: ox, offsetY: oy, inFrame: doc.defaultView !== doc.defaultView.top, localOwner: !!doc.defaultView.frameElement, connected: true, needsScroll };
}`

async function scrollSingleFrameInParent(
  deps: ActionabilityDeps,
  frameId: string | undefined,
  childUrl: string | undefined,
  parentSessionId: string | undefined,
): Promise<void> {
  if (frameId) {
    try {
      const owner = await deps.session.send<{ backendNodeId?: number }>(
        'DOM.getFrameOwner',
        { frameId },
        { sessionId: parentSessionId },
      )
      if (owner.backendNodeId) {
        await deps.session.send(
          'DOM.scrollIntoViewIfNeeded',
          { backendNodeId: owner.backendNodeId },
          { sessionId: parentSessionId },
        )
        return
      }
    } catch {
      // fall through to URL-based iframe lookup
    }
  }
  if (childUrl) {
    await deps.session
      .send(
        'Runtime.evaluate',
        {
          expression: `(() => {
            const targetUrl = ${JSON.stringify(childUrl)};
            for (const f of document.querySelectorAll('iframe')) {
              const src = f.src || f.getAttribute('src') || '';
              if (src && (src === targetUrl || targetUrl.startsWith(src) || src.startsWith(targetUrl))) {
                const r = f.getBoundingClientRect();
                if (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth) {
                  f.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                }
                return true;
              }
            }
            return false;
          })()`,
          returnByValue: true,
        },
        { sessionId: parentSessionId },
      )
      .catch(() => {})
  }
}

export async function scrollChildIframeIntoView(
  deps: ActionabilityDeps,
  frameId?: string,
  childSessionId?: string,
): Promise<void> {
  const allChildren = deps.session.getChildSessions()
  const child = childSessionId ? allChildren.find((c) => c.sessionId === childSessionId) : undefined
  if (!child) {
    await scrollSingleFrameInParent(deps, frameId, undefined, undefined)
    return
  }
  // Walk from outermost ancestor iframe down to the target iframe so N-level nested OOPIFs scroll cleanly into view
  const chain: Array<{ frameId?: string; url?: string; parentSessionId?: string }> = []
  let cur: typeof child | undefined = child
  const seen = new Set<string>()
  while (cur && !seen.has(cur.sessionId)) {
    seen.add(cur.sessionId)
    chain.push({
      frameId: cur.targetId,
      url: cur.url,
      parentSessionId: cur.parentSessionId,
    })
    cur = cur.parentSessionId ? allChildren.find((c) => c.sessionId === cur!.parentSessionId) : undefined
  }
  chain.reverse()
  for (const link of chain) {
    await scrollSingleFrameInParent(deps, link.frameId, link.url, link.parentSessionId)
  }
}

async function getSingleFrameOffsetInParent(
  deps: ActionabilityDeps,
  frameId: string | undefined,
  childUrl: string | undefined,
  parentSessionId: string | undefined,
): Promise<{ x: number; y: number } | null> {
  if (frameId) {
    try {
      const owner = await deps.session.send<{ backendNodeId?: number }>(
        'DOM.getFrameOwner',
        { frameId },
        { sessionId: parentSessionId },
      )
      if (owner.backendNodeId) {
        // DOM.getContentQuads returns viewport-relative CSS coordinates (matching getBoundingClientRect
        // and Input.dispatchMouseEvent) AND excludes the iframe's border & padding.
        const quads = await deps.session
          .send<{ quads?: number[][] }>(
            'DOM.getContentQuads',
            { backendNodeId: owner.backendNodeId },
            { sessionId: parentSessionId },
          )
          .catch(() => null)
        const q = quads?.quads?.[0]
        if (q && q.length >= 8) {
          return {
            x: Math.min(q[0], q[2], q[4], q[6]),
            y: Math.min(q[1], q[3], q[5], q[7]),
          }
        }
      }
    } catch {
      // fall through to URL-based iframe rect lookup
    }
  }

  if (childUrl) {
    try {
      const evalRes = await deps.session.send<{ result?: { value?: { x: number; y: number } | null } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            const targetUrl = ${JSON.stringify(childUrl)};
            for (const f of document.querySelectorAll('iframe')) {
              const src = f.src || f.getAttribute('src') || '';
              if (src && (src === targetUrl || targetUrl.startsWith(src) || src.startsWith(targetUrl))) {
                const r = f.getBoundingClientRect();
                const st = getComputedStyle(f);
                const bl = parseFloat(st.borderLeftWidth) || 0;
                const pl = parseFloat(st.paddingLeft) || 0;
                const bt = parseFloat(st.borderTopWidth) || 0;
                const pt = parseFloat(st.paddingTop) || 0;
                return { x: r.left + bl + pl, y: r.top + bt + pt };
              }
            }
            return null;
          })()`,
          returnByValue: true,
        },
        { sessionId: parentSessionId },
      )
      if (evalRes.result?.value) return evalRes.result.value
    } catch {
      // ignore
    }
  }
  return null
}

export async function getIframeOffset(
  deps: ActionabilityDeps,
  frameId?: string,
  childSessionId?: string,
): Promise<{ x: number; y: number }> {
  const allChildren = deps.session.getChildSessions()
  const child = childSessionId ? allChildren.find((c) => c.sessionId === childSessionId) : undefined

  // Walk up nested OOPIF parent chain (supports 1-level, 2-level, and N-level cross-origin iframes)
  if (child) {
    let totalX = 0
    let totalY = 0
    let cur: typeof child | undefined = child
    const seen = new Set<string>()
    while (cur && !seen.has(cur.sessionId)) {
      seen.add(cur.sessionId)
      // This offset is for the session root. Local descendant offsets are added from the element rect.
      let off = await getSingleFrameOffsetInParent(deps, cur.targetId, cur.url, cur.parentSessionId)
      if (!off && !cur.parentSessionId) {
        // Fallback: if Chrome attached nested OOPIF directly under tab without parentSessionId, search sibling child sessions
        for (const candidate of allChildren) {
          if (candidate.sessionId === cur.sessionId) continue
          const hit = await getSingleFrameOffsetInParent(deps, cur.targetId, cur.url, candidate.sessionId)
          if (hit) {
            off = hit
            totalX += off.x
            totalY += off.y
            cur = candidate
            off = null
            break
          }
        }
        if (cur !== child && !off) continue
      }
      if (off) {
        totalX += off.x
        totalY += off.y
      }
      cur = cur.parentSessionId ? allChildren.find((c) => c.sessionId === cur!.parentSessionId) : undefined
    }
    return { x: totalX, y: totalY }
  }

  const off = await getSingleFrameOffsetInParent(deps, frameId, undefined, undefined)
  return off ?? { x: 0, y: 0 }
}

/**
 * Releases an ephemeral CDP RemoteObject handle (fire-and-forget) so long-running
 * SPA automation sessions do not retain detached DOM nodes in V8 Inspector.
 */
export function releaseResolvedElement(
  session: TabCDPSession,
  el: { objectId?: string; sessionId?: string } | null | undefined,
): void {
  if (!el?.objectId) return
  void session
    .send('Runtime.releaseObject', { objectId: el.objectId }, { sessionId: el.sessionId })
    .catch(() => {})
}


export async function readElementViewportBox(
  session: TabCDPSession,
  el: ResolvedElement,
): Promise<BoundingBox | null> {
  try {
    const res = await session.send<{
      result?: { value?: RawViewportRectResult }
    }>(
      'Runtime.callFunctionOn',
      {
        objectId: el.objectId,
        functionDeclaration: READ_ELEMENT_VIEWPORT_RECT_FN,
        returnByValue: true,
      },
      { sessionId: el.sessionId },
    )
    const b = res.result?.value
    if (!b || !b.connected || b.width <= 0 || b.height <= 0) return null
    if (b.inFrame) return (await measureFrameBox(session, { ...el, box: b }, b.localOwner)).box
    const ox = el.sessionId ? (el.sessionOffset?.x ?? 0) + b.offsetX : b.offsetX || (el.frameOffset?.x ?? 0)
    const oy = el.sessionId ? (el.sessionOffset?.y ?? 0) + b.offsetY : b.offsetY || (el.frameOffset?.y ?? 0)
    return {
      x: b.x + ox,
      y: b.y + oy,
      width: b.width,
      height: b.height,
    }
  } catch {
    return null
  }
}

