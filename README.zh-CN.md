<div align="center">
  <img src="./docs/assets/logo.png" width="76" height="76" alt="BrowserPilot logo" />

  <h1>BrowserPilot</h1>

  <p><strong>零点击、100% 纯 CDP 驱动的 Chrome 扩展、MCP Server 与 CLI，专为 AI Agent 打造。</strong><br/>
  直接控制、检查、录制并调试你正在登录使用的真实 Chrome 浏览器——零 Playwright/Puppeteer 依赖、零云端中转、随时一键人工接管。</p>

  <p>
    <a href="https://chromewebstore.google.com/detail/browserpilot/mpgcgmlcjjgbjbbpliclpebjhkjkaebj"><img src="https://img.shields.io/chrome-web-store/v/mpgcgmlcjjgbjbbpliclpebjhkjkaebj?label=Chrome%20Web%20Store&color=1a73e8" alt="Chrome Web Store" /></a>
    <a href="https://www.npmjs.com/package/browserpilot-cdp"><img src="https://img.shields.io/npm/v/browserpilot-cdp?color=3b6fb6" alt="npm version" /></a>
    <a href="https://github.com/xy-tuoren/browserpilot/actions/workflows/ci.yml"><img src="https://github.com/xy-tuoren/browserpilot/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22-4c9a2a.svg" alt="Node.js >= 22" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-52525b.svg" alt="License: MIT" /></a>
    <a href="./PRIVACY.md"><img src="https://img.shields.io/badge/Privacy-100%25%20Local-18181b.svg" alt="100% Local Privacy" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> · <strong>简体中文</strong> ·
    <a href="https://chromewebstore.google.com/detail/browserpilot/mpgcgmlcjjgbjbbpliclpebjhkjkaebj">Chrome 应用商店</a> ·
    <a href="#快速上手">快速上手</a> ·
    <a href="#为什么选择-browserpilot">核心对比</a> ·
    <a href="#cli-沙盒devtools-与-trace">CLI 与 Trace</a> ·
    <a href="./docs/zh-CN/agent-control.md">Agent 控制</a> ·
    <a href="./PRIVACY.md">隐私政策</a>
  </p>
</div>

<p align="center">
  <img src="./docs/assets/hero-showcase.png" width="100%" alt="BrowserPilot 控制真实 Chrome 标签页、边缘钢蓝光效、实时动作条与四标签极简侧边栏预览" />
</p>

---

## 核心亮点

- **零点击接管真实 Chrome（纯 CDP v1.3）** — 通过 Chrome Native Messaging 直接复用你当前已登录的浏览器、Cookie 和扩展，零 Playwright/Puppeteer 体积开销，无需逐页点图标授权，也不弹 `--autoConnect` 确认框。
- **专为 AI 省 Token 设计** — 默认 20 工具 `core` MCP 模式直降 **64.9%** Schema 开销（`--full` 展开全部 59 工具）；`snapshot -i --viewport` 穿透 Shadow DOM 与跨域 OOPIF iframe，实测节省 **78%–98.7%** 页面上下文 Token。
- **实时可视化控制与秒级接管** — 受控页面边缘亮起柔和钢蓝光效，底部悬浮 **AI 控制中** 实时动作条，配合极简四标签侧边栏（**对话 / 动态 / 快捷流 / 设置**）。随时点 **接管** 立刻交还页面控制权；无需任何 Agent 也可直接体验 **运行本地示例**。
- **100% 本地优先与内置安全护栏** — 全链路仅走本机 `127.0.0.1` / Native Messaging，零遥测（详见 [PRIVACY.md](./PRIVACY.md)）。默认对密码、Cookie 与 Bearer Token 脱敏，硬拦截全库清空命令，支持逐站点信任卡片与 Prompt Injection 边界包裹。

---

## 快速上手

需要 **Node.js 22+** 与 **Google Chrome**（支持 macOS / Windows / Linux，`setup` 终端提示与扩展界面自动跟随系统/浏览器语言）。

### 1. 一键安装 Chrome 扩展

前往 [**Chrome 应用商店安装 BrowserPilot →**](https://chromewebstore.google.com/detail/browserpilot/mpgcgmlcjjgbjbbpliclpebjhkjkaebj)（无需开启开发者模式）。

### 2. 安装 CLI 并自动完成本地配对

```bash
npm install -g browserpilot-cdp
browserpilot setup
browserpilot doctor --smoke
```

`setup` 会初始化本地守护进程配置并自动注册 Chrome Native Messaging（已内置官方商店扩展 ID `mpgcgmlcjjgbjbbpliclpebjhkjkaebj`，免填 Token 零配置直连），且绝不修改你的 AI 客户端配置。也可以直接打开侧边栏点击 **运行本地示例**，无需配置任何 Agent。可先用 `browserpilot setup --dry-run` 预览变更。

### 3. 接入你的 AI Agent

- **方式 A — Agent Skill + CLI（最省上下文 Token）**
  ```bash
  npx skills add xy-tuoren/browserpilot
  # 或运行 browserpilot skill --path 复制内置 Skill 目录到 .claude/skills/ 或 .agents/skills/
  ```
- **方式 B — MCP Server stdio 模式** *（默认 20 个低 Token 核心工具；加 `--caps=interaction` 开启可恢复批处理 `browser_batch`，加 `--full` 展开全部 59 工具）*
  ```json
  {
    "mcpServers": {
      "browserpilot": {
        "command": "browserpilot",
        "args": ["mcp", "--caps=interaction"]
      }
    }
  }
  ```
- **方式 C — Streamable HTTP MCP 或免扩展直连 CDP**
  ```bash
  browserpilot mcp --http --port 19889                 # 多客户端 HTTP MCP（Bearer Token 鉴权）
  browserpilot mcp --cdp http://127.0.0.1:9222         # 不装扩展直连 --remote-debugging-port Chrome
  ```

<details>
<summary><strong>备选：手动加载解压扩展、源码构建与多浏览器诊断命令</strong></summary>

- **手动加载最新本地扩展**：打开 `chrome://extensions`，开启 **开发者模式**，点击 **加载已解压的扩展程序**，选择 `~/.browserpilot/extension` *（macOS 按 `Cmd + Shift + G` 输入路径）*。

```bash
git clone https://github.com/xy-tuoren/browserpilot.git && cd browserpilot
pnpm install && pnpm build
node packages/server/dist/cli.js setup
browserpilot clients                                 # 查看已连接的浏览器与 Profile
browserpilot doctor --smoke --client <id>            # 指定浏览器冒烟验证（支持 --check / --json）
browserpilot setup --dry-run --show-token            # 手动配对时查看令牌（请勿公开泄露）
```

</details>

---

## 为什么选择 BrowserPilot？

| 能力 | Playwriter | Chrome DevTools MCP | Claude in Chrome | ChatGPT 扩展 | **BrowserPilot** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| 复用真实已登录 Chrome（Cookie / 登录态） | 是 | 是 | 是 | 是 | **是** |
| 零点击直接接管已打开标签页 | 否 | 否 | 部分 | 是 | **真正零点击** |
| 零 Playwright / Puppeteer 运行时依赖 | 否 | 否 | 是 | 是 | **100% 纯 CDP** |
| 低 Token 分级 MCP + Streamable HTTP | 部分 | 否 | 闭源 | 闭源 | **20 核心 / 59 全量 + HTTP** |
| 模糊找元素 + 视口/Shadow/OOPIF 快照 | 否 | 否 | 部分 | 否 | **中英双语 · 省 98.7% Token** |
| 实时动作条、四标签侧边栏与一键接管 | 否 | 否 | 部分 | 部分 | **钢蓝边光 + 秒级接管** |
| 录制 Codegen、回放、零依赖 GIF 与 HTML Trace | 否 | 否 | 仅 GIF | 否 | **完整闭环** |
| 本地 `/shortcut`、定时任务与站点记忆 | 否 | 否 | 部分 | 站点记忆 | **三合一 · 100% 本地** |
| 逐站点信任卡片、自动脱敏与三端 CI | 部分 | 部分 | 部分 | 部分 | **是（macOS/Linux/Win）** |

### 上下文开销、延迟与体积实测

| 指标 | 优化前 / 全量基线 | BrowserPilot 默认优化版 | 改善 |
| :--- | :---: | :---: | :---: |
| MCP 启动加载的 Schema（`tools/list`） | 59 工具（`--full`）：`35.9 KB`（约 9,194 tokens） | 20 核心工具：`12.6 KB`（约 3,231 tokens） | **-64.9% Token** |
| 核心交互延迟（真实 Chromium 实测） | `click`：`73.6ms`，`fill`：`40.5ms` | 单 RPC 融合 2-rAF：`click`：`54.1ms`，`fill`：`28.5ms` | **提速 26.5% / 29.6%** |
| 11,000+ DOM 节点企业级大表快照 | 全量 AXTree：`20,517` tokens | `snapshot -i --viewport`：`257` tokens（`scope` 仅 `53`） | **-98.7% Token** |
| 真实公网站点实测（`GitHub` / `Wikipedia` / `MDN`） | `10.8k` / `22.4k` / `6.0k` tokens | `snapshot -i --viewport`：`1.4k` / `1.7k` / `1.3k` tokens | **实测省 78%–92%** |
| 点击后观察页面变化所需调用次数 | `click` + `snapshot`（2 次调用） | `click --diff` / `returnDiff: true`（1 次调用） | **少 1 次调用** |
| npm 安装包解压体积（`browserpilot-cdp`） | `3.2 MB` | `~950 KB`（ESM 拆包 + 完整 `.d.ts` SDK） | **-70% 体积** |

*本地复测：`node scripts/agent-eval.mjs`、`node scripts/agent-recovery.mjs`，配对方法详见[基准测试指南](./benchmarks/README.md)。*

---

## CLI 沙盒、DevTools 与 Trace

<p align="center">
  <img src="./docs/assets/cli-devtools-showcase.png" width="100%" alt="BrowserPilot CLI 多步沙盒、DevTools 排障与单文件 HTML Trace 查看器展示" />
</p>

### 有状态纯 CDP 沙盒（`browserpilot exec`）

支持 stdin 传入多行脚本（`-`）、`evaluate(() => ...)` 直接传 JS 函数、静默后台开页不抢焦点，并一键导出单文件 HTML Trace：

```bash
browserpilot exec --tab 42 --trace ./replay.html - <<'JS'
const t = await tabs.open("http://localhost:3000", { background: true, noGroup: true });
const title = await evaluate(() => document.title, { tab: t });
await fill("#composer", "支持 ProseMirror / Slate 富文本的可信输入", { tab: t });
await scrollUntil('text="订单 #42"', { tab: t, maxScrolls: 15 });
await drag("#card-1", "#done-col", { tab: t });
await tabs.close(t);
return title;
JS
```

### 高频一行命令

```bash
browserpilot open https://example.com --background --no-group --json  # 静默后台打开并输出纯 JSON
browserpilot snapshot -i --viewport                                   # 视口交互快照（省 78%–98.7% Token）
browserpilot snapshot --scope "#modal" --frame "iframe#outer >> iframe#inner"
browserpilot click e3 --diff && browserpilot fill e4 "hello" --diff   # 可信交互并附带单轮页面 Diff
browserpilot console --level error --since-last                       # 去重后的增量控制台报错
browserpilot network --failed                                         # 失败请求详情（默认自动脱敏）
browserpilot styles "#submit-btn" && browserpilot react "#submit-btn" # 命中 CSS 级联与 React Fiber 源码位置
browserpilot codegen https://example.com --format batch -o flow.json  # 实时录制（Alt+Shift+点击插入断言）
browserpilot run flow.json --trace replay.html --open                 # 真实 Chrome 回放（CI 可加 --headless）
browserpilot ask "总结当前页面并检查控制台报错"                       # 零 API Key 调用本机 CLI Agent
```

---

## 架构概览

```text
AI Coding Agents (Claude Code / Cursor / Codex / Antigravity / 自定义 SDK)
        │   MCP stdio 或 Streamable HTTP (--http)  /  CLI (browserpilot)  /  TypeScript SDK
        ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  @browserpilot/server   本地鉴权守护进程 (127.0.0.1 + 256-bit Token)          │
│                         + 多浏览器/多 Profile 路由 (--browser / clients)      │
│                         + Chrome Native Messaging Host (com.browserpilot.*)  │
│  @browserpilot/core     100% 纯 CDP 引擎（可信输入、AXTree、全套 DevTools）   │
└──────────────────────────┬───────────────────────────────┬───────────────────┘
                           │ Native Messaging（首选，64MB） │ Direct CDP WS
                           │ 或本地鉴权 WebSocket（回退）    │ (--cdp <url>)
                           ▼                               ▼
┌─────────────────────────────────────────────┐   ┌────────────────────────────┐
│  @browserpilot/extension (Manifest V3)      │   │ Chrome / Chromium          │
│  • 零点击 chrome.debugger (CDP v1.3)         │   │ --remote-debugging-port    │
│  • 钢蓝边缘光效与底部实时动作条              │   └────────────────────────────┘
│  • 自动中英切换四标签极简侧边栏              │
│  • 实时录制 Codegen + 秒级人工接管           │
└─────────────────────────────────────────────┘
```

---

## 完整 MCP 工具矩阵（共 59 个工具）

默认 `browserpilot mcp` 暴露 **20 个低 Token 核心工具**（传 `--caps=interaction,extraction,devtools,context,media` 按需开启，传 `--full` 展开全部 59 个）：

<details>
<summary><strong>点击展开全部 6 个分组共 59 个 MCP 工具</strong></summary>

| 分组 | 工具列表 |
| :--- | :--- |
| **`core`（默认 — 20 个）** | `browser_status`, `browser_tabs`, `browser_open_tab`, `browser_select_tab`, `browser_close_tab`, `browser_navigate`, `browser_snapshot`（`interactiveOnly` / `wrapUntrusted` / `frame` / `scope` / `search`）, `browser_find`（中英双语模糊找元素，跨 DOM/Shadow/OOPIF）, `browser_screenshot`（`grid` / `zoom` / `clip`）, `browser_labeled_screenshot`, `browser_click`（`returnDiff`）, `browser_fill`（`returnDiff` + 富文本增强）, `browser_select_option`, `browser_press_key`, `browser_scroll`（`untilTarget` 虚拟滚动查找）, `browser_wait`, `browser_handoff`, `browser_console`, `browser_network`（默认脱敏）, `browser_exec`（代码沙盒 + `sandboxMode`） |
| **`interaction`（9 个）** | `browser_check`, `browser_fill_form`, `browser_type`, `browser_hover`, `browser_drag`（Pointer + HTML5 `DataTransfer` + 多点绘制）, `browser_touch`（`tap`/`swipe`）, `browser_upload_file`, `browser_handle_dialog`, `browser_batch` |
| **`extraction`（7 个）** | `browser_tabs_context`（多标签并发聚合 `read_all` + 标签组整理 `organize`/`group`/`ungroup`）, `browser_frames`, `browser_clean_html`, `browser_markdown`, `browser_inspect_element`, `browser_pinned`, `browser_evaluate` |
| **`devtools`（7 个）** | `browser_network_intercept`, `browser_styles`, `browser_react_info`, `browser_debugger`, `browser_live_edit`, `browser_performance`, `browser_cdp` |
| **`context`（11 个）** | `browser_history`, `browser_clipboard`, `browser_pdf`, `browser_init_script`, `browser_permissions`, `browser_emulate`, `browser_cookies`, `browser_storage`, `browser_shortcuts`（本地 `/shortcut` 快捷流）, `browser_schedule`（守护进程定时任务）, `browser_memory`（本地站点记忆） |
| **`media`（5 个）** | `browser_record`, `browser_gif`（零依赖步进 GIF 动图录制）, `browser_downloads`, `browser_action_recorder`, `browser_trace` |

</details>

---

## 安全、隐私与进阶文档

- **逐站点规则与随时接管**：在侧边栏 **设置** 中配置域名黑白名单、资料标签与确认模式（`BROWSERPILOT_APPROVAL_MODE=high-risk|strict`），随时暂停全局或单独接管某个标签页。
- **敏感信息默认脱敏**：HTML Trace 与 `browser_network` 详情默认自动对 `Authorization`、`Cookie`、`Set-Cookie`、`X-API-Key`、密码输入、Bearer Token 及 URL 敏感参数做 `<REDACTED>` 脱敏。
- **Prompt Injection 与受限沙盒护栏**：传 `--wrap-untrusted` 用 `<untrusted_page_content>` 包裹外部网页内容；传 `--restricted-sandbox` 在 `browser_exec` 中拦截 Node 系统模块；双层硬拦截 `Network.clearBrowserCookies` / `Network.clearBrowserCache`。
- **三端零报错 MV3 门禁**：macOS / Linux / Windows 三端 CI 自动校验真实 Chrome `chrome://extensions` 错误面板，`manifestErrors` / `runtimeErrors` / `runtimeWarnings` 全为 `0`。

### 进阶指南

- [Agent 批次控制、断点续跑与 SDK 指南](./docs/zh-CN/agent-control.md) — `operationId` 幂等回执、`--resume-from`、`--recover-fields`、`--cancel`、`browserpilot ask`、SDK 入口与本地恢复压测。
- [侧边栏快捷流、本地示例与录制回放指南](./docs/zh-CN/flows-and-recording.md) — 内置 3 笔订单 **运行本地示例**、逐步运行与接管、`codegen` / `run` 与无头 CI 回放。
- [隐私政策（PRIVACY.md）](./PRIVACY.md) — 本地优先数据处理与 Chrome 应用商店 Limited Use 声明。
- [基准测试指南](./benchmarks/README.md) · [更新日志](./CHANGELOG.md)

### Monorepo 包结构

- [`packages/protocol`](./packages/protocol) — 共享协议类型、JSON-RPC Schema、Native Messaging 64 MB 分片编解码、脱敏与风险分级。
- [`packages/core`](./packages/core) — 100% 纯 CDP 引擎（富文本/虚拟滚动/拖拽/Touch、AXTree、全套 DevTools、录屏、单文件 Trace 与沙盒）。
- [`packages/extension`](./packages/extension) — 零点击 Chrome MV3 扩展（自动中英适配、钢蓝边光、实时动作条、四标签极简侧边栏与录制）。
- [`packages/server`](./packages/server) — npm 包 `browserpilot-cdp`（多浏览器守护进程、Native Host 安装器、stdio/HTTP MCP、CLI 与 TypeScript SDK）。
- [`skills/browserpilot/SKILL.md`](./skills/browserpilot/SKILL.md) — 供 AI Agent 按需安装的标准化 Skill 文档。

## 开源协议

[MIT](./LICENSE)
