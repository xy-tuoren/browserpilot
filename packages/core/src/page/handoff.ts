import type { TabCDPSession } from '../cdp-client.js'
import type { HumanHandoffResult } from './types.js'

export interface HandoffDeps {
  session: TabCDPSession
  evaluate: <T = unknown>(expression: string) => Promise<T>
  getUrlAndTitle: () => Promise<{ url: string; title: string }>
}

async function cardPreferences(deps: HandoffDeps, language?: 'zh' | 'en') {
  const config = await deps.session.transport.getExtensionConfig?.().catch(() => null)
  return { en: (language ?? config?.language) === 'en', theme: config?.theme === 'system' ? undefined : config?.theme }
}

const approvalActions: Record<string, [string, string]> = {
  click: ['点击', 'Click'], fill: ['填写', 'Fill'], submit: ['提交', 'Submit'],
  type: ['输入文字', 'Type text'], press_key: ['按键', 'Press key'], check: ['更改勾选状态', 'Change checkbox'],
  select_option: ['选择选项', 'Select option'], upload_file: ['上传文件', 'Upload files'],
  drag: ['拖拽', 'Drag'], tap: ['点按', 'Tap'], swipe: ['滑动', 'Swipe'],
  evaluate: ['执行脚本', 'Run script'], cdp: ['执行 CDP 命令', 'Run CDP command'],
  cookies: ['访问 Cookie', 'Access cookies'], storage: ['访问网页存储', 'Access web storage'],
}

function approvalReason(reason: string, en: boolean): string {
  if (reason.startsWith('One-time confirmation required')) {
    return en ? 'This action needs approval every time, even on trusted sites.'
      : '此操作每次都需要单独确认，已信任的网站也不例外。'
  }
  if (en) return reason
  const keyword = /^Matched high-risk action keyword "(.+)"$/.exec(reason)
  if (keyword) return `匹配高风险操作关键词「${keyword[1]}」`
  const sensitive = /^Sensitive domain "(.+)" requires confirmation before (.+)$/.exec(reason)
  if (sensitive) return `在敏感站点 ${sensitive[1]} 执行此操作前需要确认`
  if (/^Strict approval mode requires confirmation for ".+"$/.test(reason)) return '已启用严格模式，执行此操作前需要确认'
  return reason
}

type CardOptions = {
  en: boolean
  theme?: 'dark' | 'light'
  message: string
  approval?: { action: string; hostname: string; reason?: string; singleUseId?: string }
}

// Both decisions use the same non-modal, closed shadow surface. Keep page and
// agent-provided content as text, including selectors and the approval reason.
function cardExpression({ en, theme, message, approval }: CardOptions): string {
  const labels = {
    title: approval
      ? (en ? 'Confirm action' : '操作确认')
      : (en ? 'Your turn' : '请你手动完成操作'),
    secondary: approval ? (en ? 'Deny' : '拒绝') : (en ? 'Cancel' : '取消'),
    primary: approval ? (en ? 'Allow Once' : '允许本次') : (en ? 'Done, Continue AI' : '我已完成，继续执行'),
    disclosure: en ? 'Long-term access' : '长期授权',
    notice: en
      ? 'Skip routine prompts on this site. Payments, deletions and other critical actions still require approval.'
      : '信任后，此网站的普通操作将免确认。识别到付款、删除等重要操作时仍会单独询问。',
    trust: en ? 'Trust This Site and Allow' : '信任本站并允许本次',
  }
  return `(() => {
    const approval = ${JSON.stringify(approval ?? null)};
    const labels = ${JSON.stringify(labels)};
    const hostId = approval ? '__browserpilot_approval_host' : '__browserpilot_handoff_host';
    document.getElementById(hostId)?.remove();
    const host = document.createElement('div');
    host.id = hostId;
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const shadow = host.attachShadow({mode: 'closed'});
    // Pointer approval must not blur the field about to receive a key. Keyboard
    // users can still tab into the card and return to the original focus target.
    let returnFocus = approval && document.activeElement;
    while (returnFocus?.shadowRoot?.activeElement) returnFocus = returnFocus.shadowRoot.activeElement;
    if (approval) {
      shadow.addEventListener('mousedown', event => {
        if (event.target.closest('button,summary')) event.preventDefault();
      });
    }
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(\`
      * { box-sizing: border-box; }
      .bp-card {
        --bp-bg: #fdfdfd;
        --bp-ink: #383838;
        --bp-sub: #686868;
        --bp-line: #e2e2e2;
        --bp-soft: #f4f4f4;
        --bp-action: #ebebeb;
        --bp-action-hover: #dfdfdf;
        --bp-warn: #865819;
        --bp-danger: #a44141;
        --bp-shadow: 0 3px 12px rgb(0 0 0 / 8%);
        position: fixed;
        bottom: 16px;
        left: 50%;
        transform: translateX(-50%);
        width: min(440px, calc(100vw - 24px));
        max-height: calc(100vh - 32px);
        overflow-y: auto;
        overscroll-behavior: contain;
        overflow-wrap: anywhere;
        pointer-events: auto;
        border: 1px solid var(--bp-line);
        border-radius: 8px;
        background: var(--bp-bg);
        color: var(--bp-ink);
        padding: 14px 16px;
        box-shadow: var(--bp-shadow);
        font: 400 13px/1.55 -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif;
        -webkit-font-smoothing: antialiased;
        direction: ltr;
        text-align: left;
        color-scheme: light;
      }
      .bp-card.dark {
        --bp-bg: #202020;
        --bp-ink: #d4d4d4;
        --bp-sub: #acacac;
        --bp-line: #393939;
        --bp-soft: #303030;
        --bp-action: #383838;
        --bp-action-hover: #444;
        --bp-warn: #e1b979;
        --bp-danger: #e79898;
        --bp-shadow: 0 3px 12px rgb(0 0 0 / 16%);
        color-scheme: dark;
      }
      .bp-title { font-weight: 500; font-size: 14px; }
      .bp-title::before {
        content: '';
        display: inline-block;
        width: 6px;
        height: 6px;
        margin: 0 7px 2px 0;
        background: var(--bp-sub);
        border-radius: 1px;
      }
      :host(#__browserpilot_approval_host) .bp-title::before { background: var(--bp-warn); }
      .bp-domain {
        margin: 6px 0 4px;
        font: 400 12px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        color: var(--bp-sub);
        unicode-bidi: isolate;
      }
      .bp-msg { margin-top: 5px; white-space: pre-wrap; unicode-bidi: plaintext; }
      .bp-reason, details { font-size: 12px; margin-top: 6px; }
      .bp-reason { color: var(--bp-warn); }
      details { color: var(--bp-sub); }
      summary { width: fit-content; padding: 5px 0; cursor: pointer; }
      details[open] { padding-bottom: 12px; border-bottom: 1px solid var(--bp-line); }
      .bp-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 12px; }
      button {
        cursor: pointer;
        border-radius: 5px;
        border: 1px solid var(--bp-line);
        background: var(--bp-bg);
        color: var(--bp-ink);
        font: inherit;
        padding: 6px 12px;
        max-width: 100%;
        min-height: 34px;
      }
      button:hover { background: var(--bp-soft); }
      .bp-resume, .bp-allow { background: var(--bp-action); border-color: transparent; }
      .bp-resume:hover, .bp-allow:hover { background: var(--bp-action-hover); }
      .bp-trust { color: var(--bp-danger); margin-top: 8px; }
      :focus-visible { outline: 2px solid var(--bp-sub); outline-offset: 2px; }
      @media (pointer: coarse) { button { min-height: 44px; } }
    \`);
    shadow.adoptedStyleSheets = [sheet];
    const make = (tag, name, text = '') => {
      const el = document.createElement(tag);
      el.className = 'bp-' + name;
      el.textContent = text;
      return el;
    };
    const button = (decision, label) => {
      const btn = make('button', decision, label);
      btn.type = 'button';
      btn.onclick = event => {
        if (approval?.singleUseId && !event.isTrusted) return;
        if (document.activeElement === host && returnFocus?.isConnected) {
          returnFocus.focus?.({ preventScroll: true });
        }
        const reply = approval?.singleUseId && decision === 'allow' ? approval.singleUseId : decision;
        globalThis.${approval ? '__browserpilotApprovalDecision' : '__browserpilotHandoffDone'}?.(reply);
        host.remove();
      };
      return btn;
    };
    const theme = ${JSON.stringify(theme ?? null)} ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const card = make('div', 'card ' + theme);
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'BrowserPilot · ' + labels.title);
    card.lang = '${en ? 'en' : 'zh-CN'}';
    card.append(make('div', 'title', 'BrowserPilot · ' + labels.title));
    const domain = approval ? approval.hostname : location.hostname;
    const target = [domain, approval?.action].filter(Boolean).join(' · ');
    if (target) card.append(make('div', 'domain', target));
    card.append(make('div', 'msg', ${JSON.stringify(message)}));
    if (approval?.reason) card.append(make('div', 'reason', approval.reason));
    if (approval && domain && !approval.singleUseId) {
      const access = make('details', 'access');
      access.append(make('summary', 'more', labels.disclosure), make('div', 'notice', labels.notice), button('trust', labels.trust));
      card.append(access);
    }
    const actions = make('div', 'actions');
    actions.append(button(approval ? 'deny' : 'cancel', labels.secondary), button(approval ? 'allow' : 'resume', labels.primary));
    card.append(actions);
    shadow.append(card);
    (document.documentElement || document.body).appendChild(host);
  })()`
}

/** Pause automation while the user completes a task in the page. */
export async function requestHumanHandoff(
  deps: HandoffDeps,
  message: string,
  options: { timeoutMs?: number; language?: 'zh' | 'en' } = {},
): Promise<HumanHandoffResult> {
  const tabId = deps.session.tabId
  const timeoutMs = options.timeoutMs ?? 300_000
  const start = Date.now()
  const bindingName = '__browserpilotHandoffDone'

  const preferences = await cardPreferences(deps, options.language)
  await deps.session.ensureBaseDomains()
  await deps.session.send('Runtime.addBinding', { name: bindingName }).catch(() => {})
  await deps.session.transport
    .setControlBanner?.(tabId, { active: true, status: 'Waiting for you...', mode: 'handoff' })
    .catch(() => {})

  let resolveAction!: (action: 'resume' | 'cancel') => void
  const decisionPromise = new Promise<'resume' | 'cancel'>((resolve) => {
    resolveAction = resolve
  })

  const offBinding = deps.session.on('Runtime.bindingCalled', (params) => {
    if (params.name !== bindingName) return
    const payload = String(params.payload ?? '')
    resolveAction(payload === 'cancel' ? 'cancel' : 'resume')
  })

  const injectCard = () => deps.evaluate(cardExpression({ ...preferences, message })).catch(() => {})
  await injectCard()
  const offLoad = deps.session.on('Page.loadEventFired', () => {
    void injectCard()
  })

  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const outcome = await Promise.race([
      decisionPromise,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs)
      }),
    ])
    const meta = await deps.getUrlAndTitle().catch(() => ({ url: '', title: '' }))
    return {
      resumed: outcome === 'resume',
      cancelled: outcome === 'cancel',
      timedOut: outcome === 'timeout',
      elapsedMs: Date.now() - start,
      url: meta.url,
      title: meta.title,
    }
  } finally {
    if (timer) clearTimeout(timer)
    offBinding()
    offLoad()
    await deps.evaluate(`document.getElementById('__browserpilot_handoff_host')?.remove()`).catch(() => {})
    await deps.session.transport
      .setControlBanner?.(tabId, { active: true, status: 'Active', mode: 'working' })
      .catch(() => {})
  }
}

export interface ActionApprovalResult {
  approved: boolean
  /** True when the user clicked "Trust This Site" / "信任本站" */
  trustSite?: boolean
  hostname?: string
  cancelled: boolean
  timedOut: boolean
  elapsedMs: number
}

export interface ActionApprovalOptions {
  signal?: AbortSignal
  action: string
  detail: string
  reason?: string
  allowSiteTrust?: boolean
  timeoutMs?: number
  language?: 'zh' | 'en'
}

// The tab has a single approval surface. A second request must not replace the
// visible question or consume the first request's reply.
const pendingApprovals = new WeakSet<TabCDPSession>()

export async function requestActionApproval(deps: HandoffDeps, options: ActionApprovalOptions): Promise<ActionApprovalResult> {
  options.signal?.throwIfAborted()
  if (pendingApprovals.has(deps.session)) throw new Error('Another action is waiting for approval on this tab.')
  pendingApprovals.add(deps.session)
  try {
    return await displayApproval(deps, options)
  } finally {
    pendingApprovals.delete(deps.session)
  }
}

async function displayApproval(deps: HandoffDeps, options: ActionApprovalOptions): Promise<ActionApprovalResult> {
  const tabId = deps.session.tabId
  const timeoutMs = options.timeoutMs ?? 45_000
  const start = Date.now()
  const bindingName = '__browserpilotApprovalDecision'
  const singleUseId = options.allowSiteTrust === false ? crypto.randomUUID() : undefined

  const [preferences, meta] = await Promise.all([
    cardPreferences(deps, options.language),
    deps.getUrlAndTitle().catch(() => ({ url: '', title: '' })),
  ])
  let hostname = ''
  try {
    hostname = new URL(meta.url).hostname.toLowerCase()
  } catch {}

  await deps.session.ensureBaseDomains()
  await deps.session.send('Runtime.addBinding', { name: bindingName }).catch(() => {})
  options.signal?.throwIfAborted()
  await deps.session.transport
    .setControlBanner?.(tabId, { active: true, status: 'Waiting for you...', mode: 'handoff' })
    .catch(() => {})

  let resolveDecision!: (decision: 'allow' | 'trust' | 'deny') => void
  const decisionPromise = new Promise<'allow' | 'trust' | 'deny'>((resolve) => {
    resolveDecision = resolve
  })

  const offBinding = deps.session.on('Runtime.bindingCalled', (params) => {
    if (params.name !== bindingName) return
    const payload = String(params.payload ?? '')
    if (payload === 'trust' && !singleUseId) resolveDecision('trust')
    else if (payload === (singleUseId ?? 'allow')) resolveDecision('allow')
    else resolveDecision('deny')
  })
  const offNavigation = deps.session.on('Page.frameNavigated', params => {
    const frame = params.frame as { parentId?: string } | undefined
    if (frame && !frame.parentId) resolveDecision('deny')
  })

  const abort = () => resolveDecision('deny')
  options.signal?.addEventListener('abort', abort, { once: true })
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    options.signal?.throwIfAborted()
    await deps.evaluate(cardExpression({
      ...preferences,
      message: options.detail,
      approval: {
        hostname,
        singleUseId,
        action: Object.hasOwn(approvalActions, options.action)
          ? approvalActions[options.action][preferences.en ? 1 : 0]
          : options.action,
        reason: options.reason && approvalReason(options.reason, preferences.en),
      },
    })).catch(() => resolveDecision('deny'))
    const outcome = await Promise.race([
      decisionPromise,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), Math.max(0, timeoutMs - (Date.now() - start)))
      }),
    ])
    const expired = outcome === 'timeout' || Date.now() - start >= timeoutMs
    const cancelled = outcome === 'deny' || !!options.signal?.aborted
    return {
      approved: !expired && !cancelled,
      trustSite: !expired && !cancelled && outcome === 'trust',
      ...(hostname ? { hostname } : {}),
      cancelled,
      timedOut: expired,
      elapsedMs: Date.now() - start,
    }
  } finally {
    if (timer) clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
    offBinding()
    offNavigation()
    await deps.evaluate(`document.getElementById('__browserpilot_approval_host')?.remove()`).catch(() => {})
    await deps.session.transport
      .setControlBanner?.(tabId, { active: true, status: 'Active', mode: 'working' })
      .catch(() => {})
  }
}
