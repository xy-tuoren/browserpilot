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
- **精简页面上下文** — 默认 MCP 提供 22 个工具，按需用 `--full` 启用全部 60 个。可按视口、关键词、页面区域或 iframe 缩小快照。
- **[把 AI 操作存为快捷流](./docs/zh-CN/flows-and-recording.md)** — 选择 **快捷流 → 新建 → 让 AI 做一次**，或在对话完成后点 **存为快捷流**。核对步骤、选择每次要填写的内容，以后点击运行或输入 `/命令` 即可重放，无需再调用 AI。
- **实时可视化控制与秒级接管** — 受控页面边缘亮起柔和钢蓝光效，底部悬浮 **AI 控制中** 实时动作条，配合极简四标签侧边栏（**对话 / 任务 / 快捷流 / 设置**）。点 **接管** 可随时收回页面控制权。无需配置 Agent 也能体验 **快捷流 → 运行本地示例**。
- **本机连接与权限** — 扩展通过本地服务连接 Chrome。可按网站控制访问范围，针对敏感操作逐次确认。你选择的 Agent 可能向其模型提供商发送网页内容，详见[隐私说明](./PRIVACY.md)。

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

`setup` 配对商店版扩展并注册本地连接，无需手填令牌。`doctor --smoke` 会在临时标签页验证读取，随后关闭该页。没有安装 Agent 时，可在侧边栏打开 **快捷流 → 运行本地示例**。运行 `browserpilot setup --dry-run` 可提前预览变更。

**已有安装如何更新？** 运行 `npm install -g browserpilot-cdp@latest`，再用 `browserpilot setup --dry-run` 预览。使用本机解压版时执行 `browserpilot setup --unpacked`，使用商店版时执行 `browserpilot setup`。如果提示受控标签页仍在使用，请等任务完成并释放标签页后再执行一次。最后运行 `browserpilot doctor --check`。Chrome 商店版扩展由商店单独更新。

### 3. 接入你的 AI Agent

- **方式 A — Agent Skill + CLI（最省上下文 Token）**
  ```bash
  npx skills add xy-tuoren/browserpilot
  # 或运行 browserpilot skill --path 复制内置 Skill 目录到 .claude/skills/ 或 .agents/skills/
  ```
- **方式 B — MCP Server stdio 模式** *（默认 22 个低 Token 核心工具；加 `--caps=interaction` 开启可恢复批处理 `browser_batch`，加 `--full` 展开全部 60 工具）*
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
node packages/server/dist/cli.js setup --unpacked
browserpilot clients                                 # 查看已连接的浏览器与 Profile
browserpilot doctor --smoke --client <id>            # 指定浏览器冒烟验证（支持 --check / --json）
browserpilot setup --dry-run --show-token            # 手动配对时查看令牌（请勿公开泄露）
```

</details>

---

## 为什么选择 BrowserPilot？

| 想做什么 | 从哪里开始 | 怎么确认结果 |
| --- | --- | --- |
| 让 AI 处理已打开的网页 | 在 **对话** 里选好网页，编辑指令后发送 | 到 **任务** 查看进度，点 **回到对话** 看结果 |
| 回答 AI 的追问 | 在 **任务 → 继续回答** 回到原对话 | 逐题核对后发送。网页操作需要授权时，到原标签页单独确认 |
| 重复执行验证过的操作 | 在回复下方保存快捷流，或选 **快捷流 → ⋯ → 另存为模板** | 预览「上月末」等动态日期，选择每次要询问的内容，核对最后一步 |
| 修复失效的元素 | 在失败任务里选 **请 AI 排查** | 回到原网页核对建议，检查通过后另存副本 |
| 用脚本控制网页 | 先运行 `browserpilot snapshot -i --viewport --json` | 用相同的浏览器和标签页编号执行操作，再用 `wait` 核对结果 |
| 查看外部 Agent 的操作 | 在 CLI 或 MCP 执行期间打开 **任务** | 需要确认时前往原网页，遇到结果待核对时先检查页面 |

### 本地实测

| 测试项 | 全量输出 | 精简输出 | 减少量 |
| --- | --- | --- | --- |
| MCP 工具定义 | `--full` 返回 60 个工具，共 42,519 字节 | 默认返回 22 个工具，共 16,103 字节 | 62.1% |
| 11,000 多个 DOM 节点的表格 | 约 20,517 tokens | `snapshot -i --viewport` 约 242 tokens，指定局部范围约 53 tokens | 视口模式减少 98.8% |
| 点击后观察变化 | 先调用 `click`，再调用 `snapshot` | `click --diff` 或 `returnDiff: true` | 少 1 次工具调用 |

用 `node scripts/agent-eval.mjs` 可复测本地脚本场景。Token 数按 UTF-8 字节数除以 4 估算，结果随页面和视口变化。中断恢复测试使用 `node scripts/agent-recovery.mjs`，配对对照方法见[基准指南](./benchmarks/README.md)。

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
browserpilot snapshot -i --viewport --json                            # 查看当前视口并取得目标编号
browserpilot snapshot --scope "#modal" --frame "iframe#outer >> iframe#inner"
browserpilot find "核对订单" --frame "iframe#outer >> iframe#inner" --viewport --json
browserpilot wait --selector "#count" --exact-text "1" --json         # 精确核对数量，10 不会被当成 1
browserpilot handoff "选择导出格式" --choices '["CSV","PDF"]' --json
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

## 完整 MCP 工具矩阵（共 60 个工具）

默认 `browserpilot mcp` 暴露 **22 个低 Token 核心工具**（传 `--caps=interaction,extraction,devtools,context,media` 按需开启，传 `--full` 展开全部 60 个）：

<details>
<summary><strong>点击展开全部 6 个分组共 60 个 MCP 工具</strong></summary>

| 分组 | 工具列表 |
| :--- | :--- |
| **`core`（默认 — 22 个）** | `browser_status`, `browser_tabs`, `browser_open_tab`, `browser_select_tab`, `browser_close_tab`, `browser_navigate`, `browser_bookmarks`（原生 `chrome.bookmarks` 目录树/搜索/批量去重收藏，直连账号同步）, `browser_shortcuts`（本地 `/shortcut` 快捷流，支持侧边栏 AI 直接保存命名）, `browser_snapshot`（`interactiveOnly` / `wrapUntrusted` / `frame` / `scope` / `search`）, `browser_find`（中英双语模糊找元素，跨 DOM/Shadow/OOPIF）, `browser_screenshot`（`grid` / `zoom` / `clip`）, `browser_labeled_screenshot`, `browser_click`（`returnDiff`）, `browser_fill`（`returnDiff` + 富文本增强）, `browser_select_option`, `browser_press_key`, `browser_scroll`（`untilTarget` 虚拟滚动查找）, `browser_wait`, `browser_handoff`, `browser_console`, `browser_network`（默认脱敏）, `browser_exec`（代码沙盒 + `sandboxMode`） |
| **`interaction`（9 个）** | `browser_check`, `browser_fill_form`, `browser_type`, `browser_hover`, `browser_drag`（Pointer + HTML5 `DataTransfer` + 多点绘制）, `browser_touch`（`tap`/`swipe`）, `browser_upload_file`, `browser_handle_dialog`, `browser_batch` |
| **`extraction`（7 个）** | `browser_tabs_context`（多标签并发聚合 `read_all` + 标签组整理 `organize`/`group`/`ungroup`）, `browser_frames`, `browser_clean_html`, `browser_markdown`, `browser_inspect_element`, `browser_pinned`, `browser_evaluate` |
| **`devtools`（7 个）** | `browser_network_intercept`, `browser_styles`, `browser_react_info`, `browser_debugger`, `browser_live_edit`, `browser_performance`, `browser_cdp` |
| **`context`（10 个）** | `browser_history`, `browser_clipboard`, `browser_pdf`, `browser_init_script`, `browser_permissions`, `browser_emulate`, `browser_cookies`, `browser_storage`, `browser_schedule`（守护进程定时任务）, `browser_memory`（本地站点记忆） |
| **`media`（5 个）** | `browser_record`, `browser_gif`（零依赖步进 GIF 动图录制）, `browser_downloads`, `browser_action_recorder`, `browser_trace` |

</details>

---

## 安全、隐私与进阶文档

- **网站权限**　在侧边栏「设置」顶部切换「允许 AI 操作」，只影响当前域名。在「网站权限管理」中查看禁止、允许和信任名单。禁止规则优先，包括 `*.example.com` 这样的通配规则。允许列表为空时，所有未被禁止的网站都可操作。
- **操作确认**　新安装的扩展默认使用「高风险确认」，升级时保留已保存的选择。在「安全与权限」中也可以选择自动执行或严格确认。信任网站可跳过常规确认，移除后恢复全局设置。服务进程的 `BROWSERPILOT_APPROVAL_MODE`（`off`、`high-risk`、`strict`）优先于面板选择。
- **单次授权**　网页操作工具识别到付款、转账、下单或删除时，每次都要单独确认，即使选择自动执行或已信任该网站。识别依赖目标文字等线索，无法覆盖所有网站或任意脚本。请在操作前核对账号、金额和对象。
- **外观与偏好**　在「控制提示」中分别设置边缘光晕、AI 光标、目标高亮、文字提示和动画。全部关闭后，仍可暂停或接管。
- **[AI 标签页分组](./docs/zh-CN/agent-control.md#标签页分组)**　默认只将 AI 新开的标签页和弹窗按任务分组。追问和复验沿用同一对话或 `--session`，只要组内页面还开着，就会继续使用原组。在「设置 → 高级设置 → AI 标签页分组」中，可将「仅新建」改为「新建与接管」，让已有页在操作期间临时入组，也可选择「关闭」。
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
