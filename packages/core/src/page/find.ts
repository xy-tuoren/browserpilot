import type { BoundingBox } from '@browserpilot/protocol'
import { STABLE_LOCATOR_FUNCTION } from '../locator.js'
import type { ResolvedFrameContext } from '../cdp-client.js'
import type { ActionabilityDeps } from './frame-geometry.js'
import { obliqueEdges, projectBox } from './frame-transform.js'
import { CLIP_ANCESTORS, frameViewports, type FrameViewport } from './frame-viewport.js'

export interface FindElementMatch {
  ref: string
  role: string
  tag: string
  name: string
  text: string
  placeholder?: string
  score: number
  inViewport: boolean
  box: BoundingBox
  recommendedLocator: string
  frameId?: string
  frameUrl?: string
}

export interface FindElementsOptions {
  /** Search one document by frameId, name, URL or a unique iframe selector chain. */
  frame?: string
  /** Maximum number of ranked matches to return (default 8, max 25) */
  limit?: number
  /** Restrict search to elements currently intersecting the visible viewport (default false) */
  viewportOnly?: boolean
  /** Include all child documents in unscoped searches (default true). */
  includeIframes?: boolean
}

interface RawCandidate {
  role: string
  tag: string
  name: string
  text: string
  placeholder: string
  rawScore: number
  inViewport: boolean
  box: BoundingBox
  recommendedLocator: string
}

// Bilingual (EN + ZH) semantic intent synonyms for natural-language UI queries
const SYNONYM_GROUPS: string[][] = [
  ['search', 'find', 'query', 'lookup', 'filter', '搜索', '查找', '查询', '检索', '筛选'],
  ['input', 'box', 'field', 'bar', 'textbox', 'searchbox', '输入框', '文本框', '搜索框', '栏'],
  ['button', 'btn', 'cta', 'click', 'action', '按钮', '按键', '点击'],
  ['link', 'anchor', 'href', '链接', '跳转'],
  ['login', 'signin', 'log', 'auth', '登录', '登入', '登陆'],
  ['logout', 'signout', 'exit', '退出', '登出', '注销'],
  ['signup', 'register', 'join', 'create', '注册', '新建', '创建'],
  ['submit', 'send', 'confirm', 'apply', 'ok', 'save', 'done', '提交', '发送', '确认', '确定', '保存', '应用', '完成'],
  ['cancel', 'abort', 'back', '取消', '返回'],
  ['close', 'dismiss', 'hide', '关闭', '关掉', '收起'],
  ['delete', 'remove', 'trash', 'clear', '删除', '移除', '清空', '清除'],
  ['edit', 'modify', 'update', 'change', '编辑', '修改', '更新'],
  ['add', 'new', 'plus', 'create', '添加', '新增', '新建'],
  ['cart', 'bag', 'basket', '购物车', '购物袋'],
  ['checkout', 'pay', 'buy', 'purchase', 'order', '结算', '结账', '支付', '购买', '下单'],
  ['email', 'mail', '邮箱', '邮件', '电子邮箱'],
  ['password', 'passwd', 'pwd', 'passcode', '密码', '口令'],
  ['username', 'account', 'user', '用户名', '账号', '账户'],
  ['phone', 'mobile', 'tel', '手机', '手机号', '电话'],
  ['settings', 'preferences', 'config', 'options', 'gear', '设置', '偏好', '配置', '选项'],
  ['menu', 'nav', 'navigation', 'hamburger', 'drawer', '菜单', '导航'],
  ['profile', 'avatar', 'me', '个人', '个人资料', '头像', '我的'],
  ['next', 'continue', 'forward', '下一步', '继续', '下一页'],
  ['prev', 'previous', 'back', '上一步', '上一页'],
  ['upload', 'attach', 'file', '上传', '附件', '文件'],
  ['download', 'export', '下载', '导出'],
  ['checkbox', 'check', 'toggle', 'switch', '复选框', '勾选', '开关'],
  ['select', 'dropdown', 'combobox', 'picker', '下拉', '选择框', '选择器'],
  ['tab', '选项卡', '标签页'],
  ['dialog', 'modal', 'popup', '弹窗', '对话框'],
  ['price', 'cost', 'amount', 'total', '价格', '金额', '总计'],
]

const ROLE_INTENT_HINTS: Array<{ tokens: string[]; roles: string[]; tags: string[] }> = [
  { tokens: ['button', 'btn', '按钮', '按键', 'submit', '提交', '发送', '确认', '登录', 'login', 'save', '保存'], roles: ['button'], tags: ['button'] },
  { tokens: ['input', 'box', 'field', 'bar', 'textbox', 'searchbox', '输入框', '文本框', '搜索框', '邮箱', 'email', 'password', '密码'], roles: ['textbox', 'searchbox', 'combobox'], tags: ['input', 'textarea'] },
  { tokens: ['link', '链接', '跳转'], roles: ['link'], tags: ['a'] },
  { tokens: ['checkbox', 'toggle', 'switch', '复选框', '勾选', '开关'], roles: ['checkbox', 'switch'], tags: ['input'] },
  { tokens: ['radio', '单选'], roles: ['radio'], tags: ['input'] },
  { tokens: ['select', 'dropdown', 'combobox', '下拉', '选择框', '选择器'], roles: ['combobox', 'listbox'], tags: ['select'] },
  { tokens: ['tab', '选项卡', '标签页'], roles: ['tab'], tags: [] },
  { tokens: ['heading', 'title', '标题'], roles: ['heading'], tags: ['h1', 'h2', 'h3', 'h4'] },
]

export function expandQueryTokens(query: string): {
  normalized: string
  tokens: string[]
  expandedTokens: string[]
  preferredRoles: string[]
  preferredTags: string[]
} {
  const normalized = query.trim().toLowerCase().replace(/\s+/g, ' ')
  // Split ASCII words + CJK runs (keep 2-char CJK phrases and full CJK segments)
  const rawParts = normalized.match(/[a-z0-9_-]+|[\u4e00-\u9fff]+/g) ?? []
  const tokens: string[] = []
  for (const part of rawParts) {
    tokens.push(part)
    if (/^[\u4e00-\u9fff]{3,}$/.test(part)) {
      // Also split compound Chinese queries like "搜索框" -> "搜索", "框", "登录按钮" -> "登录", "按钮"
      for (const group of SYNONYM_GROUPS) {
        for (const word of group) {
          if (/^[\u4e00-\u9fff]{2,}$/.test(word) && part.includes(word) && word !== part) {
            tokens.push(word)
          }
        }
      }
    }
  }
  const uniqueTokens = Array.from(new Set(tokens))
  const expanded = new Set<string>(uniqueTokens)

  for (const tok of uniqueTokens) {
    for (const group of SYNONYM_GROUPS) {
      if (group.includes(tok)) {
        for (const syn of group) expanded.add(syn)
      }
    }
  }

  const preferredRoles = new Set<string>()
  const preferredTags = new Set<string>()
  for (const hint of ROLE_INTENT_HINTS) {
    if (hint.tokens.some((t) => expanded.has(t))) {
      for (const r of hint.roles) preferredRoles.add(r)
      for (const tag of hint.tags) preferredTags.add(tag)
    }
  }

  return {
    normalized,
    tokens: uniqueTokens,
    expandedTokens: Array.from(expanded),
    preferredRoles: Array.from(preferredRoles),
    preferredTags: Array.from(preferredTags),
  }
}

function buildInPageFindScript(
  queryInfo: ReturnType<typeof expandQueryTokens>,
  limit: number,
  viewportOnly: boolean,
  viewport?: FrameViewport,
): string {
  return `(() => {
    const qNorm = ${JSON.stringify(queryInfo.normalized)};
    const tokens = ${JSON.stringify(queryInfo.tokens)};
    const expanded = ${JSON.stringify(queryInfo.expandedTokens)};
    const prefRoles = new Set(${JSON.stringify(queryInfo.preferredRoles)});
    const prefTags = new Set(${JSON.stringify(queryInfo.preferredTags)});
    const viewportOnly = ${JSON.stringify(viewportOnly)};
    const limit = ${limit};
    const clip = ${JSON.stringify(viewport?.clip ?? null)};
    const edges = ${JSON.stringify(viewport ? obliqueEdges(viewport.points) : [])};
    const left = Math.max(0, clip?.left ?? 0), topEdge = Math.max(0, clip?.top ?? 0);
    const right = Math.min(innerWidth, clip?.right ?? innerWidth), bottom = Math.min(innerHeight, clip?.bottom ?? innerHeight);
    const stableLocatorFn = ${STABLE_LOCATOR_FUNCTION};
    ${CLIP_ANCESTORS}

    const INTERACTIVE_SEL = [
      'a[href]', 'button', 'input:not([type="hidden"])', 'textarea', 'select', 'summary',
      '[role="button"]', '[role="link"]', '[role="textbox"]', '[role="searchbox"]',
      '[role="combobox"]', '[role="listbox"]', '[role="option"]', '[role="checkbox"]',
      '[role="radio"]', '[role="switch"]', '[role="tab"]', '[role="menuitem"]',
      '[role="slider"]', '[contenteditable="true"]', '[tabindex]:not([tabindex="-1"])',
      '[onclick]', '[data-action]',
      'h1', 'h2', 'h3', 'img[alt]', 'label'
    ].join(',');

    function getAccessibleRole(el) {
      const explicit = (el.getAttribute && el.getAttribute('role') || '').trim().toLowerCase();
      if (explicit) return explicit;
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'a' && el.hasAttribute('href')) return 'link';
      if (tag === 'button') return 'button';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'summary') return 'button';
      if (tag === 'img') return 'img';
      if (/^h[1-6]$/.test(tag)) return 'heading';
      if (tag === 'input') {
        const t = (el.type || 'text').toLowerCase();
        if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'search') return 'searchbox';
        if (t === 'range') return 'slider';
        return 'textbox';
      }
      if (el.isContentEditable) return 'textbox';
      return tag;
    }

    function getLabelText(el, doc) {
      const parts = [];
      const ariaLabel = el.getAttribute?.('aria-label');
      if (ariaLabel) parts.push(ariaLabel);
      const labelledBy = el.getAttribute?.('aria-labelledby');
      if (labelledBy) {
        for (const id of labelledBy.split(/\\s+/)) {
          const refEl = doc.getElementById(id);
          if (refEl?.textContent) parts.push(refEl.textContent);
        }
      }
      if (el.id) {
        try {
          const lbl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl?.textContent) parts.push(lbl.textContent);
        } catch {}
      }
      const wrapLabel = el.closest?.('label');
      if (wrapLabel && wrapLabel !== el && wrapLabel.textContent) parts.push(wrapLabel.textContent);
      const placeholder = el.getAttribute?.('placeholder');
      if (placeholder) parts.push(placeholder);
      const title = el.getAttribute?.('title');
      if (title) parts.push(title);
      const alt = el.getAttribute?.('alt');
      if (alt) parts.push(alt);
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    }

    function getContextText(el) {
      const section = el.closest?.('form, section, dialog, [role="dialog"], [role="region"], article, nav, header, footer, fieldset, tr');
      if (!section) return '';
      const heading = section.querySelector?.('h1, h2, h3, h4, legend, [role="heading"]');
      const aria = section.getAttribute?.('aria-label') || '';
      return ((heading?.textContent || '') + ' ' + aria).replace(/\\s+/g, ' ').trim().slice(0, 120);
    }

    const candidates = [];
    const seen = new Set();
    const rootsVisited = [];

    function scoreElement(el, doc, win, isPointerFallback) {
      if (seen.has(el)) return;
      seen.add(el);
      if (el.disabled === true || el.getAttribute?.('aria-disabled') === 'true') return;
      if (el.closest?.('[aria-hidden="true"]')) return;
      const tag = (el.tagName || '').toLowerCase();
      const st = win.getComputedStyle(el);
      if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return;
      if (isPointerFallback && st.cursor !== 'pointer') return;
      let rect = el.getBoundingClientRect();
      if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio') && (rect.width <= 2 || rect.height <= 2)) {
        const lbl = el.closest?.('label') || (el.id ? doc.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null);
        if (lbl) rect = lbl.getBoundingClientRect();
      }
      if (!rect || rect.width < 2 || rect.height < 2) return;

      let inViewport = right > left && bottom > topEdge && rect.bottom > topEdge && rect.top < bottom && rect.right > left && rect.left < right;
      if (viewportOnly && !inViewport) return;

      const role = isPointerFallback ? 'button' : getAccessibleRole(el);
      const label = getLabelText(el, doc);
      // Use zero-reflow textContent instead of layout-forcing innerText inside the hot candidate loop
      const rawText = (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 180);
      const placeholder = (el.getAttribute?.('placeholder') || '').trim();
      const strongAttrs = [
        el.id || '',
        el.getAttribute?.('name') || '',
        el.getAttribute?.('data-testid') || '',
        el.getAttribute?.('data-action') || '',
        el.getAttribute?.('type') || '',
      ].join(' ').toLowerCase();
      const classTokens = typeof el.className === 'string' && el.className.trim()
        ? new Set(el.className.toLowerCase().split(/[\\s_-]+/).filter((w) => w.length >= 2))
        : null;
      const ctxText = getContextText(el).toLowerCase();

      const primaryName = (label || rawText || placeholder || '').trim().slice(0, 140);
      const primaryLower = primaryName.toLowerCase();
      const textLower = rawText.toLowerCase();

      let score = 0;

      // 1. Exact & phrase matches
      if (qNorm && primaryLower === qNorm) score += 120;
      else if (qNorm && primaryLower.includes(qNorm)) score += 85;
      else if (qNorm && textLower.includes(qNorm)) score += 70;
      else if (qNorm && strongAttrs.includes(qNorm)) score += 50;

      // 2. Direct token coverage (className demoted to whole-segment tie-breaker to avoid Tailwind/Bootstrap noise)
      let directHits = 0;
      for (const tok of tokens) {
        if (primaryLower.includes(tok)) {
          score += 36;
          directHits++;
        } else if (textLower.includes(tok)) {
          score += 28;
          directHits++;
        } else if (strongAttrs.includes(tok)) {
          score += 18;
          directHits++;
        } else if (ctxText.includes(tok)) {
          score += 12;
          directHits++;
        } else if (classTokens && classTokens.has(tok)) {
          score += 4;
        }
      }
      if (tokens.length > 1 && directHits === tokens.length) {
        score += 35;
      }

      // 3. Bilingual synonym token matches
      let synHits = 0;
      for (const syn of expanded) {
        if (tokens.includes(syn)) continue;
        if (primaryLower.includes(syn) || textLower.includes(syn)) {
          score += 20;
          synHits++;
          if (synHits >= 3) break;
        } else if (strongAttrs.includes(syn)) {
          score += 12;
          synHits++;
          if (synHits >= 3) break;
        }
      }

      // Special icon-only close button recognition (× / ✕ / X)
      if (expanded.includes('close') && /^[×✕✖x]$/.test(primaryLower)) {
        score += 48;
      }

      if (score <= 0) return;
      if (el.checkVisibility?.({checkOpacity: true, checkVisibilityCSS: true}) === false) return;
      if (inViewport) {
        const visible = {
          left: Math.max(left, rect.left), right: Math.min(right, rect.right),
          top: Math.max(topEdge, rect.top), bottom: Math.min(bottom, rect.bottom),
        };
        clipAncestors(el, visible);
        inViewport = visible.right > visible.left && visible.bottom > visible.top && edges.every(e => {
          const low = e.x * (e.x >= 0 ? visible.left : visible.right) + e.y * (e.y >= 0 ? visible.top : visible.bottom);
          const high = e.x * (e.x >= 0 ? visible.right : visible.left) + e.y * (e.y >= 0 ? visible.bottom : visible.top);
          return low < e.max && high > e.min;
        });
        if (viewportOnly && !inViewport) return;
      }

      // 4. Role / tag intent alignment boost
      if (prefRoles.has(role)) score += 26;
      if (prefTags.has(tag)) score += 16;

      // 5. Interactive preference & viewport presence boost
      const isInteractive = ['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'option', 'slider'].includes(role);
      if (isInteractive) score += 14;
      if (inViewport) score += 10;
      // Prefer concise exact controls over huge parent containers with long text
      if (rawText.length > 120) score -= 12;
      if (isPointerFallback) score -= 8;

      // Defer expensive computeStableDomSelector until AFTER Top-K slicing!
      candidates.push({
        el,
        meta: {
          role,
          tag,
          name: primaryName,
          text: rawText.slice(0, 120),
          placeholder,
          rawScore: score,
          inViewport,
          box: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
          recommendedLocator: '',
        },
      });
    }

    function collect(root, doc) {
      const win = doc.defaultView || window;
      rootsVisited.push({ root, doc, win });

      let nodes = [];
      try { nodes = Array.from(root.querySelectorAll(INTERACTIVE_SEL)); } catch {}
      for (const el of nodes) {
        scoreElement(el, doc, win, false);
      }

      // Child documents are searched separately in their own execution context.
      if (typeof doc.createTreeWalker === 'function') {
        const walker = doc.createTreeWalker(root, 1 /* NodeFilter.SHOW_ELEMENT */);
        let el = walker.nextNode();
        while (el) {
          if (el.shadowRoot) collect(el.shadowRoot, doc);
          el = walker.nextNode();
        }
      } else {
        let all = [];
        try { all = Array.from(root.querySelectorAll('*')); } catch {}
        for (const el of all) {
          if (el.shadowRoot) collect(el.shadowRoot, doc);
        }
      }
    }

    collect(document, document);

    // Targeted fallback for custom React/Vue clickable <div/span/li style="cursor:pointer"> controls
    // when semantic elements produced no exact/strong match (keeps fast path O(interactive) on big DOMs)
    const bestSoFar = candidates.reduce((m, c) => (c.meta.rawScore > m ? c.meta.rawScore : m), 0);
    if (bestSoFar < 110 && expanded.length > 0) {
      for (const { root, doc, win } of rootsVisited) {
        let fallbacks = [];
        try { fallbacks = Array.from(root.querySelectorAll('div, span, li')); } catch {}
        let checked = 0;
        for (const el of fallbacks) {
          if (seen.has(el)) continue;
          if (el.children.length > 4) continue;
          const tc = (el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (!tc || tc.length > 80) continue;
          const low = tc.toLowerCase();
          if (!expanded.some((t) => low.includes(t))) continue;
          scoreElement(el, doc, win, true);
          if (++checked >= 80) break;
        }
      }
    }

    candidates.sort((a, b) => b.meta.rawScore - a.meta.rawScore || Number(b.meta.inViewport) - Number(a.meta.inViewport));
    const top = candidates.slice(0, limit);
    const elements = top.map((c) => c.el);
    const metas = top.map((c) => {
      let loc = '';
      try { loc = stableLocatorFn.call(c.el); } catch { loc = c.meta.tag; }
      return { ...c.meta, recommendedLocator: loc };
    });
    return { elements, metas };
  })()`
}

async function runFindInTarget(
  deps: ActionabilityDeps,
  queryInfo: ReturnType<typeof expandQueryTokens>,
  limit: number,
  viewportOnly: boolean,
  document?: ResolvedFrameContext,
  viewport?: FrameViewport,
): Promise<Array<FindElementMatch & { _rawScore: number }>> {
  const sessionId = document?.sessionId
  const checkDocument = deps.snapshotEngine.observeDocument(deps.session.tabId)
  const objectGroup = 'browserpilot-find-' + crypto.randomUUID()
  try {
    const evalRes = await deps.session.send<{ result?: { objectId?: string }; exceptionDetails?: unknown }>(
      'Runtime.evaluate', {
        expression: buildInPageFindScript(queryInfo, limit, viewportOnly, viewport),
        returnByValue: false, objectGroup, contextId: document?.contextId,
      }, { sessionId },
    )
    const rootObjId = evalRes.result?.objectId
    if (evalRes.exceptionDetails || !rootObjId) throw new Error('Could not search the selected document. Inspect the page and retry.')
    const props = await deps.session.send<{
      result?: Array<{ name: string; value?: { objectId?: string } }>
    }>('Runtime.getProperties', { objectId: rootObjId, ownProperties: true }, { sessionId })

    const elementsObjId = props.result?.find((p) => p.name === 'elements')?.value?.objectId
    const metasObjId = props.result?.find((p) => p.name === 'metas')?.value?.objectId
    if (!elementsObjId || !metasObjId) return []

    const [metasRes, elPropsRes] = await Promise.all([
      deps.session.send<{ result?: { value?: RawCandidate[] } }>(
        'Runtime.callFunctionOn',
        { objectId: metasObjId, functionDeclaration: 'function() { return this; }', returnByValue: true },
        { sessionId },
      ),
      deps.session.send<{ result?: Array<{ name: string; value?: { objectId?: string } }> }>(
        'Runtime.getProperties',
        { objectId: elementsObjId, ownProperties: true },
        { sessionId },
      ),
    ])

    const metas = metasRes.result?.value ?? []
    if (!metas.length) return []

    const elByIndex = new Map<number, string>()
    for (const p of elPropsRes.result ?? []) {
      const idx = Number(p.name)
      if (Number.isInteger(idx) && p.value?.objectId) {
        elByIndex.set(idx, p.value.objectId)
      }
    }

    const out: Array<FindElementMatch & { _rawScore: number }> = []
    await Promise.all(
      metas.map(async (m, idx) => {
        const objId = elByIndex.get(idx)
        if (!objId) return
        const desc = await deps.session
          .send<{ node?: { backendNodeId?: number } }>('DOM.describeNode', { objectId: objId }, { sessionId })
          .catch(() => null)
        const backendNodeId = desc?.node?.backendNodeId
        if (!backendNodeId) return

        checkDocument()
        const ref = deps.snapshotEngine.registerRef(deps.session.tabId, {
          backendDOMNodeId: backendNodeId,
          frameId: document?.frameId,
          sessionId,
          role: m.role,
          name: m.name,
          tag: m.tag,
        })

        const box = viewport ? projectBox(viewport, m.box) : m.box
        out[idx] = {
          ref,
          role: m.role,
          tag: m.tag,
          name: m.name,
          text: m.text,
          ...(m.placeholder ? { placeholder: m.placeholder } : {}),
          score: 0,
          inViewport: m.inViewport,
          box: {
            x: Math.round(box.x), y: Math.round(box.y),
            width: Math.round(box.width), height: Math.round(box.height),
          },
          recommendedLocator: m.recommendedLocator,
          ...(viewport && { frameUrl: document?.url, frameId: document?.frameId }),
          _rawScore: m.rawScore,
        }
      }),
    )

    return out.filter(Boolean)
  } finally {
    // The group includes nested array handles and nodes obtained via getProperties.
    void deps.session.send('Runtime.releaseObjectGroup', { objectGroup }, { sessionId }).catch(() => {})
  }
}

/**
 * Natural-language fuzzy element finder (bilingual EN/ZH) across main DOM, open Shadow DOM,
 * same-origin iframes, and cross-origin OOPIF frames. Every match is registered as a live `[eN]` ref
 * so subsequent click/fill/hover tools can target it immediately without a full-page snapshot.
 */
export async function findElementsByQuery(
  deps: ActionabilityDeps,
  query: string,
  options: FindElementsOptions = {},
): Promise<FindElementMatch[]> {
  const trimmed = query.trim()
  if (!trimmed) return []

  await deps.session.ensureBaseDomains()
  const limit = Math.max(1, Math.min(25, options.limit ?? 8))
  const viewportOnly = options.viewportOnly === true
  const queryInfo = expandQueryTokens(trimmed)

  const checkDocument = deps.snapshotEngine.observeDocument(deps.session.tabId)
  const frames = options.frame || options.includeIframes !== false ? await deps.session.listFrames() : []
  const geometry = frameViewports(deps.session, frames)
  const selected = options.frame ? await deps.session.resolveFrame(options.frame, { frames, strict: true }) : undefined
  if (options.frame !== undefined && !selected) throw new Error('Search frame not found. List frames and select a live document.')
  const children = frames.filter(f => f.parentId && (!selected || selected.frameId === f.frameId))
  const allGroups = await Promise.all([
    ...(!selected || !children.length ? [runFindInTarget(deps, queryInfo, limit, viewportOnly, selected ?? undefined)] : []),
    ...children.map(async frame => {
      try {
        const [context, viewport] = await Promise.all([
          selected ?? deps.session.resolveFrameContext(frame), geometry(frame),
        ])
        const { left, top, right, bottom } = viewport.clip
        if (viewportOnly && (right <= left || bottom <= top)) return []
        return await runFindInTarget(deps, queryInfo, limit, viewportOnly, context, viewport)
      } catch (error) {
        // A detached sibling must not hide a successful search of the remaining documents.
        if (selected) throw error
        return []
      }
    }),
  ])

  checkDocument()
  // Rank across ALL frames by unnormalized rawScore first, then normalize once globally
  const merged = allGroups.flat()
  merged.sort((a, b) => b._rawScore - a._rawScore || Number(b.inViewport) - Number(a.inViewport))
  const top = merged.slice(0, limit)
  const globalMax = top.length > 0 ? Math.max(top[0]._rawScore, 100) : 100

  return top.map(({ _rawScore, ...match }) => ({
    ...match,
    score: Number(Math.min(1, _rawScore / globalMax).toFixed(2)),
  }))
}
