export type CardOptions = {
  en: boolean
  theme?: 'dark' | 'light'
  message: string
  choices?: readonly string[]
  token: string
  expiresAt: number
  approval?: {
    action: string; hostname: string; reason?: string; allowTrust: boolean; targetLabel?: string
    target?: { x: number; y: number; width: number; height: number; cx: number; cy: number }
  }
}

const titles = {
  approval: { en: 'Confirm action', zh: '操作确认' },
  choice: { en: 'Choose an option', zh: '请你选择' },
  manual: { en: 'Your turn', zh: '请你手动完成操作' },
}
const dialogLabel = (title: string) => 'BrowserPilot · ' + title
export const decisionCardLabels = new Set(Object.values(titles).flatMap(pair => Object.values(pair).map(dialogLabel)))

// In the isolated world, place once before the first paint. Never chase the
// user's cursor or move an approval button while someone is reading the card.
const PLACE_REVIEW = `
  const target = approval?.target;
  if (target && [target.x, target.y, target.width, target.height, target.cx, target.cy].every(Number.isFinite)) {
    const { x, y, width, height, cx, cy } = target;
    const vw = document.documentElement.clientWidth, vh = window.innerHeight;
    const gap = 14;
    const area = card.getBoundingClientRect();
    const topRoom = y - gap, bottomRoom = vh - (y + height) - gap;
    const needsSpace = y + height + gap > area.top && y < area.bottom + gap &&
      x + width + gap > area.left && x < area.right + gap;
    if (needsSpace) {
      if (topRoom >= area.height + 12) card.classList.add('above');
      else if (vw - x - width - gap >= area.width + 12) card.classList.add('right');
      else if (x - gap >= area.width + 12) card.classList.add('left');
      else {
        if (topRoom > bottomRoom) card.classList.add('above');
        const available = Math.floor(Math.max(topRoom, bottomRoom)) - 12;
        if (available >= 186) card.style.maxHeight = available + 'px';
      }
    }
    // Only outline a top-document element we can verify in this isolated
    // context. Frame and coordinate clicks still get the placement above.
    const hit = () => {
      let node = document.elementFromPoint(cx, cy);
      while (node?.shadowRoot) {
        const inner = node.shadowRoot.elementFromPoint(cx, cy);
        if (!inner || inner === node) break;
        node = inner;
      }
      return node;
    };
    const matches = node => {
      const r = node.getBoundingClientRect();
      return Math.abs(r.x - x) < 1 && Math.abs(r.y - y) < 1 &&
        Math.abs(r.width - width) < 1 && Math.abs(r.height - height) < 1;
    };
    const original = hit();
    let control = original;
    while (control && control !== host && !matches(control)) control = control.parentElement;
    if (control && control !== host && !control.matches('iframe,frame,body,html') && width > 2 && height > 2) {
      const mark = make('div', 'review-target ' + theme);
      mark.setAttribute('aria-hidden','true');
      const left = Math.max(0, x - 4), top = Math.max(0, y - 4);
      Object.assign(mark.style, {
        left: left + 'px', top: top + 'px',
        width: Math.max(0, Math.min(vw, x + width + 4) - left) + 'px',
        height: Math.max(0, Math.min(vh, y + height + 4) - top) + 'px',
      });
      shadow.prepend(mark);
      // A stale outline is misleading. Re-check only the specific control,
      // never scan the page. Dispatch revalidates the live node separately.
      const check = () => {
        if (!host.isConnected) return;
        if (!control.isConnected || !matches(control) || hit() !== original ||
            vw !== document.documentElement.clientWidth || vh !== innerHeight) {
          mark.remove();
          return;
        }
        setTimeout(check, 160);
      };
      setTimeout(check, 160);
    }
  }
`

// All decisions use the same non-modal, closed shadow surface. Keep page and
// agent-provided content as text, including selectors and the approval reason.
export function cardExpression({ en, theme, message, approval, choices, token, expiresAt }: CardOptions): string {
  const labels = {
    title: titles[approval ? 'approval' : choices ? 'choice' : 'manual'][en ? 'en' : 'zh'],
    minimize: en ? 'Minimize request' : '收起操作卡',
    expand: en ? 'Expand request' : '展开操作卡',
    waiting: approval ? (en ? 'Review action' : '等待确认')
      : choices ? (en ? 'Choose an option' : '等你选择') : (en ? 'Your turn' : '等你操作'),
    secondary: approval ? (en ? 'Deny' : '拒绝') : (en ? 'Cancel' : '取消'),
    primary: approval ? (en ? 'Allow Once' : '允许本次')
      : choices ? (en ? 'Send answer' : '发送选择') : (en ? 'Done, Continue AI' : '我已完成，继续执行'),
    answerHint: en ? 'Your answer gives the agent a preference only.' : '只把选择告诉 Agent，不会授权网页操作。',
    disclosure: en ? 'Long-term access' : '长期授权',
    technical: en ? 'Action details' : '操作详情',
    target: approval?.targetLabel && (en ? `${approval.action} “${approval.targetLabel}”` : `${approval.action}「${approval.targetLabel}」`),
    notice: en
      ? 'Skip routine prompts on this site. Payments, deletions and other critical actions still require approval.'
      : '信任后，此网站的普通操作将免确认。识别到付款、删除等重要操作时仍会单独询问。',
    trust: en ? 'Trust This Site and Allow' : '信任本站并允许本次',
  }
  return `(() => {
    const approval = ${JSON.stringify(approval ?? null)};
    const choices = ${JSON.stringify(choices ?? null)};
    const labels = ${JSON.stringify(labels)};
    const token = ${JSON.stringify(token ?? null)};
    const expiresAt = ${JSON.stringify(expiresAt ?? null)};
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
      [hidden] { display: none !important; }
      .bp-card {
        --bp-bg: #fdfdfd;
        --bp-ink: #333;
        --bp-sub: #686868;
        --bp-line: #dedede;
        --bp-soft: #f3f3f3;
        --bp-action: #424242;
        --bp-action-hover: #303030;
        --bp-inverse: #fff;
        --bp-warn: #855213;
        --bp-danger: #a44141;
        --bp-shadow: 0 3px 8px rgb(0 0 0 / 5%), 0 10px 32px rgb(0 0 0 / 9%);
        position: fixed;
        bottom: max(12px, env(safe-area-inset-bottom));
        inset-inline: 0;
        margin-inline: auto;
        width: min(408px, calc(100% - 20px));
        max-height: calc(100dvh - 24px - env(safe-area-inset-bottom));
        display: flex;
        flex-direction: column;
        overflow: auto;
        overscroll-behavior: contain;
        overflow-wrap: anywhere;
        pointer-events: auto;
        border: 1px solid var(--bp-line);
        border-radius: 13px;
        background: var(--bp-bg);
        color: var(--bp-ink);
        box-shadow: var(--bp-shadow);
        font: 400 13px/1.55 -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif;
        -webkit-font-smoothing: antialiased;
        text-align: left;
        direction: ltr;
        color-scheme: light;
      }
      .bp-card.above { top: max(12px, env(safe-area-inset-top)); bottom: auto; }
      .bp-card.right { left: auto; right: 12px; }
      .bp-card.left { left: 12px; right: auto; }
      .bp-review-target {
        position: fixed;
        pointer-events: none;
        border: 1.5px solid #a56319;
        border-radius: 9px;
        box-shadow: inset 0 0 0 1px rgba(255,255,255,.8), 0 0 0 3px rgba(182,118,40,.13);
      }
      .bp-review-target.dark {
        border-color: #e8b579;
        box-shadow: inset 0 0 0 1px rgba(35,35,35,.68), 0 0 0 3px rgba(242,176,95,.16);
      }
      .bp-card.dark {
        --bp-bg: #232323;
        --bp-ink: #e3e3e3;
        --bp-sub: #b0b0b0;
        --bp-line: #424242;
        --bp-soft: #303030;
        --bp-action: #dedede;
        --bp-action-hover: #eee;
        --bp-inverse: #282828;
        --bp-warn: #e6bc7f;
        --bp-danger: #ef9e9e;
        --bp-shadow: 0 3px 12px rgb(0 0 0 / 20%), 0 12px 32px rgb(0 0 0 / 14%);
        color-scheme: dark;
      }
      .bp-head, .bp-brand, .bp-clock { display: flex; align-items: center; gap: 7px; }
      .bp-head { padding: 9px 9px 6px 14px; flex: none; }
      .bp-brand, .bp-clock { font: 500 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
      .bp-brand { min-width: 0; font-weight: 600; }
      .bp-brand svg { border: 1px solid var(--bp-line); border-radius: 6px; padding: 3px; background: var(--bp-soft); }
      svg { display: block; flex: none; }
      .bp-clock { margin-left: auto; color: var(--bp-sub); gap: 5px; }
      .bp-clock.soon { color: var(--bp-warn); }
      .bp-body { padding: 4px 15px; overflow: auto; overscroll-behavior: contain; min-height: 38px; }
      .bp-title { font-size: 15px; font-weight: 600; line-height: 1.5; }
      .bp-domain {
        margin-top: 3px;
        font: 400 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        color: var(--bp-sub);
        unicode-bidi: isolate;
      }
      .bp-msg { margin-top: 7px; white-space: pre-wrap; unicode-bidi: plaintext; }
      .bp-options { display: grid; gap: 5px; margin: 10px 0 8px; }
      .bp-option {
        display: flex; align-items: center; gap: 9px; cursor: pointer;
        border: 1px solid var(--bp-line); border-radius: 8px; padding: 8px 10px;
      }
      .bp-option input { flex: none; margin: 0; width: 15px; height: 15px; accent-color: var(--bp-action); }
      .bp-option:hover { background: var(--bp-soft); }
      .bp-option:has(:checked) { background: var(--bp-soft); border-color: var(--bp-sub); }
      .bp-hint { color: var(--bp-sub); font-size: 12px; }
      .bp-reason, details { font-size: 12px; margin-top: 6px; }
      .bp-reason { color: var(--bp-warn); }
      details { color: var(--bp-sub); }
      summary { width: fit-content; padding-block: 5px; cursor: pointer; }
      details[open] { padding-bottom: 10px; border-bottom: 1px solid var(--bp-line); }
      .bp-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; flex: none; gap: 8px; padding: 10px 14px 14px; }
      button {
        cursor: pointer;
        border-radius: 7px;
        border: 1px solid var(--bp-line);
        background: var(--bp-bg);
        color: var(--bp-ink);
        font: inherit;
        font-weight: 500;
        line-height: 1.35;
        padding: 6px 12px;
        max-width: 100%;
        min-height: 34px;
      }
      button:hover { background: var(--bp-soft); }
      button:active { box-shadow: inset 0 0 0 1px var(--bp-sub); }
      button:disabled { opacity: .6; cursor: default; }
      .bp-toggle { padding: 6px; min-height: 30px; color: var(--bp-sub); background: transparent; border-color: transparent; }
      .bp-resume, .bp-allow { color: var(--bp-inverse); background: var(--bp-action); border-color: transparent; }
      .bp-resume:enabled:hover, .bp-allow:enabled:hover { background: var(--bp-action-hover); }
      .bp-trust { color: var(--bp-danger); margin-top: 8px; }
      :focus-visible { outline: 2px solid var(--bp-sub); outline-offset: 2px; }
      .bp-card.folded { width: max-content; max-width: calc(100% - 20px); }
      .folded .bp-head { padding: 5px 6px 5px 12px; gap: 12px; cursor: pointer; }
      .folded .bp-toggle svg { transform: rotate(180deg); }
      @media (max-width: 345px), (max-height: 300px) {
        .bp-actions { padding: 7px 10px 10px; gap: 6px; }
        .bp-actions button { padding-inline: 9px; }
        .bp-head { padding: 5px 7px 4px 11px; }
        .bp-body { padding-inline: 11px; }
      }
      @media (pointer: coarse) { button { min-height: 44px; } .bp-toggle { min-height: 40px; padding: 11px; } }
    \`);
    shadow.adoptedStyleSheets = [sheet];
    const make = (tag, name, text = '') => {
      const el = document.createElement(tag);
      el.className = 'bp-' + name;
      el.textContent = text;
      return el;
    };
    let selected;
    const button = (decision, label) => {
      const btn = make('button', decision, label);
      btn.type = 'button';
      btn.onclick = event => {
        if (!event.isTrusted) return;
        if (expiresAt && Date.now() >= expiresAt) return;
        if (document.activeElement === host && returnFocus?.isConnected) {
          returnFocus.focus?.({ preventScroll: true });
        }
        const answer = choices && decision === 'resume';
        if (answer && selected === undefined) return;
        globalThis.__browserpilotUserDecision?.(token + ':' + (answer ? 'choice:' + selected : decision));
        host.remove();
      };
      return btn;
    };
    const theme = ${JSON.stringify(theme ?? null)} ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const card = make('div', 'card ' + theme);
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', ${JSON.stringify(dialogLabel(labels.title))});
    card.lang = '${en ? 'en' : 'zh-CN'}';
    const icon = (size, path) => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
      const drawing = document.createElementNS(svg.namespaceURI,'path');
      for (const [name,value] of Object.entries({
        'aria-hidden':'true', width:size, height:size, viewBox:'0 0 24 24', fill:'none',
        stroke:'currentColor', 'stroke-width':'1.8', 'stroke-linecap':'round', 'stroke-linejoin':'round'
      })) svg.setAttribute(name, String(value));
      drawing.setAttribute('d', path);
      svg.append(drawing);
      return svg;
    };
    const head = make('div', 'head');
    const brand = make('span', 'brand', 'BrowserPilot');
    brand.prepend(icon(23, 'M5 5l6 7-6 7M13 18h6'));
    const clock = make('div', 'clock');
    const time = make('time', 'remaining');
    time.setAttribute('role', 'timer');
    clock.append(icon(14,'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2'), time);
    const toggle = make('button', 'toggle');
    toggle.type = 'button';
    toggle.append(icon(16,'M6 9l6 6 6-6'));
    head.append(brand, clock, toggle);
    const body = make('div', 'body');
    body.append(make('div', 'title', labels.title));
    const domain = approval ? approval.hostname : location.hostname;
    const summary = [domain, !labels.target && approval?.action].filter(Boolean).join(' · ');
    if (summary) body.append(make('div', 'domain', summary));
    const message = make('div', 'msg', ${JSON.stringify(message)});
    message.id = 'question';
    if (labels.target) {
      body.append(make('div', 'msg', labels.target));
    } else body.append(message);
    const primary = button(approval ? 'allow' : 'resume', labels.primary);
    if (choices) {
      primary.disabled = true;
      const options = make('div', 'options');
      options.setAttribute('role', 'radiogroup');
      options.setAttribute('aria-labelledby', message.id);
      choices.forEach((text, index) => {
        const label = make('label', 'option');
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'choice';
        input.addEventListener('change', event => {
          if (!event.isTrusted || !input.checked) return;
          selected = index;
          primary.disabled = false;
        });
        label.append(input, make('bdi', 'label', text));
        options.append(label);
      });
      body.append(options, make('div', 'hint', labels.answerHint));
    }
    if (approval?.reason) body.append(make('div', 'reason', approval.reason));
    if (labels.target) {
      const details = make('details', 'details');
      details.append(make('summary', 'more', labels.technical), message);
      body.append(details);
    }
    if (approval?.allowTrust && domain) {
      const access = make('details', 'access');
      access.append(make('summary', 'more', labels.disclosure), make('div', 'notice', labels.notice), button('trust', labels.trust));
      body.append(access);
    }
    const actions = make('div', 'actions');
    actions.append(button(approval ? 'deny' : 'cancel', labels.secondary), primary);
    card.append(head, body, actions);
    const fold = minimized => {
      card.classList.toggle('folded', minimized);
      toggle.setAttribute('aria-expanded', String(!minimized));
      toggle.title = minimized ? labels.expand : labels.minimize;
      toggle.setAttribute('aria-label', toggle.title);
      body.hidden = actions.hidden = minimized;
      brand.lastChild.textContent = minimized ? labels.waiting : 'BrowserPilot';
    };
    fold(false);
    head.onclick = event => {
      if (!event.isTrusted) return;
      if (body.hidden || toggle.contains(event.target)) fold(!body.hidden);
    };
    shadow.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Escape' && event.isTrusted && !body.hidden) {
        event.preventDefault();
        fold(true);
        toggle.focus({ preventScroll: true });
      }
    });
    shadow.append(card);
    (document.documentElement || document.body).appendChild(host);
    const tick = () => {
      if (!host.isConnected) return;
      const ms = expiresAt - Date.now();
      if (ms <= 0) { host.remove(); return; }
      const left = Math.ceil(ms / 1000);
      time.textContent = Math.floor(left / 60) + ':' + String(left % 60).padStart(2,'0');
      clock.classList.toggle('soon', left <= 10);
      setTimeout(tick, Math.min(ms, 1000));
    };
    tick();
    ${approval?.target ? PLACE_REVIEW : ''}
  })()`
}
