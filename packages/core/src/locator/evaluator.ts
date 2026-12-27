import { computeStableDomSelector } from '@browserpilot/protocol'
import type { ResolvedFrameContext, TabCDPSession } from '../cdp-client.js'
import { isSnapshotRefSyntax, SnapshotRefError, type SnapshotEngine } from '../snapshot.js'
import { splitLocatorChain } from './parser.js'

export type LocatorVisibilityMode = 'prefer-visible' | 'visible-only' | 'any'
type QueryMode = 'first' | 'count' | 'unique-frame'
export const AMBIGUOUS_FRAME = 'Ambiguous frame. Use the frame ID from browser_frames or a unique iframe selector.'

export interface LocatorQueryResult {
  objectId?: string
  sessionId?: string
  frameId?: string
  frameOffset: { x: number; y: number }
  count: number
}

// Use the same visibility predicate for locator queries and existing snapshot nodes.
const IS_VISIBLE = `function isVisible(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = el.tagName?.toLowerCase();
  if (tag === 'option') return true;
  const win = el.ownerDocument?.defaultView || window;
  const st = win.getComputedStyle(el);
  if (!st || st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
  if (parseFloat(st.opacity) === 0 && tag !== 'input') return false;
  const r = el.getBoundingClientRect();
  return (r.width > 0 || r.height > 0) && el.getClientRects().length > 0;
}`

/**
 * Builds the in-browser evaluator expression that resolves a multi-stage locator chain.
 * Supports Shadow DOM piercing, same-origin iframe piercing, visibility filtering,
 * `role=`, `text=`, `label=`, `placeholder=`, `alt=`, `title=`, `testid=`, `xpath=`,
 * `has-text=`, `has=`, `visible=true|false`, `first`, `last`, `nth=N`, `pinned`, and CSS.
 *
 * When a stage hits a cross-origin iframe, returns a descriptor so the caller can
 * continue resolution seamlessly inside the matching OOPIF child CDP session.
 */
function buildInPageChainEvaluator(
  stages: string[],
  visibilityMode: LocatorVisibilityMode,
  mode: QueryMode,
): string {
  return `(() => {
    const STAGES = ${JSON.stringify(stages)};
    const VIS_MODE = ${JSON.stringify(visibilityMode)};
    const RETURN_MODE = ${JSON.stringify(mode)};

    function stripQuotes(s) {
      const t = s.trim();
      if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
        return t.slice(1, -1);
      }
      return t;
    }

    function matchesRegex(re, text) {
      re.lastIndex = 0;
      return re.test(text);
    }

    function parseMatcher(raw) {
      const t = raw.trim();
      const reMatch = t.match(/^\\/(.+)\\/([gimsuy]*)$/);
      if (reMatch) {
        try {
          const re = new RegExp(reMatch[1], reMatch[2]);
          return (text) => matchesRegex(re, text);
        } catch {}
      }
      const needle = stripQuotes(t).toLowerCase();
      return (text) => text.toLowerCase().includes(needle);
    }

    ${IS_VISIBLE}

    function dedupe(list) {
      const out = [];
      const seen = new Set();
      for (const el of list) {
        if (el && el.nodeType === 1 && !seen.has(el)) {
          seen.add(el);
          out.push(el);
        }
      }
      return out;
    }

    const rootCache = new Map();
    function collectRoots(root) {
      if (!root) return [];
      const cached = rootCache.get(root);
      if (cached) return cached;
      const list = [root];
      const stack = [root];
      while (stack.length) {
        const cur = stack.pop();
        if (cur.shadowRoot) {
          list.push(cur.shadowRoot);
          stack.push(cur.shadowRoot);
        }
        const doc = cur.nodeType === 9 ? cur : (cur.ownerDocument || document);
        if (typeof doc.createTreeWalker === 'function') {
          const walker = doc.createTreeWalker(cur, 1 /* NodeFilter.SHOW_ELEMENT */);
          let node = walker.nextNode();
          while (node) {
            if (node.shadowRoot) {
              list.push(node.shadowRoot);
              stack.push(node.shadowRoot);
            }
            node = walker.nextNode();
          }
        } else if (cur.querySelectorAll) {
          for (const el of cur.querySelectorAll('*')) {
            if (el.shadowRoot) {
              list.push(el.shadowRoot);
              stack.push(el.shadowRoot);
            }
          }
        }
      }
      rootCache.set(root, list);
      return list;
    }

    function walkRoots(root, visitor) {
      for (const r of collectRoots(root)) {
        visitor(r);
      }
    }

    function accNameOf(el) {
      const aria = el.getAttribute?.('aria-label');
      if (aria) return aria.replace(/\\s+/g, ' ').trim();
      const labelledBy = el.getAttribute?.('aria-labelledby');
      if (labelledBy && el.ownerDocument) {
        const parts = labelledBy.split(/\\s+/).map((id) => el.ownerDocument.getElementById(id)?.textContent || '').filter(Boolean);
        if (parts.length) return parts.join(' ').replace(/\\s+/g, ' ').trim();
      }
      if (el.id && el.ownerDocument) {
        try {
          const lbl = el.ownerDocument.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl) return (lbl.innerText || lbl.textContent || '').replace(/\\s+/g, ' ').trim();
        } catch {}
      }
      return (
        el.getAttribute?.('title') ||
        el.getAttribute?.('placeholder') ||
        el.getAttribute?.('alt') ||
        el.innerText ||
        el.value ||
        el.textContent || ''
      ).replace(/\\s+/g, ' ').trim();
    }

    const ROLE_TAGS = {
      button: 'button, [role="button"], input[type="button"], input[type="submit"], input[type="reset"]',
      link: 'a[href], [role="link"]',
      textbox: 'input:not([type]), input[type="text"], input[type="email"], input[type="search"], input[type="password"], input[type="tel"], input[type="url"], input[type="number"], textarea, [role="textbox"], [contenteditable="true"], [contenteditable=""]',
      searchbox: 'input[type="search"], [role="searchbox"]',
      checkbox: 'input[type="checkbox"], [role="checkbox"]',
      radio: 'input[type="radio"], [role="radio"]',
      switch: '[role="switch"]',
      combobox: 'select, [role="combobox"]',
      listbox: 'select[multiple], [role="listbox"]',
      option: 'option, [role="option"]',
      slider: 'input[type="range"], [role="slider"]',
      heading: 'h1, h2, h3, h4, h5, h6, [role="heading"]',
      tab: '[role="tab"]',
      menuitem: '[role="menuitem"]',
      dialog: 'dialog, [role="dialog"], [role="alertdialog"]',
      row: 'tr, [role="row"]',
      listitem: 'li, [role="listitem"]',
      img: 'img, [role="img"]',
    };

    function queryStageInRoot(root, stage) {
      if (stage === 'pinned' || stage.startsWith('globalThis.__browserpilotPinned')) {
        let el = null;
        if (stage === 'pinned') {
          const keys = Object.keys(globalThis).filter((k) => k.startsWith('__browserpilotPinned'));
          el = keys.length ? globalThis[keys[keys.length - 1]] : null;
        } else {
          el = globalThis[stage.replace(/^globalThis\\./, '')] || null;
        }
        return el && el.nodeType === 1 ? [el] : [];
      }

      const roleMatch = stage.match(/^role=([a-zA-Z0-9_-]+)(.*)$/i);
      if (roleMatch) {
        const role = roleMatch[1].toLowerCase();
        const rest = roleMatch[2] || '';
        const nameAttr = rest.match(/\\[name=(?:"([^"]*)"|'([^']*)'|([^\\]]+))\\]/i);
        const exactAttr = /\\[exact=(?:true|1)\\]/i.test(rest);
        const nameRaw = nameAttr ? (nameAttr[1] ?? nameAttr[2] ?? nameAttr[3] ?? '').trim() : '';
        const nameLower = nameRaw.toLowerCase();
        const nameReMatch = nameRaw.match(/^\\/(.+)\\/([gimsuy]*)$/);
        const nameRe = nameReMatch ? new RegExp(nameReMatch[1], nameReMatch[2]) : null;
        const css = ROLE_TAGS[role] || ('[role="' + role + '"]');
        const exactHits = [];
        const partialHits = [];
        walkRoots(root, (r) => {
          let found = [];
          try { found = Array.from(r.querySelectorAll(css)); } catch {}
          for (const el of found) {
            const acc = accNameOf(el);
            if (!nameRaw) {
              exactHits.push(el);
            } else if (nameRe) {
              if (matchesRegex(nameRe, acc)) exactHits.push(el);
            } else if (acc.toLowerCase() === nameLower) {
              exactHits.push(el);
            } else if (!exactAttr && acc.toLowerCase().includes(nameLower)) {
              partialHits.push(el);
            }
          }
        });
        return dedupe(exactHits.length ? exactHits : partialHits);
      }

      if (stage.startsWith('label=')) {
        const matcher = parseMatcher(stage.slice(6));
        const hits = [];
        walkRoots(root, (r) => {
          for (const lbl of r.querySelectorAll('label')) {
            const t = (lbl.innerText || lbl.textContent || '').replace(/\\s+/g, ' ').trim();
            if (matcher(t)) {
              const forId = lbl.getAttribute('for');
              const doc = lbl.ownerDocument || document;
              const ctrl = forId ? (r.getElementById?.(forId) || doc.getElementById(forId)) : lbl.querySelector('input, textarea, select, [role="textbox"], [role="combobox"], [role="checkbox"], [role="switch"]');
              if (ctrl) hits.push(ctrl);
            }
          }
          for (const el of r.querySelectorAll('[aria-label]')) {
            if (matcher(el.getAttribute('aria-label') || '')) hits.push(el);
          }
        });
        return dedupe(hits);
      }

      if (stage.startsWith('placeholder=')) {
        const matcher = parseMatcher(stage.slice(12));
        const hits = [];
        walkRoots(root, (r) => {
          for (const el of r.querySelectorAll('[placeholder]')) {
            if (matcher(el.getAttribute('placeholder') || '')) hits.push(el);
          }
        });
        return dedupe(hits);
      }

      if (stage.startsWith('alt=')) {
        const matcher = parseMatcher(stage.slice(4));
        const hits = [];
        walkRoots(root, (r) => {
          for (const el of r.querySelectorAll('[alt]')) {
            if (matcher(el.getAttribute('alt') || '')) hits.push(el);
          }
        });
        return dedupe(hits);
      }

      if (stage.startsWith('title=')) {
        const matcher = parseMatcher(stage.slice(6));
        const hits = [];
        walkRoots(root, (r) => {
          for (const el of r.querySelectorAll('[title]')) {
            if (matcher(el.getAttribute('title') || '')) hits.push(el);
          }
        });
        return dedupe(hits);
      }

      if (stage.startsWith('testid=')) {
        const val = stripQuotes(stage.slice(7));
        const hits = [];
        walkRoots(root, (r) => {
          for (const el of r.querySelectorAll('[data-testid], [data-test-id], [data-test], [data-cy]')) {
            const v = el.getAttribute('data-testid') || el.getAttribute('data-test-id') || el.getAttribute('data-test') || el.getAttribute('data-cy') || '';
            if (v === val) hits.push(el);
          }
        });
        return dedupe(hits);
      }

      if (stage.startsWith('xpath=')) {
        const expr = stage.slice(6).trim();
        const doc = root.nodeType === 9 ? root : (root.ownerDocument || document);
        const hits = [];
        try {
          const snap = doc.evaluate(expr, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          for (let i = 0; i < snap.snapshotLength; i++) {
            const item = snap.snapshotItem(i);
            if (item && item.nodeType === 1) hits.push(item);
          }
        } catch {}
        return dedupe(hits);
      }

      if (stage.startsWith('text=')) {
        const rawText = stage.slice(5).trim();
        const reMatch = rawText.match(/^\\/(.+)\\/([gimsuy]*)$/);
        const re = reMatch ? new RegExp(reMatch[1], reMatch[2]) : null;
        const isQuotedExact = (rawText.startsWith('"') && rawText.endsWith('"')) || (rawText.startsWith("'") && rawText.endsWith("'"));
        const needle = stripQuotes(rawText).toLowerCase();
        const isInteractiveEl = (el) => {
          const t = el.tagName?.toLowerCase();
          if (t === 'button' || t === 'a' || t === 'label' || t === 'summary' || t === 'option') return true;
          const role = (el.getAttribute?.('role') || '').toLowerCase();
          return ['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch', 'option'].includes(role);
        };
        const exact = [];
        const partial = [];
        walkRoots(root, (r) => {
          const doc = r.nodeType === 9 ? r : (r.ownerDocument || document);
          const scanEl = (el) => {
            const tag = el.tagName;
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return;
            // Fast zero-reflow pre-filter via textContent before touching layout-forcing innerText
            const tc = el.textContent || '';
            if (!tc) return;
            if (re) {
              if (!matchesRegex(re, tc)) return;
            } else if (!tc.toLowerCase().includes(needle)) {
              return;
            }
            const txt = (el.innerText || tc).replace(/\\s+/g, ' ').trim();
            if (!txt) return;
            if (re) {
              if (matchesRegex(re, txt) && !Array.from(el.children).some((c) => {
                const ctc = c.textContent || '';
                if (!matchesRegex(re, ctc)) return false;
                return matchesRegex(re, (c.innerText || ctc).replace(/\\s+/g, ' ').trim());
              })) {
                exact.push(el);
              }
            } else if (txt.toLowerCase() === needle) {
              exact.push(el);
            } else if (!isQuotedExact && txt.toLowerCase().includes(needle)) {
              const childHas = Array.from(el.children).some((c) => {
                const ctc = c.textContent || '';
                if (!ctc.toLowerCase().includes(needle)) return false;
                return (c.innerText || ctc).toLowerCase().includes(needle);
              });
              if (!childHas) partial.push(el);
            }
          };
          if (typeof doc.createTreeWalker === 'function') {
            const walker = doc.createTreeWalker(r, 1 /* NodeFilter.SHOW_ELEMENT */);
            let node = walker.nextNode();
            while (node) {
              scanEl(node);
              node = walker.nextNode();
            }
          } else {
            for (const el of r.querySelectorAll('*')) scanEl(el);
          }
        });
        const refinedExact = exact.filter((el) => {
          const hasExactDescendant = exact.some((other) => other !== el && el.contains(other));
          if (hasExactDescendant && !isInteractiveEl(el)) return false;
          const hasInteractiveAncestor = exact.some((other) => other !== el && other.contains(el) && isInteractiveEl(other));
          if (hasInteractiveAncestor && !isInteractiveEl(el)) return false;
          return true;
        });
        const chosen = refinedExact.length ? refinedExact : exact.length ? exact : partial;
        return dedupe(chosen);
      }

      const hits = [];
      walkRoots(root, (r) => {
        try {
          hits.push(...r.querySelectorAll(stage));
        } catch {}
      });
      return dedupe(hits);
    }

    let roots = [document];
    let isDocumentRoot = true;
    let frameOffsetX = 0;
    let frameOffsetY = 0;
    let explicitVisibility = null;

    for (let idx = 0; idx < STAGES.length; idx++) {
      const stage = STAGES[idx];

      if (stage === 'first') {
        if (explicitVisibility !== 'false' && VIS_MODE !== 'any') {
          const vis = roots.filter(isVisible);
          if (vis.length > 0) roots = vis;
        }
        roots = roots.slice(0, 1);
        continue;
      }
      if (stage === 'last') {
        if (explicitVisibility !== 'false' && VIS_MODE !== 'any') {
          const vis = roots.filter(isVisible);
          if (vis.length > 0) roots = vis;
        }
        roots = roots.length ? [roots[roots.length - 1]] : [];
        continue;
      }
      const nthMatch = stage.match(/^nth=(-?\\d+)$/i);
      if (nthMatch) {
        if (explicitVisibility !== 'false' && VIS_MODE !== 'any') {
          const vis = roots.filter(isVisible);
          if (vis.length > 0) roots = vis;
        }
        const rawIdx = Number(nthMatch[1]);
        const targetIdx = rawIdx < 0 ? roots.length + rawIdx : rawIdx;
        roots = targetIdx >= 0 && targetIdx < roots.length ? [roots[targetIdx]] : [];
        continue;
      }
      if (stage === 'visible=true' || stage === 'visible') {
        explicitVisibility = 'true';
        roots = roots.filter(isVisible);
        continue;
      }
      if (stage === 'visible=false') {
        explicitVisibility = 'false';
        roots = roots.filter((el) => !isVisible(el));
        continue;
      }
      if (stage.startsWith('has-text=')) {
        const matcher = parseMatcher(stage.slice(9));
        roots = roots.filter((el) => matcher((el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()));
        continue;
      }
      if (stage.startsWith('has=')) {
        const sub = stage.slice(4).trim();
        roots = roots.filter((el) => queryStageInRoot(el, sub).length > 0);
        continue;
      }

      const matchedIframe = !isDocumentRoot
        ? roots.find((el) => el.tagName === 'IFRAME' && isVisible(el)) || roots.find((el) => el.tagName === 'IFRAME')
        : null
      if (matchedIframe) {
        // A disambiguating nth/first/last stage is handled above. A chain
        // must not silently descend into the first of multiple owners.
        if (RETURN_MODE === 'unique-frame' && roots.length > 1) return 'ambiguous';
        const iframe = matchedIframe
        const r = iframe.getBoundingClientRect()
        const win = iframe.ownerDocument?.defaultView || window
        const fst = win.getComputedStyle(iframe)
        const contentX = r.left + (parseFloat(fst.borderLeftWidth) || 0) + (parseFloat(fst.paddingLeft) || 0)
        const contentY = r.top + (parseFloat(fst.borderTopWidth) || 0) + (parseFloat(fst.paddingTop) || 0)
        let innerDoc = null
        try { innerDoc = iframe.contentDocument; } catch {}
        if (!innerDoc) {
          // Keep the actual owner in this result. Concurrent selectors may cross different frames.
          return { __proto__: null, iframe, nextStage: idx, offsetX: frameOffsetX + contentX, offsetY: frameOffsetY + contentY }
        }
        frameOffsetX += contentX
        frameOffsetY += contentY
        roots = [innerDoc]
        isDocumentRoot = true
      }

      const next = [];
      for (const r of roots) {
        next.push(...queryStageInRoot(r, stage));
      }
      roots = dedupe(next);
      isDocumentRoot = false;
      if (roots.length === 0) break;
    }

    let finalList = roots;
    if (explicitVisibility === 'true' || VIS_MODE === 'visible-only') {
      finalList = roots.filter(isVisible);
    } else if (explicitVisibility !== 'false' && VIS_MODE === 'prefer-visible') {
      const vis = roots.filter(isVisible);
      if (vis.length > 0) {
        finalList = vis;
      } else {
        const special = roots.filter((el) => {
          const t = el.tagName?.toLowerCase();
          return t === 'option' || (t === 'input' && el.type === 'file');
        });
        finalList = special;
      }
    }

    if (RETURN_MODE === 'count') {
      return finalList.length;
    }
    if (RETURN_MODE === 'unique-frame' && finalList.length > 1) return 'ambiguous';
    const chosen = finalList[0] || null;
    if (!chosen) return null;
    if (!globalThis.__bpLocatorMetaMap) globalThis.__bpLocatorMetaMap = new WeakMap();
    globalThis.__bpLocatorMetaMap.set(chosen, { count: finalList.length, offsetX: frameOffsetX, offsetY: frameOffsetY });
    return chosen;
  })()`
}

/** Read the embedded frame's CDP identity before releasing its owner element. */
export async function readFrameIdAndRelease(session: TabCDPSession, objectId: string, sessionId?: string): Promise<string | undefined> {
  try {
    const { node } = await session.send<{ node: { nodeName: string; frameId?: string; contentDocument?: { frameId?: string } } }>(
      'DOM.describeNode', { objectId }, { sessionId },
    )
    if (node.nodeName === 'IFRAME' || node.nodeName === 'FRAME') return node.frameId ?? node.contentDocument?.frameId
  } catch {
    // The owner may have detached between resolving the locator and describing it.
  } finally {
    void session.send('Runtime.releaseObject', { objectId }, { sessionId }).catch(() => {})
  }
  return undefined
}

async function readFrameHandoff(session: TabCDPSession, objectId: string, sessionId?: string) {
  try {
    const { result } = await session.send<{ result: Array<{ name: string; value?: { objectId?: string; value?: number } }> }>(
      'Runtime.getProperties', { objectId, ownProperties: true }, { sessionId },
    )
    const props = new Map(result.map(({ name, value }) => [name, value]))
    const ownerId = props.get('iframe')?.objectId
    const frameId = ownerId && await readFrameIdAndRelease(session, ownerId, sessionId)
    const nextStage = props.get('nextStage')?.value
    if (frameId && nextStage !== undefined) {
      return { frameId, nextStage, offsetX: props.get('offsetX')?.value ?? 0, offsetY: props.get('offsetY')?.value ?? 0 }
    }
  } catch {
    // A navigation can invalidate the handoff object.
  } finally {
    void session.send('Runtime.releaseObject', { objectId }, { sessionId }).catch(() => {})
  }
  return undefined
}

async function evaluateStages(
  session: TabCDPSession,
  stages: string[],
  opts: {
    mode: QueryMode
    visibilityMode: LocatorVisibilityMode
    sessionId?: string
    frameId?: string
    contextId?: number
    frameOffset: { x: number; y: number }
    skipMetaRead?: boolean
  },
): Promise<LocatorQueryResult> {
  const expression = buildInPageChainEvaluator(stages, opts.visibilityMode, opts.mode)
  const res = await session
    .send<{ result?: { objectId?: string; subtype?: string; value?: unknown } }>(
      'Runtime.evaluate', { expression, returnByValue: false, contextId: opts.contextId }, { sessionId: opts.sessionId },
    )
    .catch(() => null)
  const obj = res?.result
  const miss = { count: 0, frameOffset: opts.frameOffset }
  // Only a numeric count of zero proves absence. A navigation can invalidate either side of a frame handoff.
  const unresolved = () => {
    if (opts.mode === 'count') throw new Error('Unable to observe locator state in the current document')
    return miss
  }
  if (opts.mode === 'count' && typeof obj?.value === 'number') return { ...miss, count: obj.value }
  if (opts.mode === 'unique-frame' && obj?.value === 'ambiguous') throw new Error(AMBIGUOUS_FRAME)
  if (!obj?.objectId) return unresolved()

  if (obj.subtype !== 'node') {
    const handoff = await readFrameHandoff(session, obj.objectId, opts.sessionId)
    if (!handoff || handoff.nextStage <= 0 || handoff.nextStage >= stages.length) return unresolved()
    let route: Pick<ResolvedFrameContext, 'sessionId' | 'contextId'> | undefined =
      session.getChildSessions().find((child) => child.targetId === handoff.frameId)
    if (!route) {
      // In-process cross-origin frames have no target of their own. Resolve the exact
      // frame ID in its owning session, never another frame with a similar URL.
      const frame = (await session.listFrames()).find((f) => f.frameId === handoff.frameId)
      if (!frame) return unresolved()
      route = await session.resolveFrameContext(frame).catch(() => undefined)
      if (!route) return unresolved()
    }
    return await evaluateStages(session, stages.slice(handoff.nextStage), {
      ...opts,
      sessionId: route.sessionId,
      frameId: handoff.frameId,
      contextId: route.contextId,
      frameOffset: { x: opts.frameOffset.x + handoff.offsetX, y: opts.frameOffset.y + handoff.offsetY },
    })
  }

  if (opts.skipMetaRead) {
    return {
      objectId: obj.objectId,
      sessionId: opts.sessionId,
      frameId: opts.frameId,
      frameOffset: opts.frameOffset,
      count: 1,
    }
  }

  const metaRes = await session
    .send<{ result?: { value?: { count: number; offsetX: number; offsetY: number } } }>(
      'Runtime.callFunctionOn',
      {
        objectId: obj.objectId,
        functionDeclaration:
          'function() { const map = globalThis.__bpLocatorMetaMap; const m = map && map.get(this); if (map) map.delete(this); return m || { count: 1, offsetX: 0, offsetY: 0 }; }',
        returnByValue: true,
      },
      { sessionId: opts.sessionId },
    )
    .catch(() => null)
  const meta = metaRes?.result?.value ?? { count: 1, offsetX: 0, offsetY: 0 }

  return {
    objectId: obj.objectId,
    sessionId: opts.sessionId,
    frameId: opts.frameId,
    frameOffset: {
      x: opts.frameOffset.x + meta.offsetX,
      y: opts.frameOffset.y + meta.offsetY,
    },
    count: meta.count,
  }
}

/**
 * Resolves a chained/rich locator across Shadow DOM, same-origin iframes, and cross-origin OOPIF frames.
 */
export async function queryLocator(
  session: TabCDPSession,
  rawSelector: string,
  options: {
    visibilityMode?: LocatorVisibilityMode
    sessionId?: string
    contextId?: number
    frameOffset?: { x: number; y: number }
    skipMetaRead?: boolean
  } = {},
): Promise<LocatorQueryResult> {
  const stages = splitLocatorChain(rawSelector)
  if (!stages.length) {
    return { count: 0, frameOffset: options.frameOffset ?? { x: 0, y: 0 } }
  }
  return await evaluateStages(session, stages, {
    mode: 'first',
    visibilityMode: options.visibilityMode ?? 'prefer-visible',
    sessionId: options.sessionId,
    contextId: options.contextId,
    frameOffset: options.frameOffset ?? { x: 0, y: 0 },
    skipMetaRead: options.skipMetaRead,
  })
}

interface CountOptions {
  visibilityMode?: LocatorVisibilityMode
  snapshots?: SnapshotEngine
  frameId?: string
  sessionId?: string
  contextId?: number
}

type LocatorSample<T> = { state: 'detached' | 'hidden' } | { state: 'visible'; value: T }

/** Read the property and visibility in the same evaluation on the same node. No scrolling or focus. */
export async function sampleLocator<T>(
  session: TabCDPSession,
  selector: string,
  options: CountOptions,
  read = 'function() { return true }',
): Promise<LocatorSample<T>> {
  const { snapshots } = options
  const isRef = isSnapshotRefSyntax(selector)
  const ref = isRef ? snapshots?.getRef(session.tabId, selector) : undefined
  if (isRef && !ref) throw new SnapshotRefError(`Unknown or expired snapshot ref "${selector}". Take a fresh snapshot to get updated refs.`)
  if (ref && options.frameId && (ref.frameId !== options.frameId || ref.sessionId !== options.sessionId)) {
    throw new SnapshotRefError('Snapshot ref belongs to a different frame. Take a fresh snapshot in the selected frame.')
  }
  const checkDocument = ref && snapshots?.observeDocument(session.tabId)
  let sessionId = ref?.sessionId
  let objectId: string | undefined
  try {
    if (ref) {
      try {
        const node = await session.send<{ object?: { objectId?: string } }>(
          'DOM.resolveNode', { backendNodeId: ref.backendDOMNodeId }, { sessionId },
        )
        objectId = node.object?.objectId
      } catch (error) {
        // A removed node may have been collected. Lost sessions are not evidence of removal.
        if (error instanceof Error && /No node with given id|Could not find node with given id/i.test(error.message)) {
          return { state: 'detached' }
        }
        throw error
      }
      if (!objectId) throw new SnapshotRefError('Cannot resolve snapshot ref. Take a fresh snapshot.')
    } else {
      const hit = await queryLocator(session, selector, { ...options, visibilityMode: 'visible-only', skipMetaRead: true })
      if (!hit.objectId) return { state: 'detached' }
      objectId = hit.objectId
      sessionId = hit.sessionId
    }
    const result = await session.send<{ result?: { value?: LocatorSample<T> } }>('Runtime.callFunctionOn', {
      objectId, returnByValue: true,
      functionDeclaration: `function() { ${IS_VISIBLE}
        if (!this.isConnected) return { state: 'detached' };
        if (!isVisible(this)) return { state: 'hidden' };
        return { state: 'visible', value: (${read}).call(this) };
      }`,
    }, { sessionId })
    if (!result.result?.value) throw new Error('Could not check element state')
    return result.result.value
  } finally {
    if (objectId) void session.send('Runtime.releaseObject', { objectId }, { sessionId }).catch(() => {})
    checkDocument?.()
  }
}

export async function countLocatorMatches(
  session: TabCDPSession,
  rawSelector: string,
  options: CountOptions = {},
): Promise<number> {
  if (isSnapshotRefSyntax(rawSelector)) {
    const { state } = await sampleLocator(session, rawSelector, options)
    return Number(state === 'visible' || (state === 'hidden' && options.visibilityMode !== 'visible-only'))
  }
  const stages = splitLocatorChain(rawSelector)
  if (!stages.length) return 0
  const result = await evaluateStages(session, stages, {
    mode: 'count',
    visibilityMode: options.visibilityMode ?? 'prefer-visible',
    sessionId: options.sessionId,
    contextId: options.contextId,
    frameOffset: { x: 0, y: 0 },
  })
  return result.count
}

/** Resolve an iframe owner with the same locator grammar as actions, including `>>` chains. */
export async function queryFrameId(session: TabCDPSession, selector: string, strict = false): Promise<string | undefined> {
  const stages = splitLocatorChain(selector)
  if (!stages.length) return undefined
  const owner = await evaluateStages(session, stages, {
    mode: strict ? 'unique-frame' : 'first', visibilityMode: 'any', skipMetaRead: true, frameOffset: { x: 0, y: 0 },
  })
  if (owner.objectId) return await readFrameIdAndRelease(session, owner.objectId, owner.sessionId)
  return undefined
}

/**
 * Serialized cross-realm-safe stable DOM locator function for CDP `Runtime.callFunctionOn`.
 */
export const STABLE_LOCATOR_FUNCTION = computeStableDomSelector.toString()
