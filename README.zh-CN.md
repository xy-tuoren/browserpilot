# BrowserPilot

> **零点击、100% 纯 CDP 驱动的 Chrome 扩展、MCP Server 与 CLI 工具，专为 AI Agent 打造。**  
> 直接控制、检查、录制和调试你正在登录使用的真实 Chrome 浏览器——零 Playwright/Puppeteer 运行时依赖，无需为每个标签页手动点图标授权，也没有 Chrome `--autoConnect` 反复弹出的「允许」确认框。

[![npm version](https://img.shields.io/npm/v/browserpilot-cdp?color=0ea5e9)](https://www.npmjs.com/package/browserpilot-cdp)
[![CI](https://github.com/xy-tuoren/browserpilot/actions/workflows/ci.yml/badge.svg)](https://github.com/xy-tuoren/browserpilot/actions/workflows/ci.yml)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[English](./README.md) | **简体中文**

---

## 第一次连接

准备 Node.js 22 或更新版本和 Chrome。下列步骤可以直接验证页面读取，无需配置 Agent 或模型账号。

```bash
npm install -g browserpilot-cdp
browserpilot setup
```

1. 打开 `chrome://extensions`，启用开发者模式，点击「加载已解压的扩展程序」。选择 `setup` 输出的扩展目录，默认是 `~/.browserpilot/extension`。macOS 可以按 `Cmd + Shift + G` 输入路径。
2. 扩展通过 Native Messaging 连接本地守护进程。运行 `browserpilot doctor --smoke` 即可在临时标签页中打开本地示例、读取本次生成的标记并关闭该页。
3. 如果有多个连接，用 `browserpilot clients` 查看编号，再运行 `browserpilot doctor --smoke --client <id>`。只检查连接用 `browserpilot doctor --check`，查看完整报告用 `browserpilot doctor --json`。检查或示例页验证未通过时，命令返回非零退出码。

`setup` 会同步扩展、创建本地配置并注册浏览器桥接程序，保留你的 Agent 设置。可先用 `browserpilot setup --dry-run` 只读预览。正常连接无需填写令牌。手动配对时，`browserpilot setup --dry-run --show-token` 可显示已有令牌，请勿将输出粘贴到公开日志。

使用当前仓库的源码时，先运行 `pnpm install && pnpm build`，再把示例中的 `browserpilot` 替换为 `node packages/server/dist/cli.js`。

### 接入 Agent

BrowserPilot 内置 Agent 默认使用仅浏览器权限，20 个工具中包含 `browser_batch`。外部 MCP 客户端可以用下方的 stdio 配置，`--caps=interaction` 会在常规核心工具之外加入批处理。工具分组决定 Agent 看得到哪些工具，实际权限由连接凭证决定。

#### 让 Agent 自己完成操作并核对结果

1. 打开或跳转页面时，给 `browser_open_tab` 或 `browser_navigate` 传入 `returnSnapshot: true`，一次获取页面内容和元素引用。已有页面可以用 `browser_snapshot` 或 `browser_find`。保留返回的 `clientId`、`tabId` 和 `operationId`。使用命令行时，对选定标签页执行 `browserpilot snapshot --json`，把这三个字段分别填入下方的 `CLIENT_ID`、`TAB_ID` 和 `OPERATION_ID`。
2. 把已知步骤放进一次 `browser_batch`，最后检查与目标相关的页面结果。命令行 Agent 也可以从标准输入传入步骤。下面假设页面上有搜索框、搜索按钮和状态栏，使用时应根据当前快照替换目标。

   ```sh
   browserpilot batch - --client "$CLIENT_ID" --tab "$TAB_ID" --operation-id "$OPERATION_ID" --json <<'JSON'
   [
     {"action":"fill","target":"role=searchbox","value":"Cedar","strict":true},
     {"action":"click","target":"role=button[name=\"Search\"]","strict":true},
     {"action":"assert_text","target":"role=status","value":"Results for Cedar"}
   ]
   JSON
   ```
3. MCP 读取 `structuredContent`，命令行读取标准输出中的 JSON。`verified` 表示最后一项断言通过，`completed` 表示步骤执行完毕，仍需确认结果。失败时先看已完成步数 `completed`、从 1 开始的失败步骤 `failedStep`、原因 `reason` 和建议动作 `next`。提交结果不明时，先观察页面。复查用 `browser_wait` 配合 `expectedText` 或 `expectedValue`，避免重复提交。

#### 让 Agent 在中断后继续执行

每个新计划使用一次新观察返回的 `operationId`。首次执行时，服务会把 ID 和计划绑定。使用同一 ID 重发相同计划只返回回执，省略 ID 的批次仍按原方式执行，没有去重保护。操作 ID 和续跑等参数请放在 MCP 调用的顶层或 CLI 选项里，放进工作流文件或单个步骤会被拒绝。

- **没收到响应或状态为 `running`** 时，保留原来的浏览器、标签页和会话参数，只给 `browser_batch` 传操作 ID。命令行可用 `browserpilot batch --status "$OPERATION_ID" --client "$CLIENT_ID" --tab "$TAB_ID" --json`。`cached` 表示查到已有回执。要看页面现状，请重新获取快照。
- **需要停止** 时，传入 ID 和 `cancel: true`，省略步骤，或使用 `browserpilot batch --cancel "$OPERATION_ID" --client "$CLIENT_ID" --tab "$TAB_ID" --json`。看到 `cancelRequested` 后继续查状态。已发送的动作仍有可能完成，`cancelled` 表示后续步骤已停止，之前的操作仍然有效。
- **检查未通过** 时，显式传入 `returnSnapshot: true` 或命令行 `--snapshot` 可以同时拿到当前可见区域的快照。若回执给出 `resumeFrom`，带上原 ID、相同的字段恢复设置和这个步骤编号，从失败的断言开始传入所有剩余步骤。若只有最后一项没通过，只需传这一项。也可以继续使用原完整计划。命令行加 `--resume-from N`。断言超时时间可以延长。
- **表单会局部刷新** 时，按需开启 `recoverFields: true` 或 `--recover-fields`。批次执行期间，只有唯一 ID、父节点、所属表单、角色和标签仍对应的原生字段才允许重新定位。适用步骤仅限 `fill`、`select_option` 和 `assert_value`，不会重试点击。
- **结果不明** 时，先检查页面和业务记录。ID 只保留在原连接的内存中，观察或执行结束后最多保留 30 分钟，最多 512 条。原连接丢失或 ID 失效后，不能据此判断提交是否成功。同一连接在同一标签页并发执行不同的带 ID 批次会收到 `tab_busy`，其他标签页可继续工作。

#### 接入方式

- **方式 A — Agent Skill + CLI（最省上下文 Token）：**
  ```bash
  npx skills add xy-tuoren/browserpilot
  ```
  已安装 CLI 时，运行 `browserpilot skill --path`，将输出的整个目录复制到项目的 `.claude/skills/browserpilot/` 或 `.agents/skills/browserpilot/`，保留 `SKILL.md` 与 `REFERENCE.md`。直接阅读可用 `browserpilot skill`。

- **方式 B — MCP Server stdio 模式（默认 20 个低 Token 核心工具含 `browser_find` + `browser_exec`；加 `"--full"` 展开全部 59 工具，或 `"--caps=devtools,media"` 按需启用分组）：**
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

- **方式 C — Streamable HTTP MCP 模式（支持多客户端共享与远程隧道，Bearer Token 鉴权）：**
  ```bash
  browserpilot mcp --http --port 19889
  # 暴露 http://127.0.0.1:19889/mcp（需携带 Authorization: Bearer <token>）与 /health
  ```

### 用 3 笔虚构订单练习排查错误

**运行本地示例** 会在当前浏览器打开本机的订单页，选中「待处理」，分两步检查列表和右上角标是否都显示 3 笔。示例不需要 Agent，也不会新建或覆盖已保存的快捷流。首次完整通过后，首页会收起示例。以后可从 **快捷流 → 已保存 → 运行本地示例** 再次打开。

1. 在订单页点击 **模拟角标出错**。列表仍有 3 笔，角标会变成 4 笔。
2. 在侧栏点击 **重新运行 → 确认重跑**。第 3 步会停在 **2 / 3**，标出预期的 3 和实际的 4。
3. 点击页面上的 **修正角标**，然后在侧栏选择 **仅复查本步**。看到 **1 / 1** 表示刚才失败的检查通过了。之前的点击不会重复。
4. 可用 **返回原标签页** 切回原网页。示例页会保留，方便继续练习。用完可关闭该标签页，临时本地服务随之停止。

连接不上时，在终端运行 `browserpilot daemon start` 再点 **重新连接**。若站点规则限制了 `127.0.0.1` 或全局控制已暂停，示例会遵循这些限制。

### 录制并验证一次操作

打开要测试的网页。在侧边栏选择 **快捷流 → 录制**，点击「开始录制」。操作页面后点击「+ 断言」，再点击要核对的元素。停止录制，检查步骤，保存快捷流或导出 `flow.json`。也可以直接使用 CLI。

```bash
browserpilot clients
browserpilot tabs --client <id>
browserpilot codegen --client <id> --tab <tabId> --format batch -o flow.json
browserpilot run flow.json --client <id> --tab <tabId> --trace replay.html
```

录制时可用 `Alt + Shift + 点击` 插入断言，按 `Ctrl + C` 完成。回放会先检查整份文件。文字断言只检查目标元素内的文本，表单值必须完全匹配。勾选、取消勾选和双击都会保留原意。若某步失败，先查看步骤编号和本地 Trace。若结果未知，请先核对页面状态，避免重复提交。

- 多个浏览器同时连接时，传入 `--client <id>` 或用 `browserpilot daemon use <id>` 选定默认浏览器。标签页编号只在当前连接里有效。断线后重新确认 `clientId` 和 `tabId`。独立 `run --cdp <url>` 只支持单页浏览器。多页请先执行 `browserpilot connect-cdp <url>`，再用上方命令选择目标。
- `run --headless` 使用全新临时资料，适合无需本机登录状态的流程。macOS 一次性无头浏览器使用模拟钥匙串。指定自己的资料目录时请省略 `--ephemeral`。
- 以前的数组和不含版本号的 `steps` 文件仍可回放。旧版导出中已变成等待或单击的断言和手势需重新录制。JSON 流程中的密码占位符会阻止回放，请在录制前手动完成登录并删除相关步骤。

### 备选：源码构建 / 无扩展直连 CDP

```bash
git clone https://github.com/xy-tuoren/browserpilot.git
cd browserpilot
pnpm install && pnpm build
node packages/server/dist/cli.js setup
```

或不装扩展，直接把 MCP 连接到已开启 `--remote-debugging-port` 的 Chrome：

```json
{
  "mcpServers": {
    "browserpilot": {
      "command": "npx",
      "args": ["-y", "browserpilot-cdp@latest", "mcp", "--cdp", "http://127.0.0.1:9222"]
    }
  }
}
```

---

## 为什么选择 BrowserPilot？

| 能力 | Playwriter | Chrome DevTools MCP | Claude in Chrome | ChatGPT 浏览器扩展 | **BrowserPilot** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| 复用真实已登录 Chrome（Cookie / 登录态 / 扩展） | 是 | 是 | 是 | 是 | **是** |
| 零点击接管已打开的标签页 | 否 | 否 | 部分 | 是 | **是（真正零点击）** |
| 零 Playwright / Puppeteer 运行时依赖 | 否 | 否 | 是 | 是 | **是（100% 纯 CDP）** |
| 低 Token 分级 MCP（默认 20 核心工具 / `--full` 59 工具）+ Streamable HTTP | 部分 | 否 | 闭源 | 闭源 | **是（直降 64% Schema Token + HTTP）** |
| 中英文自然语言模糊找元素（`browser_find`）+ 视口交互快照（`-i --viewport`） | 否 | 否 | 部分 | 否 | **是（跨 Shadow/OOPIF，省 98.7% Token）** |
| 多标签页并发聚合阅读（`read_all`）+ Chrome 标签组自动按域名/主题整理 | 否 | 否 | 部分 | 是 | **是（并发抓取 + 侧边栏一键整理）** |
| 原生交互步进 GIF 录制（`browser_gif`）+ Codegen 录制 → 回放 → HTML Trace | 否 | 否 | 仅 GIF | 否 | **是（无 ffmpeg 也能导出 GIF + 完整闭环）** |
| 快捷工作流（`/shortcut`）+ 后台定时任务调度（`schedule`）+ 本地站点记忆（`memory`） | 否 | 否 | 快捷/定时 | 站点记忆 | **全部内置（100% 本地隐私存储）** |
| 逐站点权限记忆（`允许本次` / `信任本站` / `拒绝`）+ 脱敏与 Prompt Injection 护栏 | 否 | 否 | 部分 | 是 | **全部内置（侧边栏可视化撤销）** |
| 完整 DevTools（断点调试/热修/Mock/React Fiber/性能）+ 三端 CI 验证 | 部分 | 是 | 部分 | 否 | **是（macOS/Linux/Windows CI）** |

### 上下文开销、延迟与安装包体积

下表包含历史测试数据。运行 `node scripts/agent-eval.mjs` 可重新测量 BrowserPilot 的 7 个工作流，记录耗时、工具调用次数和错误。与官方浏览器工具做多轮配对对比的方法见[基准测试指南](benchmarks/README.md)。

在源码目录执行 `pnpm build` 后，运行 `node scripts/agent-recovery.mjs --runs 3 --output recovery.json` 可复测任务中断与恢复。每轮都会启动临时的无头 Chrome，用 9 个脚本场景把 MCP 回执与页面实际事件次数对照，覆盖控件重建、延迟确认、重复请求、取消、并发争用和目标变化。无需模型或账号，报告要写入新文件。

| 指标 | 优化前 / 全量基线 | BrowserPilot 默认优化版 | 改善 |
| :--- | :---: | :---: | :---: |
| MCP 启动加载的工具 Schema（`tools/list`） | 59 工具（`--full`）：`35.9 KB`（约 9,194 tokens） | 20 核心工具（含 `browser_find` + `browser_exec`）：`12.6 KB`（约 3,231 tokens） | **-64.9% Token** |
| 核心交互延迟（真实 Chromium 实测） | `click`：`73.6ms`、`fill`：`40.5ms` | 单 RPC 融合 2-rAF 可点击性检查：`click`：`54.1ms`、`fill`：`28.5ms` | **提速 26.5% / 29.6%** |
| 11,000+ DOM 节点企业级大表快照 | 全量 AXTree：`20,517` tokens | `snapshot -i --viewport`：`257` tokens（`scope` 仅 `53` tokens） | **-98.7% Token** |
| 真实公网站点实测（`GitHub` / `Wikipedia` / `MDN`） | 全量：`10.8k` / `22.4k` / `6.0k` tokens | `snapshot -i --viewport`：`1.4k` / `1.7k` / `1.3k` tokens | **实测省 78%–92% Token** |
| 点击后查看页面变化所需的工具调用 | `click` + 单独 `snapshot`（2 次调用） | `click --diff` / `returnDiff: true`（1 次调用） | **少 1 次调用** |
| npm 安装包解压体积（`browserpilot-cdp`） | `3.2 MB` | `~950 KB`（ESM 拆包 + 完整 `.d.ts` TypeScript SDK） | **-70% 体积** |

---

## 架构概览

```text
AI Coding Agents (Claude Code / Cursor / Codex / Antigravity / 自定义 SDK)
        │   MCP stdio 或 Streamable HTTP (`--http`)  /  CLI (`browserpilot`)  /  TypeScript SDK
        ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  @browserpilot/server   本地鉴权守护进程 (127.0.0.1 + 256-bit Token)          │
│                         + 多浏览器/多 Profile 路由 (--browser / clients)       │
│                         + Chrome Native Messaging Host (`com.browserpilot.bridge`) │
│  @browserpilot/core     100% 纯 CDP 引擎（可信输入、AXTree、全套 DevTools）     │
└──────────────────────────┬───────────────────────────────┬───────────────────┘
                           │ Native Messaging（首选，64MB） │ Direct CDP WS
                           │ 或本地鉴权 WebSocket（回退）    │ (--cdp <url>)
                           ▼                               ▼
┌─────────────────────────────────────────────┐   ┌────────────────────────────┐
│  @browserpilot/extension (Manifest V3)      │   │ Chrome / Chromium          │
│  • 零点击 chrome.debugger (CDP v1.3)         │   │ --remote-debugging-port    │
│  • 跨域 OOPIF iframe 与弹窗 Tab Group 分组   │   └────────────────────────────┘
│  • 默认简体中文悬浮控制条 / 弹窗 / 侧边栏     │
│  • 实时录制 Codegen + 高危操作页内确认卡片   │
└─────────────────────────────────────────────┘
```

---

## 常用 CLI 示例

### 有状态多步沙盒（`browserpilot exec`）

```bash
# 创建一个隔离会话，自动归入指定颜色的 Chrome 标签组
browserpilot session new --tab-group app --tab-group-color cyan

# 执行多步纯 CDP 脚本（加 --restricted-sandbox 可禁用 fs/child_process/net）
browserpilot exec -s 1 --trace ./run-trace.html -e '
  const t = await tabs.open("http://localhost:3000");
  state.tab = t;
  console.log(await snapshot({ tab: t, interactiveOnly: true }));
  await fill("#composer", "支持 ProseMirror / Slate 富文本编辑器的可信输入");
  await scrollUntil("text=\"订单 #42\"", { maxScrolls: 15 });
  await drag("#card-1", "#done-col"); // 自动识别 HTML5 draggable="true" 或 Pointer 拖拽
  await tap("#mobile-btn");           // 真实 CDP Touch 事件
'
```

### 本地 CLI Agent 桥接与 Chrome 侧边栏原生助手（`browserpilot ask` / `agents`）
```bash
# 自动检测本机已安装的 CLI Agent（Antigravity ACP / Claude Code / Codex / Gemini / OpenCode 或 ~/.browserpilot/agents.json）
browserpilot agents

# 直接用本机已登录 CLI Agent 操作当前 Chrome 标签页（零 API Key，默认仅放行浏览器工具）
browserpilot ask "总结当前页面并检查控制台报错" --tab 1
browserpilot ask "排查登录接口失败原因" --agent claude-code --local
```
侧边栏「对话」可与本机 CLI Agent 实时交流，支持历史会话、工具调用记录、ACP 权限审批、元素拾取、页面报错和 `/` 快捷流补全。在「快捷流」里管理已保存的流程并录制新步骤。定时任务和站点记忆分别使用 `browserpilot schedule` 和 `browserpilot memory`。

如果没安装 Agent，可以直接运行本地示例、录制操作或输入已保存的 `/名称`。检测列表加载慢或暂时失败时，快捷流仍可使用。断线期间保留当前输入框的草稿，恢复连接后由你自己发送。聊天和快捷流列表只请求预览，配套服务会省略填写值、断言原文、脚本源码以及网址路径和参数。

Agent 对话默认使用仅浏览器权限凭据。守护进程允许网页上的独立操作工具，并拒绝这些凭据调用任意 `browser_exec`、原始 CDP、本地文件页面及路径和已存工作流。内置 Codex 对话还会禁用原生本机工具和继承的第三方 MCP 服务。需要这些能力时，使用 `--local` 或开启 **允许本地工具**。常规 CLI/MCP 连接保留原有能力。自定义 CLI 适配器仍属于受信任的本机程序；受限 MCP 凭据不会对适配器进程本身实施沙箱隔离。

#### 在侧栏核对并运行快捷流

1. 打开要操作的网页，进入 **快捷流 → 已保存**。确认浏览器、配置文件标签（如已设置）和站点，展开流程查看步骤。也可以在对话中输入已保存的 `/名称`，无需启动 CLI Agent。
2. 选择 **运行** 执行整个流程。需要逐项把关时，展开多步流程，选择 **逐步运行**。它会执行第 1 步并停下，之后可以选择 **下一步**、**继续全部** 或 **停止**。
3. 自动运行中选择 **暂停并接管**，等状态变成 **已接管** 再操作页面。切到其他标签页后可以 **回到目标页**。继续时会核对接管时的页面地址。停止会保留已经发生的操作，正在执行的步骤会先结束。单个脚本和已开始的最后一步无法中途暂停。
4. 文字、表单值或可见性检查失败后，可以在原页修正内容，选择 **仅复查本步**。这只验证选中的检查，其他步骤不会执行。**重新运行** 需要确认，会从第 1 步开始，可能重复提交。看到 **结果未知** 时，先检查页面是否已经生效。

操作失败时，侧栏会提示输入框只读、按钮禁用、元素被遮挡或仍在移动等原因。建议先检查页面，确认之前的操作是否可以安全重跑。

检查失败时，侧栏会区分目标不可见、无法读取和内容不符。普通短文本可在详情中对比 **预期包含** 与 **实际读到**，两者按检查时的规则合并空白。表单值、可编辑内容、长文本和识别出的敏感内容不显示原文。自动识别有局限，请避免在文字检查里写入秘密。对比内容只在当前侧栏会话的运行详情里显示，清空记录或关闭侧栏即可移除。

**动态** 提供本次侧栏最近 8 次运行的摘要，点击只查看详情。摘要可单独清空，关闭侧栏后不保留。聊天记录和操作动态单独管理。关闭侧栏会请求停止后续步骤。新控制需要配套的守护进程，旧版只返回最终结果。

### 一行快捷命令

```bash
browserpilot doctor                                  # 诊断扩展版本、Native Messaging、Chrome、ffmpeg 与守护进程
browserpilot clients                                 # 查看所有已连接的浏览器/Profile（* 表示当前默认目标）
browserpilot daemon use edge                         # 固定默认路由到指定浏览器或 Profile
browserpilot tabs --browser chrome                   # 指定浏览器列出已打开标签页
browserpilot open example.com                        # 打开标签页并零点击自动附加
browserpilot snapshot -i --viewport                  # 精简交互 + 视口内快照（实测省 78%–98.7% Token）
browserpilot snapshot --scope "#modal" --max-chars 8000 # 穿透 Shadow DOM 区域抓取 + 字符预算截断
browserpilot snapshot --frame 'iframe#outer >> iframe#inner' --full  # 读取嵌套 iframe 的控件和引用
browserpilot click e3 --diff                         # 可信点击并单轮附带页面变化 Diff（含状态文案与控件）
browserpilot fill e4 "hello world" --diff            # 富文本 & SPA 安全输入并附带 Diff
browserpilot scroll down --until 'text="加载更多"'   # 虚拟滚动列表自动边滚边找目标
browserpilot drag "#card" "#column" --mode auto      # Pointer 或 HTML5 DataTransfer 拖拽
browserpilot tap "#cta"                              # 移动端 Touch 点击
browserpilot swipe "#slide-1" "#slide-2"             # 移动端 Touch 滑动
browserpilot screenshot ./page.png --full-page       # CSS 像素缩放截图（支持 --grid / --zoom）
browserpilot labeled-screenshot ./som.png            # Vimium 风格 Set-of-Mark 标号截图
browserpilot console --level error --since-last      # 增量查看控制台报错与未捕获异常
browserpilot network --failed                        # 查看失败 HTTP 请求（默认对敏感 Header/Token 脱敏）
browserpilot styles "#submit-btn"                    # 查看 DevTools 命中样式级联（含 file:line）
browserpilot react "#submit-btn"                     # 检查 React Fiber 组件名与源码位置
browserpilot perf metrics                            # 采集 Core Web Vitals（LCP/CLS/FCP/TTFB）与内存指标
browserpilot codegen example.com --format batch -o flow.json  # 实时录制操作步骤为 JSON
browserpilot run flow.json --trace replay.html --open         # 在本机已登录 Chrome 回放并生成 Trace
browserpilot run flow.json --headless --trace ci-replay.html  # 零 Daemon 独立无头 Chrome 跑 CI 回归并出 Trace
browserpilot launch --headless && browserpilot launch status && browserpilot launch stop  # 托管隔离 Chrome 生命周期
browserpilot trace open replay.html                           # 在 Chrome 中直接打开交互式 Trace 查看器
```

---

## 完整 MCP 工具矩阵（共 59 个工具，按需分级暴露）

默认 `browserpilot mcp` 暴露 **20 个低 Token 核心工具**（传 `--caps=interaction,extraction,devtools,context,media` 按需开启，传 `--full` 展开全部 59 个）：

| 分组 | 工具列表 |
| :--- | :--- |
| **`core`（默认 — 20 个）** | `browser_status`, `browser_tabs`, `browser_open_tab`, `browser_select_tab`, `browser_close_tab`, `browser_navigate`, `browser_snapshot`（`interactiveOnly` / `wrapUntrusted` / `frame` / `scope` / `search`）, `browser_find`（中英双语模糊找元素，跨 DOM/Shadow/OOPIF）, `browser_screenshot`（`grid` / `zoom` / `clip`）, `browser_labeled_screenshot`, `browser_click`（`returnDiff`）, `browser_fill`（`returnDiff` + 富文本增强）, `browser_select_option`, `browser_press_key`, `browser_scroll`（`untilTarget` 虚拟滚动查找）, `browser_wait`, `browser_handoff`, `browser_console`, `browser_network`（默认脱敏）, `browser_exec`（代码沙盒 + `sandboxMode`） |
| **`interaction`（9 个）** | `browser_check`, `browser_fill_form`, `browser_type`, `browser_hover`, `browser_drag`（Pointer + HTML5 `DataTransfer` + 多点绘制）, `browser_touch`（`tap`/`swipe`）, `browser_upload_file`, `browser_handle_dialog`, `browser_batch` |
| **`extraction`（7 个）** | `browser_tabs_context`（多标签并发聚合 `read_all` + 标签组整理 `organize`/`group`/`ungroup`）, `browser_frames`, `browser_clean_html`, `browser_markdown`, `browser_inspect_element`, `browser_pinned`, `browser_evaluate` |
| **`devtools`（7 个）** | `browser_network_intercept`, `browser_styles`, `browser_react_info`, `browser_debugger`, `browser_live_edit`, `browser_performance`, `browser_cdp` |
| **`context`（11 个）** | `browser_history`, `browser_clipboard`, `browser_pdf`, `browser_init_script`, `browser_permissions`, `browser_emulate`, `browser_cookies`, `browser_storage`, `browser_shortcuts`（本地 `/shortcut` 快捷流）, `browser_schedule`（守护进程定时任务）, `browser_memory`（本地站点记忆） |
| **`media`（5 个）** | `browser_record`, `browser_gif`（零依赖步进 GIF 动图录制）, `browser_downloads`, `browser_action_recorder`, `browser_trace` |

---

## 安全与内置护栏

1. 在侧边栏 **设置** 中配置确认模式、浏览器资料标签与域名规则。也可设置 `BROWSERPILOT_APPROVAL_MODE=high-risk|strict`。需要确认的操作会在页面中显示审批卡片。
2. 在 **动态** 中查看操作耗时和状态，或清空记录。导出 `flow.json` 请使用 **快捷流 → 录制**。
3. **敏感信息默认脱敏**：HTML Trace 报告与 `browser_network` 详情接口默认自动对 `Authorization`、`Cookie`、`Set-Cookie`、`X-API-Key`、密码字段、Bearer Token 和 URL 中的敏感参数做 `<REDACTED>` 脱敏（确需排障时可显式传 `includeSensitive: true`）。
4. **网页 Prompt Injection 边界隔离**：在 `snapshot` / `markdown` / `html` 传 `--wrap-untrusted`（或设置 `BROWSERPILOT_UNTRUSTED_BOUNDARY=1`），即可将不可信外部网页数据包裹在 `<untrusted_page_content>` 边界标签中。
5. **可选受限执行护栏（`--restricted-sandbox` / `BROWSERPILOT_SANDBOX_MODE=restricted`）**：在 `browser_exec` 中拦截 `child_process`、`fs`、`net`、`http` 等系统级模块并禁用 `eval`/`Function` 动态代码生成，同时保留全部纯 CDP 浏览器能力。*（注：基于 Node.js `vm` 实现，定位为防 AI 误调用宿主模块的轻量护栏，而非对抗恶意不可信代码的操作系统级隔离边界。）*
6. **禁止全配置清空 & 域名护栏**：双层拦截 `Network.clearBrowserCookies` / `Network.clearBrowserCache`，扩展弹窗内置禁止域名列表、一键暂停与默认简体中文 / EN 切换。
7. **Chrome 扩展错误面板零报错自动化门禁**：macOS / Linux / Windows 三端 CI 自动开启真实 Chrome 开发者模式 `ErrorConsole`（`chrome.developerPrivate.getExtensionsInfo()`），强制断言全流程及热重载后 `manifestErrors`、`runtimeErrors`、`runtimeWarnings` 全为 `0`。

---

## SDK 入口与本地验证

接入守护进程时，建议使用 `DaemonClient`，先通过 `resolveTarget` 确认浏览器和标签页，再把同一个目标传给 `callTool`。自行管理 CDP 连接时使用 `DirectCDPTransport` 和 `SessionManager`。读取流程文件使用 `parseWorkflowPayload`。原有顶层导出继续保留，兼容现有调用方。

构建后，把 `BROWSERPILOT_CHROME_BIN` 指向 Chrome for Testing 可执行文件，运行 `pnpm -r --workspace-concurrency=1 test`。本机缺少浏览器时，相关用例会显示跳过。设置 `BROWSERPILOT_REQUIRE_BROWSER_TESTS=1` 可让缺少浏览器的检查直接失败。测试使用临时资料，浏览器退出后再清理目录。

## Monorepo 包结构

- [`packages/protocol`](./packages/protocol) — 共享协议类型、JSON-RPC 桥 Schema、Native Messaging 64 MB 分片编解码、敏感信息脱敏与风险分级规则。
- [`packages/core`](./packages/core) — 100% 纯 CDP 引擎（富文本/虚拟滚动/HTML5 拖拽/Touch 手势、AXTree 快照、全套 DevTools、录屏、单文件 Trace 查看器与有状态沙盒）。
- [`packages/extension`](./packages/extension) — 零点击 Chrome Manifest V3 扩展（默认简体中文悬浮条/弹窗/侧边栏、实时录制、无报错自检门禁）。
- [`packages/server`](./packages/server) — npm 包 `browserpilot-cdp`（多浏览器路由守护进程、系统自启托管、Native Messaging 安装器、stdio & Streamable HTTP MCP、CLI、工作流回放器与 TypeScript SDK）。
- [`skills/browserpilot/SKILL.md`](./skills/browserpilot/SKILL.md) — 供 AI Agent 按需安装的标准化 Skill 文档。

## 开源协议

[MIT](./LICENSE) — 完整迭代日志请见 [CHANGELOG.md](./CHANGELOG.md)。
