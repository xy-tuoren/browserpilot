import type { BoundingBox } from '@browserpilot/protocol'
import type { TabCDPSession } from '../cdp-client.js'
import { queryLocator } from '../locator.js'
import { projectBox } from './frame-transform.js'
import { elementFrameId, FrameTransformError, measureFrameBox, projectFramePoint } from './frame-viewport.js'
import { isSnapshotRefSyntax, SnapshotRefError } from '../snapshot.js'
import { sleep, waitForCondition, WaitTimeoutError } from '../wait.js'
import {
  CHECK_SCROLL_AND_READ_RECT_FN,
  getIframeOffset,
  READ_ELEMENT_VIEWPORT_RECT_FN,
  releaseResolvedElement,
  scrollChildIframeIntoView,
  type ActionabilityDeps,
  type RawViewportRectResult,
} from './frame-geometry.js'
import type { ResolvedElement } from './types.js'

export {
  getIframeOffset,
  readElementViewportBox,
  releaseResolvedElement,
  scrollChildIframeIntoView,
  type ActionabilityDeps,
} from './frame-geometry.js'

/**
 * Resolves a snapshot ref, CSS selector, chained locator, semantic locator, or cross-iframe locator
 * into a visible, conditionally scrolled-into-view element with top-frame viewport coordinates.
 */
export async function resolveElement(
  deps: ActionabilityDeps,
  target: string,
  timeoutMs: number = 8_000,
  options: { allowHidden?: boolean; strict?: boolean; needBackendNodeId?: boolean; deferFrameProjection?: boolean } = {},
): Promise<ResolvedElement> {
  const tabId = deps.session.tabId
  const trimmedTarget = target.trim()
  const isSnapshotRef = isSnapshotRefSyntax(trimmedTarget)
  if (isSnapshotRef && !deps.snapshotEngine.getRef(tabId, trimmedTarget)) {
    throw new SnapshotRefError(
      `Unknown or expired snapshot ref "${target}". Take a fresh snapshot to get updated refs.`,
    )
  }
  let strictError: Error | null = null
  let staleRefError: Error | null = null
  let staleRefMisses = 0
  const buildStaleRefError = (refInfo: { role?: string; name?: string }) => {
    const label = `${refInfo.role || 'element'}${refInfo.name ? ` "${refInfo.name}"` : ''}`
    const locatorHint = refInfo.role
      ? ` or use locator "role=${refInfo.role}${refInfo.name ? `[name=${JSON.stringify(refInfo.name)}]` : ''}"`
      : ''
    return new SnapshotRefError(
      `Stale snapshot ref "${target}" (${label}) is no longer attached to the DOM. Take a fresh snapshot${locatorHint}.`,
    )
  }
  let frameRect: RawViewportRectResult | undefined
  const resolved = await waitForCondition<ResolvedElement | { __strictAbort: true } | { __staleAbort: true }>(
    async () => {
      strictError = null
      const refTarget = deps.snapshotEngine.getRef(tabId, trimmedTarget)
      if (!refTarget && isSnapshotRef) {
        staleRefError = new SnapshotRefError(
          `Unknown or expired snapshot ref "${target}". Take a fresh snapshot to get updated refs.`,
        )
        return { __staleAbort: true }
      }
      let objectId: string | undefined
      let backendNodeId: number | undefined
      let sessionId: string | undefined
      let frameId = refTarget?.frameId
      let frameOffset: { x: number; y: number } | undefined
      let sessionOffset: { x: number; y: number } | undefined

      const releaseTemp = () => {
        if (objectId) {
          void deps.session.send('Runtime.releaseObject', { objectId }, { sessionId }).catch(() => {})
        }
      }
      const ensureBackendNodeId = async (): Promise<number | undefined> => {
        if (backendNodeId !== undefined) return backendNodeId
        if (!objectId) return undefined
        const desc = await deps.session
          .send<{ node?: { backendNodeId?: number } }>('DOM.describeNode', { objectId }, { sessionId })
          .catch(() => null)
        backendNodeId = desc?.node?.backendNodeId
        return backendNodeId
      }

      if (refTarget) {
        backendNodeId = refTarget.backendDOMNodeId
        sessionId = refTarget.sessionId
        const r = await deps.session
          .send<{ object?: { objectId?: string } }>(
            'DOM.resolveNode',
            { backendNodeId },
            { sessionId },
          )
          .catch(() => null)
        objectId = r?.object?.objectId
        if (!objectId) {
          staleRefMisses++
          if (staleRefMisses >= 2 || timeoutMs === 0) {
            staleRefError = buildStaleRefError(refTarget)
            return { __staleAbort: true }
          }
          return null
        }
      } else {
        const hit = await queryLocator(deps.session, target, {
          visibilityMode: options.allowHidden ? 'any' : 'prefer-visible',
          skipMetaRead: !options.strict,
        })
        if (options.strict && hit.count > 1) {
          if (hit.objectId) {
            void deps.session
              .send('Runtime.releaseObject', { objectId: hit.objectId }, { sessionId: hit.sessionId })
              .catch(() => {})
          }
          strictError = new ActionabilityError('ambiguous',
            `Strict mode violation: "${target}" resolved to ${hit.count} elements. Narrow the locator or add >> first / >> nth=0.`,
          )
          return { __strictAbort: true }
        }
        objectId = hit.objectId
        sessionId = hit.sessionId
        frameId = hit.frameId
        if (hit.frameOffset.x !== 0 || hit.frameOffset.y !== 0) {
          frameOffset = hit.frameOffset
        }
        if (objectId && options.needBackendNodeId) {
          await ensureBackendNodeId()
        }
      }

      if (!objectId) return null

      // Scroll into view ONLY when outside viewport or clipped by a scrollable ancestor.
      // Fast path: combine scroll-check + viewport bounding-box read into a single CDP round-trip.
      let rawRect: RawViewportRectResult | null = null
      if (!options.allowHidden) {
        if (sessionId) {
          await scrollChildIframeIntoView(deps, refTarget?.frameId, sessionId).catch(() => {})
        }
        const combinedRes = await deps.session
          .send<{ result?: { value?: RawViewportRectResult | null } }>(
            'Runtime.callFunctionOn',
            {
              objectId,
              returnByValue: true,
              functionDeclaration: CHECK_SCROLL_AND_READ_RECT_FN,
            },
            { sessionId },
          )
          .catch(() => null)

        rawRect = combinedRes?.result?.value ?? null
        if (rawRect && !rawRect.connected) {
          releaseTemp()
          if (refTarget) {
            staleRefMisses++
            if (staleRefMisses >= 2 || timeoutMs === 0) {
              staleRefError = buildStaleRefError(refTarget)
              return { __staleAbort: true }
            }
          }
          return null
        }

        if (!rawRect || rawRect.needsScroll !== false) {
          const bid = await ensureBackendNodeId()
          if (bid) {
            await deps.session
              .send('DOM.scrollIntoViewIfNeeded', { backendNodeId: bid }, { sessionId })
              .catch(() => {})
          }
          await deps.session
            .send(
              'Runtime.callFunctionOn',
              {
                objectId,
                functionDeclaration: `function() {
                  if (typeof this.scrollIntoView === 'function') {
                    this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                  }
                }`,
              },
              { sessionId },
            )
            .catch(() => {})
          const rectRes = await deps.session
            .send<{ result?: { value?: RawViewportRectResult | null } }>(
              'Runtime.callFunctionOn',
              {
                objectId,
                returnByValue: true,
                functionDeclaration: READ_ELEMENT_VIEWPORT_RECT_FN,
              },
              { sessionId },
            )
            .catch(() => null)
          rawRect = rectRes?.result?.value ?? null
        }
      } else {
        const rectRes = await deps.session
          .send<{ result?: { value?: RawViewportRectResult | null } }>(
            'Runtime.callFunctionOn',
            {
              objectId,
              returnByValue: true,
              functionDeclaration: READ_ELEMENT_VIEWPORT_RECT_FN,
            },
            { sessionId },
          )
          .catch(() => null)
        rawRect = rectRes?.result?.value ?? null
      }

      if (rawRect && !rawRect.connected) {
        releaseTemp()
        return null
      }

      let box: BoundingBox | null =
        rawRect && (rawRect.width > 0 || rawRect.height > 0)
          ? { x: rawRect.x, y: rawRect.y, width: rawRect.width, height: rawRect.height }
          : null

      if (rawRect && (rawRect.offsetX !== 0 || rawRect.offsetY !== 0) && !sessionId) {
        frameOffset = { x: rawRect.offsetX, y: rawRect.offsetY }
      }

      if (!box) {
        const bid = await ensureBackendNodeId()
        if (bid) {
          const quads = await deps.session
            .send<{ quads?: number[][] }>('DOM.getContentQuads', { backendNodeId: bid }, { sessionId })
            .catch(() => null)
          const q = quads?.quads?.[0]
          if (q && q.length >= 8) {
            const xs = [q[0], q[2], q[4], q[6]]
            const ys = [q[1], q[3], q[5], q[7]]
            const minX = Math.min(...xs)
            const minY = Math.min(...ys)
            box = {
              x: minX,
              y: minY,
              width: Math.max(...xs) - minX,
              height: Math.max(...ys) - minY,
            }
          }
        }
      }

      if (!box || (box.width === 0 && box.height === 0)) {
        if (!options.allowHidden) {
          releaseTemp()
          return null
        }
        box = { x: 0, y: 0, width: 0, height: 0 }
      }

      // Click/fill will project a hit-tested point after stability checks. Other
      // interactions use the transformed box immediately after resolution.
      frameRect = rawRect?.inFrame && rawRect.width > 0 && rawRect.height > 0 ? rawRect : undefined
      if (frameRect) {
        frameOffset = undefined
      } else if (sessionId) {
        sessionOffset = await getIframeOffset(deps, refTarget?.frameId, sessionId)
        // The element may live in a same-origin iframe nested inside this OOPIF session.
        frameOffset = {
          x: sessionOffset.x + (rawRect?.offsetX ?? 0),
          y: sessionOffset.y + (rawRect?.offsetY ?? 0),
        }
      }
      if (frameOffset && (frameOffset.x !== 0 || frameOffset.y !== 0)) {
        box = {
          x: box.x + frameOffset.x,
          y: box.y + frameOffset.y,
          width: box.width,
          height: box.height,
        }
      }

      return {
        objectId,
        backendNodeId,
        sessionId,
        frameId,
        frameOffset,
        sessionOffset,
        box,
        center: {
          x: Math.round(box.x + box.width / 2),
          y: Math.round(box.y + box.height / 2),
        },
      }
    },
    { timeoutMs, intervalMs: 80, description: `element "${target}"`, signal: deps.session.takeoverSignal },
  )
  if (strictError) throw strictError
  if (staleRefError) throw staleRefError
  if ('__strictAbort' in resolved) {
    throw new ActionabilityError('ambiguous', `Strict mode violation for "${target}"`)
  }
  if ('__staleAbort' in resolved) {
    throw new SnapshotRefError(`Stale snapshot ref "${target}" is no longer attached to the DOM.`)
  }
  if (frameRect && !options.deferFrameProjection) {
    try {
      return await measureFrameBox(deps.session, resolved, frameRect.localOwner)
    } catch (error) {
      releaseResolvedElement(deps.session, resolved)
      throw error
    }
  }
  return resolved
}


interface FusedActionableCheckResult {
  ok: boolean
  inFrame?: boolean
  localOwner?: boolean
  reason?: string
  occluder?: string
  underOwnPill?: boolean
  isContentEditable?: boolean
  clickX?: number
  clickY?: number
  box?: { x: number; y: number; width: number; height: number; offsetX: number; offsetY: number }
}

const FUSED_CLICK_ACTIONABLE_FN = `async function(_isCrossOrigin, checkReadOnly, skipStabilityWait) {
  const doc = this.ownerDocument || document;
  const win = doc.defaultView || window;
  const readBox = () => {
    if (!this.isConnected) return null;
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
    if (!r || (r.width === 0 && r.height === 0)) return null;
    let ox = 0, oy = 0;
    let w = win;
    while (w && w !== w.parent) {
      try {
        const fe = w.frameElement;
        if (!fe) break;
        const fr = fe.getBoundingClientRect();
        const st = w.parent.getComputedStyle(fe);
        ox += fr.left + (parseFloat(st.borderLeftWidth) || 0) + (parseFloat(st.paddingLeft) || 0);
        oy += fr.top + (parseFloat(st.borderTopWidth) || 0) + (parseFloat(st.paddingTop) || 0);
        w = w.parent;
      } catch { break; }
    }
    return { x: r.left, y: r.top, width: r.width, height: r.height, offsetX: ox, offsetY: oy };
  };
  const nextFrame = () => new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    // Avoid Chromium's 1Hz/suspended rAF throttle on background tabs (previously hit 120ms x 2 = 240ms per click)
    if (doc.visibilityState === 'hidden' || typeof win.requestAnimationFrame !== 'function') {
      setTimeout(finish, 16);
      return;
    }
    win.requestAnimationFrame(finish);
    setTimeout(finish, 50);
  });

  // Playwright-style 2-rAF bounding-box stability wait executed completely in-page (1 CDP RPC instead of 5+)
  let prev = readBox();
  if (!prev) return { ok: false, reason: 'detached' };
  if (!skipStabilityWait) {
    let stableFrames = 0;
    for (let attempt = 0; attempt < 8; attempt++) {
      await nextFrame();
      const next = readBox();
      if (!next) return { ok: false, reason: 'detached' };
      const moved =
        Math.abs(next.x - prev.x) > 1.5 ||
        Math.abs(next.y - prev.y) > 1.5 ||
        Math.abs(next.width - prev.width) > 1.5 ||
        Math.abs(next.height - prev.height) > 1.5;
      prev = next;
      if (!moved) {
        stableFrames++;
        if (stableFrames >= 2) break;
      } else {
        stableFrames = 0;
      }
    }
    if (stableFrames < 2) {
      return { ok: false, reason: 'animating', box: prev };
    }
  }
  if (!this.isConnected) return { ok: false, reason: 'detached' };
  if (this.disabled === true || this.getAttribute?.('aria-disabled') === 'true') {
    return { ok: false, reason: 'disabled', box: prev };
  }
  if (checkReadOnly && (this.readOnly === true || this.getAttribute?.('aria-readonly') === 'true')) {
    return { ok: false, reason: 'readonly', box: prev };
  }
  const isContentEditable = Boolean(this.isContentEditable);
  const style = win.getComputedStyle(this);
  if (style.pointerEvents === 'none') {
    return { ok: false, reason: 'pointer-events-none', box: prev };
  }

  const deepHit = (root, x, y) => {
    let hit = root.elementFromPoint(x, y);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };

  const isSameOrRelated = (target, hit) => {
    if (!hit) return false;
    if (hit === target || target.contains(hit)) return true;
    // Pierce Shadow DOM host & <slot> projections along composed ancestry
    let p = hit;
    for (let d = 0; d < 24 && p; d++) {
      if (p === target) return true;
      p = p.assignedSlot || p.parentNode || p.host || null;
    }
    if (target.id && hit.closest && hit.closest('label[for="' + CSS.escape(target.id) + '"]')) {
      return true;
    }
    const ownLabel = target.closest?.('label');
    if (ownLabel && (hit === ownLabel || ownLabel.contains(hit))) {
      return true;
    }
    if (hit.contains(target) && hit !== doc.body && hit !== doc.documentElement) {
      const hp = win.getComputedStyle(hit).position;
      if (hp !== 'fixed' && hp !== 'sticky') return true;
      const vw = win.innerWidth || doc.documentElement.clientWidth || 1280;
      const vh = win.innerHeight || doc.documentElement.clientHeight || 720;
      const hr = hit.getBoundingClientRect();
      if (hr.width < vw * 0.85 || hr.height < vh * 0.85) return true;
    }
    return false;
  };

  const buildProbePoints = (box) => {
    const vw = win.innerWidth || doc.documentElement.clientWidth || 1280;
    const vh = win.innerHeight || doc.documentElement.clientHeight || 720;
    const pts = [];
    const pushPoint = (x, y) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (pts.some((q) => Math.abs(q.x - x) < 2 && Math.abs(q.y - y) < 2)) return;
      pts.push({ x, y });
    };
    // 1. For multiline inline elements (e.g. wrapped <a> links), prefer visible getClientRects() fragments
    //    so clicks never land on empty whitespace inside the union bounding box.
    try {
      const rects = this.getClientRects ? Array.from(this.getClientRects()) : [];
      if (rects.length > 1) {
        for (const cr of rects) {
          if (cr.width < 2 || cr.height < 2) continue;
          const x1 = Math.max(1, cr.left);
          const y1 = Math.max(1, cr.top);
          const x2 = Math.min(vw - 1, cr.right);
          const y2 = Math.min(vh - 1, cr.bottom);
          if (x2 > x1 && y2 > y1) {
            pushPoint((x1 + x2) / 2, (y1 + y2) / 2);
            if (pts.length >= 3) break;
          }
        }
      }
    } catch {}
    // 2. Viewport-clamped intersection center of the element's bounding box (handles oversized / partially clipped elements)
    const ix1 = Math.max(1, box.x);
    const iy1 = Math.max(1, box.y);
    const ix2 = Math.min(vw - 1, box.x + box.width);
    const iy2 = Math.min(vh - 1, box.y + box.height);
    if (ix2 > ix1 && iy2 > iy1) {
      const iw = ix2 - ix1;
      const ih = iy2 - iy1;
      pushPoint(ix1 + iw / 2, iy1 + ih / 2);
      // 3. Fallback quadrant probes when a corner badge/icon overlaps the exact center
      if (iw >= 14 && ih >= 14) {
        pushPoint(ix1 + iw * 0.25, iy1 + ih * 0.5);
        pushPoint(ix1 + iw * 0.75, iy1 + ih * 0.5);
        pushPoint(ix1 + iw * 0.5, iy1 + ih * 0.25);
        pushPoint(ix1 + iw * 0.5, iy1 + ih * 0.75);
      }
    } else {
      pushPoint(box.x + box.width / 2, box.y + box.height / 2);
    }
    return pts;
  };

  let underOwnPill = false;
  for (let retry = 0; retry < 2; retry++) {
    const probes = buildProbePoints(prev);
    let primaryHit = null;
    for (const pt of probes) {
      let hit = deepHit(doc, pt.x, pt.y);
      if (hit && hit.id === '__browserpilot_ui_host') {
        underOwnPill = true;
        const prevDisplay = hit.style.display;
        hit.style.display = 'none';
        hit = deepHit(doc, pt.x, pt.y);
        const uiHost = doc.getElementById('__browserpilot_ui_host');
        if (uiHost) uiHost.style.display = prevDisplay;
      }
      if (isSameOrRelated(this, hit)) {
        return { ok: true, box: prev, clickX: pt.x, clickY: pt.y, underOwnPill, isContentEditable,
          inFrame: win !== win.top, localOwner: !!win.frameElement };
      }
      if (!primaryHit && hit) primaryHit = hit;
    }

    // All probe points returned null -> element is outside the visible viewport
    if (!primaryHit) {
      if (retry === 0 && typeof this.scrollIntoView === 'function') {
        this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        await nextFrame();
        const refreshed = readBox();
        if (refreshed) {
          prev = refreshed;
          continue;
        }
      }
      return { ok: false, reason: 'offscreen', box: prev, underOwnPill };
    }

    const hit = primaryHit;
    let cur = hit;
    let isFixedOrSticky = false;
    let occluderBottom = 0;
    while (cur && cur !== doc.body && cur !== doc.documentElement) {
      const pos = win.getComputedStyle(cur).position;
      if (pos === 'fixed' || pos === 'sticky') {
        isFixedOrSticky = true;
        occluderBottom = cur.getBoundingClientRect().bottom;
        break;
      }
      cur = cur.parentElement;
    }
    if (isFixedOrSticky && retry === 0) {
      this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = this.getBoundingClientRect();
      if (occluderBottom > 0 && r.top < occluderBottom + 8) {
        win.scrollBy(0, -(occluderBottom - r.top + 24));
      }
      await nextFrame();
      const refreshed = readBox();
      if (refreshed) {
        prev = refreshed;
        continue;
      }
    }
    const tag = hit.tagName?.toLowerCase() || 'element';
    const cls = typeof hit.className === 'string' && hit.className.trim()
      ? '.' + hit.className.trim().split(/\\s+/).slice(0, 2).join('.')
      : '';
    const id = hit.id ? '#' + hit.id : '';
    const txt = (hit.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
    return {
      ok: false,
      reason: 'occluded',
      occluder: '<' + tag + id + cls + '>' + (txt ? ' ("' + txt + '")' : ''),
      box: prev,
      underOwnPill,
    };
  }
  return { ok: false, reason: 'offscreen', box: prev, underOwnPill };
}`

type ActionBlocker = 'frame_transform' | 'not_checkable' | 'not_selectable' | 'not_found' | 'ambiguous' | 'detached' | 'offscreen' | 'animating' | 'disabled' | 'readonly' | 'pointer-events-none' | 'occluded'

export class ActionabilityError extends Error {
  constructor(readonly reason: ActionBlocker, message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

async function checkClickActionableOnce(
  session: TabCDPSession,
  el: ResolvedElement,
  targetLabel: string,
  opts: { checkReadOnly?: boolean; skipStabilityWait?: boolean } = {},
): Promise<
  | { ok: true; el: ResolvedElement; underOwnPill: boolean; isContentEditable: boolean }
  | { ok: false; error: ActionabilityError }
> {
  const res = await session
    .send<{ result?: { value?: FusedActionableCheckResult } }>(
      'Runtime.callFunctionOn',
      {
        objectId: el.objectId,
        arguments: [
          { value: Boolean(el.sessionId) },
          { value: Boolean(opts.checkReadOnly) },
          { value: Boolean(opts.skipStabilityWait) },
        ],
        awaitPromise: true,
        returnByValue: true,
        functionDeclaration: FUSED_CLICK_ACTIONABLE_FN,
      },
      { sessionId: el.sessionId },
    )
    .catch(() => null)

  const val = res?.result?.value
  if (!val) {
    return {
      ok: false,
      error: new ActionabilityError('detached', `Element "${targetLabel}" became stale during actionability check.`),
    }
  }

  let current = el
  if (val.box) {
    const ox = el.sessionId ? (el.sessionOffset?.x ?? 0) + val.box.offsetX : val.box.offsetX || (el.frameOffset?.x ?? 0)
    const oy = el.sessionId ? (el.sessionOffset?.y ?? 0) + val.box.offsetY : val.box.offsetY || (el.frameOffset?.y ?? 0)
    const nextBox: BoundingBox = {
      x: val.box.x + ox,
      y: val.box.y + oy,
      width: val.box.width,
      height: val.box.height,
    }
    current = {
      ...el,
      frameOffset: { x: ox, y: oy },
      box: nextBox,
      center: {
        x: val.clickX !== undefined ? val.clickX + ox : nextBox.x + nextBox.width / 2,
        y: val.clickY !== undefined ? val.clickY + oy : nextBox.y + nextBox.height / 2,
      },
    }
  }

  if (val.ok) {
    if (val.inFrame && val.box && val.clickX !== undefined && val.clickY !== undefined) {
      const localPoint = { x: val.clickX, y: val.clickY }
      try {
        const frameId = await elementFrameId(session, el, val.localOwner)
        const projected = await projectFramePoint(session, frameId, localPoint, true)
        if (projected.blocked) {
          return {
            ok: false,
            error: new ActionabilityError(projected.blocked, projected.blocked === 'offscreen'
              ? 'The target frame is outside its parent viewport.' : 'The target frame is occluded by another element.'),
          }
        }
        const { center, transform } = projected
        current = {
          ...current, center, frameId, localPoint,
          frameOffset: { x: center.x - localPoint.x, y: center.y - localPoint.y },
          box: projectBox(transform, val.box),
        }
        val.underOwnPill ||= projected.underOwnPill
      } catch (error) {
        if (error instanceof FrameTransformError) return { ok: false, error: new ActionabilityError('frame_transform', error.message) }
        return { ok: false, error: new ActionabilityError('detached', 'Could not verify the frame containing the target.') }
      }
    }
    return {
      ok: true,
      el: current,
      underOwnPill: Boolean(val.underOwnPill),
      isContentEditable: Boolean(val.isContentEditable),
    }
  }
  if (val.reason === 'offscreen') {
    return {
      ok: false,
      error: new ActionabilityError('offscreen', `Element "${targetLabel}" is outside the visible viewport and could not be scrolled into view.`),
    }
  }
  if (val.reason === 'animating') {
    return {
      ok: false,
      error: new ActionabilityError('animating', `Element "${targetLabel}" kept moving / animating and did not stabilize.`),
    }
  }
  if (val.reason === 'detached') {
    return {
      ok: false,
      error: new ActionabilityError('detached', `Element "${targetLabel}" detached or hidden during actionability check.`),
    }
  }
  if (val.reason === 'disabled') {
    return {
      ok: false,
      error: new ActionabilityError('disabled',
        opts.checkReadOnly
          ? `Element "${targetLabel}" is disabled and cannot be filled.`
          : `Element "${targetLabel}" is disabled and cannot be clicked.`,
      ),
    }
  }
  if (val.reason === 'readonly') {
    return {
      ok: false,
      error: new ActionabilityError('readonly', `Element "${targetLabel}" is read-only and cannot be filled (pass force: true to override).`),
    }
  }
  if (val.reason === 'pointer-events-none') {
    return {
      ok: false,
      error: new ActionabilityError('pointer-events-none', `Element "${targetLabel}" has pointer-events: none (pass force: true to override).`),
    }
  }
  return {
    ok: false,
    error: new ActionabilityError('occluded',
      `Element "${targetLabel}" is occluded at (${Math.round(current.center.x)}, ${Math.round(current.center.y)}) by ${val.occluder ?? 'another element'}. Dismiss the overlay/banner first or pass force: true.`,
    ),
  }
}

interface ActionOptions {
  timeoutMs?: number
  force?: boolean
  strict?: boolean
}

/** Resolve on every attempt so a re-rendered element can become actionable.
 * After a concrete failure, a slow retry must not erase the last observation. */
async function resolveActionable(deps: ActionabilityDeps, target: string, options: ActionOptions, fill: boolean) {
  const resolveBudget = options.timeoutMs ?? 8_000
  const actionBudget = options.timeoutMs ?? 1_500
  let deadline: number | undefined
  let last: ActionabilityError | undefined
  while (true) {
    const remaining = deadline === undefined ? resolveBudget : deadline - Date.now()
    if (last && remaining <= 0) throw last

    let el: ResolvedElement
    try {
      el = await resolveElement(deps, target, Math.max(0, remaining), {
        strict: options.strict, deferFrameProjection: !options.force,
      })
    } catch (error) {
      if (last && error instanceof WaitTimeoutError && !error.cause) {
        throw new ActionabilityError(last.reason, error.message + '. Previous check: ' + last.message, { cause: error })
      }
      throw error
    }
    if (options.force) return { el, underOwnPill: false, isContentEditable: false }
    deadline ??= Date.now() + actionBudget
    const check = await checkClickActionableOnce(deps.session, el, target, {
      checkReadOnly: fill,
      skipStabilityWait: fill,
    })
    if (check.ok) return { el: check.el, underOwnPill: check.underOwnPill, isContentEditable: check.isContentEditable }
    releaseResolvedElement(deps.session, el)
    last = check.error
    if (last.reason === 'frame_transform') throw last
    const timeLeft = deadline - Date.now()
    if (timeLeft <= 0) throw last
    await sleep(Math.min(timeLeft, last.reason === 'detached' ? 35 : 80))
  }
}

export function resolveActionableForClick(deps: ActionabilityDeps, target: string, options: ActionOptions = {}) {
  return resolveActionable(deps, target, options, false)
}

export function resolveActionableForFill(deps: ActionabilityDeps, target: string, options: ActionOptions = {}) {
  return resolveActionable(deps, target, options, true)
}
