import type { TraceData } from '@browserpilot/protocol'

function serializeTraceJsonSafely(data: TraceData): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
}

/**
 * Generates a zero-dependency, offline-capable single-file HTML Trace Viewer
 * with Filmstrip timeline, Before/After/Split stage + click reticle + highlight box,
 * synchronized Call/Network/Console inspector, and Replay Code (Playwright TS / BrowserPilot JS).
 */
export function renderTraceViewerHtml(trace: TraceData): string {
  const safeJson = serializeTraceJsonSafely(trace)
  const safeTitle = (trace.title || 'BrowserPilot Trace')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')

  return `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle} — BrowserPilot Trace Viewer</title>
  <style>
    :root {
      color-scheme: dark;
      --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
      --bg: #171717;
      --surface: #202020;
      --surface-2: #292929;
      --border: #323232;
      --border-strong: #474747;
      --text: #d4d4d4;
      --text-strong: #e3e3e3;
      --muted: #a5a5a5;
      --selected: #323232;
      --indicator: #8a8a8a;
      --primary: #c9c9c9;
      --on-primary: #282828;
      --err: #efaaaa;
      --err-soft: #372727;
      --radius: 6px;
    }
    :root[data-theme="light"] {
      color-scheme: light;
      --bg: #f7f7f7;
      --surface: #fdfdfd;
      --surface-2: #f4f4f4;
      --border: #e7e7e7;
      --border-strong: #d1d1d1;
      --text: #383838;
      --text-strong: #2b2b2b;
      --muted: #646464;
      --selected: #ececec;
      --indicator: #828282;
      --primary: #424242;
      --on-primary: #f7f7f7;
      --err: #a43f3f;
      --err-soft: #fbeded;
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    ::selection { background: var(--primary); color: var(--on-primary); }
    body {
      margin: 0;
      height: 100vh;
      height: 100dvh;
      min-height: 280px;
      display: flex;
      flex-direction: column;
      background: var(--bg);
      color: var(--text);
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", Roboto, sans-serif;
      font-variant-numeric: tabular-nums;
    }
    header, .toolbar, .brand, .meta, .actions, .nav, .panels, button {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    header, .toolbar {
      padding: 7px 14px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      flex: none;
    }
    .brand { flex: 1; min-width: 0; gap: 9px; }
    .mark { flex: none; width: 23px; height: 23px; color: #333; }
    .title, #stage-url, .thumb-foot > span:first-child {
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .title { font-weight: 600; font-size: 14px; color: var(--text-strong); }
    .meta { color: var(--muted); font-family: var(--mono); font-size: 12px; gap: 14px; }
    .actions { gap: 2px; margin-left: 8px; }
    button {
      cursor: pointer;
      justify-content: center;
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted);
      font: inherit;
      font-weight: 500;
      font-size: 12px;
      min-height: 32px;
      padding: 5px 9px;
      border-radius: var(--radius);
      white-space: nowrap;
    }
    button svg { width: 16px; height: 16px; flex: none; stroke-width: 1.65; stroke-linecap: round; stroke-linejoin: round; }
    button:where(:hover:not(:disabled)) { background: var(--surface-2); color: var(--text-strong); }
    :focus-visible { outline: 2px solid var(--muted); outline-offset: -2px; }
    button:disabled { cursor: default; }
    button.active { background: var(--selected); color: var(--text-strong); }
    button.active:hover { border-color: var(--indicator); }
    .icon-btn { width: 32px; padding: 0; }
    #hdr-status { padding-inline: 8px; }
    #hdr-status.ok { color: var(--text); }
    #hdr-status.ok::before { content: '✓'; }
    #hdr-status.err { color: var(--err); background: var(--err-soft); }
    #btn-export-json, #cf-copy { background: var(--primary); color: var(--on-primary); }
    #btn-export-json:hover, #cf-copy:hover { background: var(--text); }
    #btn-export-json:focus-visible, #cf-copy:focus-visible { outline-offset: 2px; }
    .toolbar {
      display: grid;
      grid-template-columns: 1fr auto 1fr;
      padding-block: 5px;
    }
    #toggle-details { justify-self: end; }
    .nav button:disabled { opacity: 0.45; }
    #step-position { text-align: center; min-width: 54px; font: 500 12px/1.5 var(--mono); }
    #step-position.err { color: var(--err); }
    .panels { gap: 4px; min-width: 0; }

    /* Filmstrip */
    .filmstrip {
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      display: flex;
      gap: 10px;
      padding: 10px 14px;
      overflow-x: auto;
      flex: none;
    }
    .thumb {
      width: 128px;
      min-height: 0;
      padding: 0;
      gap: 0;
      border: 1px solid var(--border);
      background: var(--bg);
      flex: none;
      flex-direction: column;
      align-items: stretch;
      overflow: hidden;
      position: relative;
    }
    .thumb:hover { border-color: var(--border-strong); }
    .thumb.selected { border-color: var(--indicator); }
    .thumb.selected .thumb-foot { color: var(--text); background: var(--selected); }
    .thumb:focus-visible { outline-offset: 2px; }
    .thumb.failed .thumb-foot { color: var(--err); background: var(--err-soft); }
    .thumb img { width: 100%; height: 54px; object-fit: cover; display: block; }
    .thumb .no-shot { height: 54px; display: grid; place-items: center; color: var(--muted); }
    .thumb-foot {
      font: 11px/1.4 var(--mono);
      height: 24px;
      padding: 0 6px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      background: var(--surface-2);
      color: var(--muted);
    }
    .thumb-foot > span:last-child { flex: none; }

    /* Panels can collapse independently, always leaving the stage in the flow. */
    .workspace {
      flex: 1;
      display: flex;
      position: relative;
      min-height: 0;
    }
    .pane {
      flex: none;
      display: flex;
      flex-direction: column;
      min-height: 0;
      max-width: 100%;
      background: var(--surface);
    }
    #steps-pane { width: clamp(240px, 20vw, 310px); border-right: 1px solid var(--border); }
    #details-pane { width: clamp(326px, 26vw, 400px); border-left: 1px solid var(--border); }
    #backdrop {
      position: absolute;
      inset: 0;
      z-index: 1;
      background: rgba(0, 0, 0, 0.34);
    }
    .pane-head {
      min-height: 41px;
      padding: 0 10px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-shrink: 0;
    }
    .tab-row { display: flex; gap: 4px; align-items: center; flex-wrap: wrap; }
    .tab-btn {
      border: 0;
      border-bottom: 1px solid transparent;
      border-radius: 0;
      padding: 10px 8px;
      font-size: 13px;
    }
    .tab-btn.active { background: transparent; border-bottom-color: var(--indicator); }
    .search-box {
      padding: 9px 12px;
      border-bottom: 1px solid var(--border);
    }
    .search-box input {
      width: 100%;
      padding: 6px 9px;
      border-radius: var(--radius);
      border: 1px solid var(--border-strong);
      background: var(--bg);
      color: var(--text-strong);
      font: inherit;
    }
    .search-box input::placeholder { color: var(--muted); }
    .scroll-area { flex: 1; min-height: 0; overflow: auto; padding: 10px; }

    /* Step rows */
    .step-item {
      width: 100%;
      align-items: stretch;
      text-align: left;
      padding: 9px 10px;
      margin-bottom: 2px;
      flex-direction: column;
      white-space: normal;
      overflow-wrap: anywhere;
      gap: 3px;
    }
    .step-item.selected { background: var(--selected); box-shadow: inset 2px 0 var(--indicator); }
    .step-item.error .step-act { color: var(--err); }
    .step-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-family: var(--mono); }
    .step-act { color: var(--muted); }
    .step-item.selected:not(.error) .step-act { color: var(--text-strong); }
    .step-dur { flex: none; color: var(--muted); }
    .step-title { font-size: 13px; font-weight: 400; color: var(--text); }
    .code-tools { display: flex; gap: 5px; margin-bottom: 8px; flex-wrap: wrap; }
    #cf-copy { margin-left: auto; }
    /* Center stage */
    .stage-pane {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      container-type: inline-size;
    }
    .stage-pane .pane-head { background: var(--surface); }
    .stage-pane .tab-row { flex: none; }
    #stage-url { min-width: 0; color: var(--muted); font: 12px/1.5 var(--mono); }
    .stage-body { flex: 1; overflow: auto; padding: 16px; }
    .frame-wrap {
      max-width: 1440px;
      margin-inline: auto;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
      background: var(--surface);
    }
    .split-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
      align-items: start;
    }
    .split-grid .frame-wrap { width: 100%; max-width: none; }
    .frame-caption {
      font-size: 13px;
      font-weight: 500;
      padding: 8px 12px;
      border-bottom: 1px solid var(--border);
      overflow-wrap: anywhere;
    }
    .frame-img-box { position: relative; line-height: 0; }
    .frame-img-box img { width: 100%; height: auto; display: block; }
    .overlay-svg {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      opacity: 0.85;
    }
    .empty-stage { color: var(--muted); text-align: center; padding: 36px 14px; }
    @container (max-width: 660px) {
      .split-grid { grid-template-columns: minmax(0, 1fr); }
      .stage-body { padding: 10px; }
    }
    @container (max-width: 460px) {
      .stage-pane .pane-head { flex-wrap: wrap; gap: 0; }
      .stage-pane .tab-row { flex: 1 0 100%; }
      .stage-pane .tab-btn { flex: 1; }
      #stage-url { width: 100%; padding: 4px; }
    }
    /* Inspector */
    #btn-scope-toggle { align-self: flex-start; margin: 8px 10px 0; border-color: var(--border-strong); }
    .kv { margin-bottom: 12px; }
    .kv-label { font-size: 12px; font-weight: 500; color: var(--muted); margin-bottom: 4px; }
    summary { cursor: pointer; }
    .kv-val {
      font: 12px/1.45 var(--mono);
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 6px 8px;
      word-break: break-all;
      white-space: pre-wrap;
      color: var(--text);
    }
    .net-card, .log-card {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 7px 9px;
      margin-bottom: 6px;
      font: 12px/1.5 var(--mono);
      overflow-wrap: anywhere;
    }
    .kv-val.err, .log-card.err { border-color: color-mix(in srgb, var(--err) 28%, transparent); background: var(--err-soft); }
    .log-level { color: var(--muted); font-weight: 500; margin-bottom: 3px; }
    .kv-val.err, .log-card.err .log-level { color: var(--err); }
    .net-card summary { cursor: pointer; list-style: none; display: flex; justify-content: space-between; gap: 6px; }
    .net-url { word-break: break-all; margin-top: 3px; }
    pre.code-block {
      margin: 0;
      padding: 10px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      font: 12px/1.5 var(--mono);
      color: var(--text);
      overflow-x: auto;
      white-space: pre;
    }
    @media (max-width: 1080px) {
      #details-pane { position: absolute; inset: 0 0 0 auto; z-index: 2; width: 370px; }
    }
    @media (max-width: 720px) {
      #steps-pane { position: absolute; inset: 0 auto 0 0; z-index: 2; width: 340px; }
      .meta, .actions button span, .toolbar button span { display: none; }
      header, .toolbar { padding: 5px 8px; gap: 4px; }
      .brand { gap: 5px; }
      .actions { margin: 0; gap: 0; }
      .toolbar button, .actions button { padding: 0 6px; min-width: 32px; }
      .panels, .nav { gap: 2px; }
      .nav { font-size: 12px; }
      #hdr-status { padding-inline: 5px; }
      .pane-head { padding-inline: 6px; }
      .tab-btn { padding-inline: 6px; }
    }
    @media (max-height: 420px) {
      .thumb img, .thumb .no-shot { height: 32px; }
      .filmstrip { padding-block: 5px; }
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <svg class="mark" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="1" y="1" width="22" height="22" rx="5" fill="#e3e3e3" stroke="var(--border-strong)"/>
        <path d="m5 8 4 4-4 4m6 0h6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
        <path d="M16 3q0 5 5 5-5 0-5 5 0-5-5-5 5 0 5-5Z" fill="currentColor"/>
      </svg>
      <span class="title" id="hdr-title"></span>
    </div>
    <div class="meta">
      <span id="hdr-steps"></span>
      <span id="hdr-dur"></span>
      <span id="hdr-net"></span>
    </div>
    <button id="hdr-status"></button>
    <div class="actions">
      <button id="btn-export-json"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5"/></svg><span></span></button>
      <button id="btn-lang">EN</button>
      <button id="btn-theme" class="icon-btn"></button>
    </div>
  </header>
  <div class="toolbar">
    <div class="panels">
      <button id="toggle-steps" aria-controls="steps-pane"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></svg><span></span></button>
      <button id="toggle-strip" aria-controls="filmstrip"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18M9 4v5m6-5v5"/></svg><span></span></button>
    </div>
    <div class="nav">
      <button id="step-prev" class="icon-btn"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg></button>
      <span aria-live="polite" id="step-position"></span>
      <button id="step-next" class="icon-btn"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button>
    </div>
    <button id="toggle-details" aria-controls="details-pane"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M15 4v16"/></svg><span></span></button>
  </div>
  <div class="filmstrip" id="filmstrip"></div>

  <div class="workspace">
    <div id="backdrop" hidden></div>
    <!-- Left: Steps & Codegen -->
    <div class="pane" id="steps-pane">
      <div class="pane-head">
        <div class="tab-row">
          <button class="tab-btn active" id="ltab-steps"></button>
          <button class="tab-btn" id="ltab-code"></button>
        </div>
      </div>
      <div class="search-box" id="step-filter-wrap">
        <input id="step-filter" type="search" />
      </div>
      <div class="scroll-area" id="left-body"></div>
    </div>

    <!-- Center: Viewport Before / After / Split -->
    <div class="stage-pane">
      <div class="pane-head">
        <div class="tab-row">
          <button class="tab-btn" id="vmode-before"></button>
          <button class="tab-btn active" id="vmode-after"></button>
          <button class="tab-btn" id="vmode-split"></button>
        </div>
        <span id="stage-url"></span>
      </div>
      <div class="stage-body" id="stage-body"></div>
    </div>

    <!-- Right: Call / Network / Console -->
    <div class="pane" id="details-pane">
      <div class="pane-head">
        <div class="tab-row">
          <button class="tab-btn active" id="rtab-call"></button>
          <button class="tab-btn" id="rtab-net"></button>
          <button class="tab-btn" id="rtab-console"></button>
        </div>
      </div>
      <button id="btn-scope-toggle"></button>
      <div class="scroll-area" id="right-body"></div>
    </div>
  </div>

  <script id="bp-trace-data" type="application/json">${safeJson}</script>
  <script>
    (() => {
      const TRACE = JSON.parse(document.getElementById('bp-trace-data').textContent);
      const I18N = {
        zh: {
          stepsCount: (n) => n + ' 步',
          netCount: (n) => n + ' 请求',
          okStatus: '全部通过',
          errStatus: (n) => n + ' 处异常',
          exportJson: '导出 JSON',
          themeDark: '切换至深色',
          themeLight: '切换至浅色',
          steps: '步骤',
          strip: '底片',
          details: '详情',
          prev: '上一步',
          next: '下一步',
          copyFailed: '请手动复制',
          stepsTab: '操作步骤',
          codeTab: '生成代码',
          filterPh: '筛选步骤 / 定位器…',
          before: '动作前',
          after: '动作后',
          split: '前后对比',
          noShot: '无截图',
          noSteps: '暂无记录的操作步骤',
          callTab: '步骤详情',
          netTab: '网络',
          consoleTab: '控制台',
          scopeStep: '仅当前步',
          scopeAll: '全部记录',
          copy: '复制代码',
          copied: '已复制',
          lblAction: '动作',
          lblTarget: '目标定位器',
          lblValue: '输入 / 参数',
          lblTiming: '耗时与坐标',
          lblUrl: '页面地址',
          lblError: '错误详情',
          lblDom: '页面结构摘要',
          lblReqBody: '请求体',
          lblResPreview: '响应预览',
          noNet: '当前范围无网络请求',
          noLogs: '当前范围无控制台日志',
        },
        en: {
          stepsCount: (n) => n + ' steps',
          netCount: (n) => n + ' reqs',
          okStatus: 'PASSED',
          errStatus: (n) => n + ' errors',
          exportJson: 'Export JSON',
          themeDark: 'Switch to dark theme',
          themeLight: 'Switch to light theme',
          steps: 'Steps',
          strip: 'Filmstrip',
          details: 'Inspector',
          prev: 'Previous step',
          next: 'Next step',
          copyFailed: 'Copy manually',
          stepsTab: 'Actions',
          codeTab: 'Codegen',
          filterPh: 'Filter actions or locators…',
          before: 'Before',
          after: 'After',
          split: 'Compare',
          noShot: 'No screenshot',
          noSteps: 'No recorded trace steps.',
          callTab: 'Call',
          netTab: 'Network',
          consoleTab: 'Console',
          scopeStep: 'This Step',
          scopeAll: 'All Steps',
          copy: 'Copy Code',
          copied: 'Copied!',
          lblAction: 'Action',
          lblTarget: 'Locator',
          lblValue: 'Value / Key',
          lblTiming: 'Duration & Coordinates',
          lblUrl: 'URL',
          lblError: 'Error',
          lblDom: 'DOM / AX Summary',
          lblReqBody: 'Request Body',
          lblResPreview: 'Response Preview',
          noNet: 'No network requests in this scope.',
          noLogs: 'No console messages in this scope.',
        }
      };

      function prettyPayload(raw) {
        if (!raw) return '';
        try {
          return JSON.stringify(JSON.parse(raw), null, 2);
        } catch {
          return String(raw);
        }
      }

      let lang = 'zh';
      let theme = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
      const firstFailedAction = TRACE.steps.findIndex((step) => step.status === 'error');
      let selectedIdx = firstFailedAction >= 0 ? firstFailedAction : TRACE.steps.length ? 0 : -1;
      let leftTab = 'steps';
      let codeFmt = 'playwright';
      let viewMode = 'after';
      let rightTab = 'call';
      let stepScoped = true;
      let filterText = '';

      const $ = (id) => document.getElementById(id);
      const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

      function label(id, text) {
        const el = $(id);
        el.title = text;
        el.setAttribute('aria-label', text);
        const span = el.querySelector('span');
        if (span) span.textContent = text;
      }

      const compact = matchMedia('(max-width: 720px)');
      const narrow = matchMedia('(max-width: 1080px)');
      const short = matchMedia('(max-height: 580px)');
      const panes = { steps: $('steps-pane'), details: $('details-pane'), strip: $('filmstrip') };

      function drawer() {
        if (compact.matches && !panes.steps.hidden) return 'steps';
        if (narrow.matches && !panes.details.hidden) return 'details';
        return null;
      }

      function updatePanels() {
        for (const [key, pane] of Object.entries(panes)) {
          const btn = $('toggle-' + key);
          btn.classList.toggle('active', !pane.hidden);
          btn.setAttribute('aria-expanded', String(!pane.hidden));
        }
        const open = drawer();
        $('backdrop').hidden = !open;
        document.querySelector('.stage-pane').inert = Boolean(open);
        panes.steps.inert = open === 'details';
        revealSelection();
      }

      function togglePanel(key, show = panes[key].hidden) {
        panes[key].hidden = !show;
        if (compact.matches && show && key !== 'strip') {
          panes[key === 'steps' ? 'details' : 'steps'].hidden = true;
        }
        updatePanels();
        if (show && drawer() === key) panes[key].querySelector('button.active').focus();
        if (!show) $('toggle-' + key).focus();
      }

      function closeDrawer() {
        const key = drawer();
        if (key) togglePanel(key, false);
      }

      function adaptStrip() {
        panes.strip.hidden = compact.matches || short.matches || !TRACE.steps.length;
        updatePanels();
      }

      function adaptPanels() {
        panes.steps.hidden = compact.matches;
        panes.details.hidden = narrow.matches;
        adaptStrip();
      }
      for (const key of Object.keys(panes)) $('toggle-' + key).onclick = () => togglePanel(key);
      $('toggle-strip').disabled = !TRACE.steps.length;
      $('backdrop').onclick = closeDrawer;
      compact.addEventListener('change', adaptPanels);
      narrow.addEventListener('change', adaptPanels);
      short.addEventListener('change', adaptStrip);

      function renderOverlaySvg(step) {
        if (!step || (!step.point && !step.box)) return '';
        const vw = (step.viewport && step.viewport.width) || (TRACE.viewport && TRACE.viewport.width) || 1280;
        const vh = (step.viewport && step.viewport.height) || (TRACE.viewport && TRACE.viewport.height) || 720;
        let shapes = '';
        if (step.box && step.box.width > 0 && step.box.height > 0) {
          shapes += '<rect x="' + step.box.x + '" y="' + step.box.y + '" width="' + step.box.width + '" height="' + step.box.height + '" rx="2" vector-effect="non-scaling-stroke"/>';
        }
        if (step.point) {
          shapes += '<circle cx="' + step.point.x + '" cy="' + step.point.y + '" r="14" vector-effect="non-scaling-stroke"/>';
          shapes += '<circle cx="' + step.point.x + '" cy="' + step.point.y + '" r="4.5" fill="#333" vector-effect="non-scaling-stroke"/>';
        }
        // A contrasting pair of strokes stays visible on both white and black screenshots.
        return '<svg class="overlay-svg" viewBox="0 0 ' + vw + ' ' + vh + '" preserveAspectRatio="none" aria-hidden="true" fill="none" stroke="#333" stroke-width="2.6">' +
          '<g id="trace-target">' + shapes + '</g><use href="#trace-target" stroke="#eee" stroke-width="1"/></svg>';
      }

      function renderFrameCard(label, src, stepForOverlay) {
        const t = I18N[lang];
        if (!src) {
          return '<div class="frame-wrap"><div class="frame-caption">' + esc(label) + '</div><div class="empty-stage">' + esc(t.noShot) + '</div></div>';
        }
        return '<div class="frame-wrap"><div class="frame-caption">' + esc(label) + '</div><div class="frame-img-box"><img src="' + esc(src) + '" alt="' + esc(label) + '"/>' + (stepForOverlay ? renderOverlaySvg(stepForOverlay) : '') + '</div></div>';
      }

      function renderAll() {
        const t = I18N[lang];
        document.documentElement.dataset.theme = theme;
        document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';

        $('hdr-title').textContent = TRACE.title || 'BrowserPilot Trace';
        $('hdr-title').title = $('hdr-title').textContent;
        $('hdr-steps').textContent = t.stepsCount(TRACE.steps.length);
        $('hdr-dur').textContent = (TRACE.durationMs / 1000).toFixed(2) + 's';
        $('hdr-net').textContent = t.netCount(TRACE.totalNetworkRequests || 0);
        const failedSteps = TRACE.steps.filter((s) => s.status === 'error').length;
        const errTotal = failedSteps + (TRACE.totalErrors || 0);
        $('hdr-status').textContent = errTotal > 0 ? t.errStatus(errTotal) : t.okStatus;
        $('hdr-status').className = errTotal > 0 ? 'err' : 'ok';
        $('hdr-status').disabled = errTotal === 0;

        label('btn-export-json', t.exportJson);
        $('btn-lang').textContent = lang === 'zh' ? 'EN' : '中文';
        label('btn-theme', theme === 'dark' ? t.themeLight : t.themeDark);
        $('btn-theme').innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="' +
          (theme === 'dark' ? 'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M5 19l1.5-1.5M17.5 6.5 19 5' :
          'M20 14A9 9 0 0 1 10 3a9 9 0 1 0 10 11Z') + '"/></svg>';
        for (const key of Object.keys(panes)) label('toggle-' + key, t[key]);
        label('step-prev', t.prev);
        label('step-next', t.next);
        $('step-prev').disabled = selectedIdx <= 0;
        $('step-next').disabled = selectedIdx >= TRACE.steps.length - 1;
        $('step-position').textContent = (selectedIdx + 1) + ' / ' + TRACE.steps.length;
        $('step-position').classList.toggle('err', TRACE.steps[selectedIdx]?.status === 'error');

        $('ltab-steps').textContent = t.stepsTab;
        $('ltab-code').textContent = t.codeTab;
        $('ltab-steps').classList.toggle('active', leftTab === 'steps');
        $('ltab-code').classList.toggle('active', leftTab === 'code');
        $('step-filter-wrap').style.display = leftTab === 'steps' ? 'block' : 'none';
        $('step-filter').placeholder = t.filterPh;
        $('step-filter').setAttribute('aria-label', t.filterPh);

        $('vmode-before').textContent = t.before;
        $('vmode-after').textContent = t.after;
        $('vmode-split').textContent = t.split;
        $('vmode-before').classList.toggle('active', viewMode === 'before');
        $('vmode-after').classList.toggle('active', viewMode === 'after');
        $('vmode-split').classList.toggle('active', viewMode === 'split');

        const step = TRACE.steps[selectedIdx] || null;
        const netCount = step && stepScoped ? step.networkEntries.length : TRACE.steps.reduce((a, s) => a + s.networkEntries.length, 0);
        const logCount = step && stepScoped ? step.consoleEntries.length : TRACE.steps.reduce((a, s) => a + s.consoleEntries.length, 0);

        $('rtab-call').textContent = t.callTab;
        $('rtab-net').textContent = t.netTab + ' (' + netCount + ')';
        $('rtab-console').textContent = t.consoleTab + ' (' + logCount + ')';
        $('rtab-call').classList.toggle('active', rightTab === 'call');
        $('rtab-net').classList.toggle('active', rightTab === 'net');
        $('rtab-console').classList.toggle('active', rightTab === 'console');
        $('btn-scope-toggle').hidden = rightTab === 'call';
        $('btn-scope-toggle').textContent = stepScoped ? t.scopeStep : t.scopeAll;
        $('btn-scope-toggle').classList.toggle('active', !stepScoped);
        document.querySelectorAll('.tab-btn').forEach(el => el.setAttribute('aria-pressed', String(el.classList.contains('active'))));

        // Build thumbnails only once, even for a trace with large screenshots.
        const strip = panes.strip;
        if (!strip.childElementCount) {
          strip.innerHTML = TRACE.steps.map((s, idx) => {
            const shot = s.afterScreenshot || s.beforeScreenshot;
            const rel = '+' + ((s.startedAt - TRACE.startedAt) / 1000).toFixed(2) + 's';
            return '<button class="thumb ' + (s.status === 'error' ? 'failed' : '') + '" data-idx="' + idx + '" title="' + esc(s.title) + '">' +
              (shot ? '<img src="' + esc(shot) + '" loading="lazy" alt=""/>' : '<span class="no-shot">—</span>') +
              '<span class="thumb-foot"><span>' + (s.status === 'error' ? '✕ ' : '') + '#' + (idx + 1) + ' ' + esc(s.action) + '</span><span>' + rel + '</span></span></button>';
          }).join('');
          strip.onclick = event => {
            const thumb = event.target.closest('.thumb');
            if (thumb) selectStep(Number(thumb.dataset.idx));
          };
        }
        Array.from(strip.children).forEach((thumb, idx) => {
          thumb.classList.toggle('selected', idx === selectedIdx);
          thumb.setAttribute('aria-pressed', String(idx === selectedIdx));
        });

        // Left body
        const leftBody = $('left-body');
        if (leftTab === 'steps') {
          const q = filterText.trim().toLowerCase();
          const filtered = TRACE.steps.map((s, idx) => ({ s, idx })).filter(({ s }) =>
            !q || s.title.toLowerCase().includes(q) || s.action.toLowerCase().includes(q) || (s.target || '').toLowerCase().includes(q)
          );
          if (!filtered.length) {
            leftBody.innerHTML = '<div class="empty-stage">' + esc(t.noSteps) + '</div>';
          } else {
            leftBody.innerHTML = filtered.map(({ s, idx }) =>
              '<button class="step-item ' + (idx === selectedIdx ? 'selected ' : '') + (s.status === 'error' ? 'error' : '') +
              '" aria-pressed="' + (idx === selectedIdx) + '" data-idx="' + idx + '">' +
              '<span class="step-top"><span class="step-act">' + (s.status === 'error' ? '✕ ' : '') + '#' + (idx + 1) + ' · ' + esc(s.action) + '</span><span class="step-dur">' + esc(s.durationMs) + ' ms</span></span>' +
              '<span class="step-title">' + esc(s.title) + '</span></button>'
            ).join('');
          }
        } else {
          const code = codeFmt === 'playwright' ? (TRACE.playwrightScript || '') : (TRACE.execScript || '');
          leftBody.innerHTML =
            '<div class="code-tools">' +
            '<button id="cf-pw" class="' + (codeFmt === 'playwright' ? 'active' : '') + '">Playwright TS</button>' +
            '<button id="cf-bp" class="' + (codeFmt === 'browserpilot' ? 'active' : '') + '">BrowserPilot JS</button>' +
            '<button id="cf-copy">' + esc(t.copy) + '</button></div>' +
            '<pre class="code-block">' + esc(code) + '</pre>';
          $('cf-pw').onclick = () => { codeFmt = 'playwright'; renderAll(); };
          $('cf-bp').onclick = () => { codeFmt = 'browserpilot'; renderAll(); };
          $('cf-copy').onclick = async (ev) => {
            const button = ev.currentTarget;
            try {
              await navigator.clipboard.writeText(code);
              button.textContent = t.copied;
            } catch {
              button.textContent = t.copyFailed;
              window.getSelection()?.selectAllChildren(leftBody.querySelector('.code-block'));
            }
            setTimeout(() => { button.textContent = t.copy; }, 1400);
          };
        }

        // Center stage
        const stageBody = $('stage-body');
        $('stage-url').textContent = step ? (step.urlAfter || step.urlBefore || '') : (TRACE.finalUrl || TRACE.initialUrl || '');
        $('stage-url').title = $('stage-url').textContent;
        if (!step) {
          stageBody.innerHTML = '<div class="empty-stage">' + esc(t.noSteps) + '</div>';
        } else if (viewMode === 'before') {
          stageBody.innerHTML = renderFrameCard(t.before + ' — ' + step.title, step.beforeScreenshot || step.afterScreenshot, step);
        } else if (viewMode === 'after') {
          const hasAfter = Boolean(step.afterScreenshot);
          stageBody.innerHTML = renderFrameCard(t.after + ' — ' + step.title, step.afterScreenshot || step.beforeScreenshot, hasAfter ? null : step);
        } else {
          stageBody.innerHTML = '<div class="split-grid">' +
            renderFrameCard(t.before, step.beforeScreenshot, step) +
            renderFrameCard(t.after, step.afterScreenshot, null) +
            '</div>';
        }

        // Right inspector
        const rightBody = $('right-body');
        if (!step && rightTab === 'call') {
          rightBody.innerHTML = '<div class="empty-stage">' + esc(t.noSteps) + '</div>';
        } else if (rightTab === 'call' && step) {
          let html = '';
          if (step.error) {
            const [message, ...stack] = step.error.split('\\n');
            html += '<div class="kv"><div class="kv-label">' + esc(t.lblError) + '</div><div class="kv-val err">' + esc(message) + '</div>';
            if (stack.length) {
              html += '<details><summary>' + (lang === 'zh' ? '错误详情' : 'Error details') +
                '</summary><div class="kv-val">' + esc(stack.join('\\n')) + '</div></details>';
            }
            html += '</div>';
          }
          html += '<div class="kv"><div class="kv-label">' + esc(t.lblAction) + '</div><div class="kv-val">' + esc(step.action) + ' (#' + (step.index + 1) + ')</div></div>';
          if (step.target) {
            html += '<div class="kv"><div class="kv-label">' + esc(t.lblTarget) + '</div><div class="kv-val">' + esc(step.target) + '</div></div>';
          }
          if (step.value !== undefined || step.key) {
            html += '<div class="kv"><div class="kv-label">' + esc(t.lblValue) + '</div><div class="kv-val">' + esc(step.value ?? step.key ?? '') + '</div></div>';
          }
          const coordText = step.point ? ' @ (' + Math.round(step.point.x) + ', ' + Math.round(step.point.y) + ')' : '';
          html += '<div class="kv"><div class="kv-label">' + esc(t.lblTiming) + '</div><div class="kv-val">' + step.durationMs + 'ms' + esc(coordText) + '</div></div>';
          const urlInfo = step.urlBefore === step.urlAfter ? step.urlAfter : (step.urlBefore + ' -> ' + step.urlAfter);
          html += '<div class="kv"><div class="kv-label">' + esc(t.lblUrl) + '</div><div class="kv-val">' + esc(urlInfo) + '</div></div>';
          if (step.domSummary) {
            html += '<div class="kv"><div class="kv-label">' + esc(t.lblDom) + '</div><div class="kv-val">' + esc(step.domSummary) + '</div></div>';
          }
          rightBody.innerHTML = html;
        } else if (rightTab === 'net') {
          const items = step && stepScoped ? step.networkEntries : TRACE.steps.flatMap((s) => s.networkEntries);
          if (!items.length) {
            rightBody.innerHTML = '<div class="empty-stage">' + esc(t.noNet) + '</div>';
          } else {
            rightBody.innerHTML = items.map((n) => {
              const bad = n.failed || (n.status && n.status >= 400);
              const statusTxt = n.status ? String(n.status) : (n.errorText || 'PENDING');
              const durTxt = n.timing && n.timing.totalMs !== undefined ? Math.round(n.timing.totalMs) + 'ms' : '';
              let details = '';
              if (n.requestPostData) details += '<div class="kv-label" style="margin-top:6px">' + esc(t.lblReqBody) + '</div><div class="kv-val">' + esc(prettyPayload(n.requestPostData.slice(0, 2000))) + '</div>';
              if (n.responseBodyPreview) details += '<div class="kv-label" style="margin-top:6px">' + esc(t.lblResPreview) + '</div><div class="kv-val">' + esc(prettyPayload(n.responseBodyPreview)) + '</div>';
              return '<details class="net-card"><summary><span style="color:' + (bad ? 'var(--err)' : 'var(--text-strong)') + ';font-weight:500">' + esc(n.method) + ' ' + esc(statusTxt) + '</span><span style="color:var(--muted)">' + esc(durTxt) + '</span></summary><div class="net-url">' + esc(n.url) + '</div>' + details + '</details>';
            }).join('');
          }
        } else {
          const logs = step && stepScoped ? step.consoleEntries : TRACE.steps.flatMap((s) => s.consoleEntries);
          if (!logs.length) {
            rightBody.innerHTML = '<div class="empty-stage">' + esc(t.noLogs) + '</div>';
          } else {
            rightBody.innerHTML = logs.map((l) => {
              const isErr = l.level === 'error' || l.level === 'exception' || l.level === 'assert';
              return '<div class="log-card' + (isErr ? ' err' : '') + '"><div class="log-level">[' + esc(l.level) + ']</div>' + esc(l.text) + '</div>';
            }).join('');
          }
        }
      }

      function revealSelection() {
        for (const selector of ['.step-item.selected', '.thumb.selected']) {
          document.querySelector(selector)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      }
      function selectStep(index) {
        const focusStep = document.activeElement?.classList.contains('step-item');
        selectedIdx = index;
        renderAll();
        if (focusStep) document.querySelector('.step-item.selected')?.focus();
        revealSelection();
        $('stage-body').scrollTop = 0;
        $('right-body').scrollTop = 0;
      }
      $('step-prev').onclick = () => selectStep(selectedIdx - 1);
      $('step-next').onclick = () => selectStep(selectedIdx + 1);
      $('left-body').onclick = event => {
        const step = event.target.closest('.step-item');
        if (!step) return;
        selectStep(Number(step.dataset.idx));
        closeDrawer();
      };
      $('hdr-status').onclick = () => {
        const errStepIdx = firstFailedAction >= 0 ? firstFailedAction :
          TRACE.steps.findIndex((s) => s.consoleEntries.some((c) => ['error', 'exception', 'assert'].includes(c.level)));
        if (errStepIdx >= 0) {
          leftTab = 'steps';
          filterText = '';
          $('step-filter').value = '';
          rightTab = firstFailedAction >= 0 ? 'call' : 'console';
          stepScoped = true;
          selectStep(errStepIdx);
          togglePanel('details', true);
        }
      };
      $('btn-lang').onclick = () => { lang = lang === 'zh' ? 'en' : 'zh'; renderAll(); };
      $('btn-theme').onclick = () => { theme = theme === 'dark' ? 'light' : 'dark'; renderAll(); };
      $('btn-export-json').onclick = () => {
        const blob = new Blob([JSON.stringify(TRACE, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'browserpilot-trace-' + TRACE.startedAt + '.json';
        a.click();
      };
      $('ltab-steps').onclick = () => { leftTab = 'steps'; renderAll(); };
      $('ltab-code').onclick = () => { leftTab = 'code'; renderAll(); };
      $('step-filter').oninput = (e) => { filterText = e.target.value; renderAll(); };
      $('vmode-before').onclick = () => { viewMode = 'before'; renderAll(); };
      $('vmode-after').onclick = () => { viewMode = 'after'; renderAll(); };
      $('vmode-split').onclick = () => { viewMode = 'split'; renderAll(); };
      $('rtab-call').onclick = () => { rightTab = 'call'; renderAll(); };
      $('rtab-net').onclick = () => { rightTab = 'net'; renderAll(); };
      $('rtab-console').onclick = () => { rightTab = 'console'; renderAll(); };
      $('btn-scope-toggle').onclick = () => { stepScoped = !stepScoped; renderAll(); };

      window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && drawer()) {
          e.preventDefault();
          closeDrawer();
          return;
        }
        if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
        if ((e.key === 'ArrowRight' || e.key === 'ArrowDown') && selectedIdx < TRACE.steps.length - 1) {
          e.preventDefault();
          selectStep(selectedIdx + 1);
        } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowUp') && selectedIdx > 0) {
          e.preventDefault();
          selectStep(selectedIdx - 1);
        }
      });

      renderAll();
      adaptPanels();
    })();
  </script>
</body>
</html>`
}
