# Agent 批次控制、断点续跑与本地验证

[English](../agent-control.md) | **简体中文** · [← 返回 README](../../README.zh-CN.md)

BrowserPilot 提供幂等的批次执行与回执机制，让 AI Agent 能够以「观察 → 批量执行 → 断言核对」的闭环稳定操作真实网页，并在断线、响应丢失、断言失败或表单局部重渲染时安全恢复，避免重复提交。

---

## 从终端确认连接和权限

1. 运行 `browserpilot doctor --check --json`。先看 `stage` 和 `nextStep`，多浏览器时加 `--client <id>`。用 `doctor --smoke` 验证临时页面读取。`localAgentAvailable` 单独表示本机是否检测到 Agent。
2. `browserpilot click --help` 查看单个命令，`browserpilot --help --all` 展开完整帮助。脚本可用 `clients`、`tabs`、`snapshot`、`fill`、`click` 和 `wait` 的 `--json` 输出。已执行的动作仍需检查目标结果。
3. 网页确认期间，终端会在标准错误流提示原标签页。确认最多等 45 秒，请求剩余时间不足时会提前结束。MCP 客户端可通过进度令牌接收提示。拒绝或超时均不会自动重发操作。
4. `browserpilot ask "..." --permission-mode ask` 在交互终端列出 Agent 的授权选项。直接回车、无效选项、非交互输入以及 `--json` 模式都会拒绝待确认的权限请求。网页确认独立生效。

扩展完成握手后才显示 **已连接**。连接过程中可以输入草稿，恢复后请手动发送。在 **任务** 中展开未通过的检查，点 **查看标签页** 可回到对应网页，不会重新执行指令。技术详情里可以找到标签页编号。

若命令返回 `daemon_update_required`，正在运行的服务无法按指定的范围、核对方式或选项执行请求。请等当前任务结束，确认 CLI 和扩展已更新，再运行 `browserpilot daemon restart` 和 `browserpilot doctor --check --json`。重启后请重新观察页面，旧的问答凭据和批次记录可能已经失效。

### 检查更新

`doctor --check --json` 中的 `ready` 表示浏览器连接是否可用。服务版本不同时，另看 `update`。若其 `status` 为 `deferred`，`reason` 为 `busy` 时先等待任务结束并释放标签页，为 `newer` 时先升级本机 CLI。各浏览器的扩展更新提示在 `extensionUpdates` 中。用 `setup --dry-run` 预览，实际执行时若更新被暂缓，命令会返回非零退出码。

### 查找虚拟列表中的一行

`browserpilot scroll down --target '#orders' --until 'role=button[name="查看订单 347"]' --max-scrolls 80 --json` 会按容器可见高度滚动，并保留相邻两屏的重叠区域。名称后还有行号时，可用 `text=待处理` 搜索包含该词的元素。`text="待处理"` 要求元素的完整文本匹配，包括子元素。找不到时，先观察当前行。若 `stoppedBy` 为 `limit` 可继续搜索，`edge` 表示已到边缘，`stalled` 表示容器未移动。

## 标签页分组

Chrome 扩展默认只将 AI 新开的标签页和触发的弹窗按任务分组。同一窗口内，并行任务各用一组。只要组里还有该任务的页面，即使已释放控制，追问和复验也会沿用原组。

### 继续同一任务

- 在侧栏沿用同一对话。「任务」按任务列出受控页面，点击页面即可返回。多页同时受控时，网页控制条上的编号（`01`、`02` 等）与列表中的编号一一对应。只剩一页受控时编号会隐藏，直到关闭该标签页才会回收。
- 在 CLI 中，配置、验收和复验沿用同一个 `--session`，并行任务使用不同的值。要在同一浏览器中通过 MCP 继续 CLI 的 `--session review` 任务，传入 `sessionId: "review"`。
- 未指定会话时，收到相同 `CODEX_THREAD_ID` 的 CLI 与 stdio MCP 进程会沿用同一任务。没有此标识时，有状态的 MCP 客户端按连接区分任务，CLI 命令共用默认上下文。
- `browser_exec` 的脚本状态 `state` 和脚本最近使用的页面也按上述任务或显式会话区分，未指定会话且没有线程标识的 CLI `exec` 仍默认使用会话 `1`。

### 复用已有页面

继续操作同一页面时，沿用原来的 `clientId` 和 `tabId`。标签 ID 可通过 `browserpilot tabs` 或 `browser_tabs` 查询。「任务」里的短编号仅供对照。

`browserpilot open` 和 `browser_open_tab` 在当前窗口查找完整网址一致的空闲 HTTP(S) 页面，查询参数和 `#` 后的内容也要一致。优先复用本任务的页面，其次才是尚未归属任何任务的页面。即使已释放控制，独立的 MCP 连接也不会自动复用彼此的页面。其他任务的页面、固定页、加载中、已休眠或正在使用的页面都会跳过。`reused: true` 表示原页面没有重新加载，任务结束时请保留该页。

有多份匹配页面且无法判断目标时，请用标签 ID 指定。需要两份页面做对照时，用 `browserpilot open <网址> --new` 或在 MCP 中传 `reuse: false`。

### 调整分组

自动组名由预设词汇组合而成，例如「订单核对」。没有合适的词时，用固定字母区分任务，例如「AI 任务 A」「AI 任务 B」。未指定会话且没有线程标识时，`browserpilot open` 使用 `browserpilot` 组。自动组名不会直接显示指令原文或会话 ID。

在 **设置 → 高级设置 → AI 标签页分组** 中可选 **仅新建**（默认）、**新建与接管** 或 **关闭**。选择 **新建与接管** 后，操作或调试已有的未分组页面时会临时入组，释放后尽量回到原位。只读和切换页面不会挪动标签。固定页和手动分组保持不变。手动移出标签、改组名或换组色后，扩展会保留你的调整。关闭自动分组会保留已有分组。

需要指定组名时，在 `open` 或 `session new` 中使用 `--tab-group "组名"`。单次命令不会修改会话默认值。指定独立组名或 `--no-group` 会新开页面。临时查资料可以用 `browserpilot open <网址> --background --no-group`。

如果只想移除分组、保留页面，可以[在 Chrome 中取消分组](https://support.google.com/chrome/answer/2391819?co=GENIE.Platform%3DDesktop&hl=zh-Hans)。

## 观察、执行与核对

侧栏 Agent 的默认 **仅浏览器** 模式提供 22 个工具，其中包括 `browser_batch`。外部 MCP 的默认 `core` 也有 22 个工具，包含 `browser_exec`。外部客户端可追加 `--caps=interaction` 开启批处理。工具分组决定列表，连接凭证决定权限。

1. 打开或跳转页面时，给 `browser_open_tab` 或 `browser_navigate` 传入 `returnSnapshot: true`，一次获取页面快照与元素引用；已有页面可用 `browser_snapshot` 或 `browser_find`。保留返回的 `clientId`、`tabId` 和 `operationId`（命令行可用 `browserpilot snapshot --json` 获取）。
2. 将已知步骤放进一次 `browser_batch`，并在末尾加上结果断言：

   ```sh
   browserpilot batch - --client "$CLIENT_ID" --tab "$TAB_ID" --operation-id "$OPERATION_ID" --json <<'JSON'
   [
     {"action":"fill","target":"role=searchbox","value":"Cedar","strict":true},
     {"action":"click","target":"role=button[name=\"Search\"]","strict":true},
     {"action":"assert_text","target":"role=status","value":"Results for Cedar"}
   ]
   JSON
   ```

3. MCP 读取 `structuredContent`，命令行读取标准输出的 JSON：
   - `verified`：最后一项断言通过；
   - `completed`：步骤已执行完毕（未带最终断言）；
   - 失败时检查 `completed`、`failedStep`（从 1 开始）、`reason` 与 `next`。提交结果不明时先观察页面，并用 `browser_wait` 配合 `expectedText` / `expectedExactText` / `expectedValue` 单独复查，避免重复提交。

### 锁定子页面，核对实际结果

```sh
browserpilot find "核对订单" --frame "iframe#orders >> iframe#east" --viewport --json
browserpilot wait --selector "iframe#orders >> iframe#east >> #count" --exact-text "1" --json
```

`find` 默认搜索主页面和 iframe。加 `--main-only` 只看主页面，或用 `--frame` 指定唯一的 ID、名称、网址或选择器链。匹配到多个子页面时，收窄选择器或用 `>> nth=1` 明确选择第二个。MCP 的 `browser_find` 对应 `includeIframes: false`、`frame` 和 `viewportOnly: true`。视口筛选会考虑父级的滚动、裁剪和二维变换。遇到无法可靠定位的三维变换，请先恢复平面布局。

| 核对目标 | CLI 的 `wait --selector` 参数 | MCP 的 `browser_wait` 字段 | 批次步骤 |
| --- | --- | --- | --- |
| 显示文字中含有关键词 | `--expected-text` | `expectedText` | `assert_text` |
| 完整的数量或状态 | `--exact-text` | `expectedExactText` | `assert_text_exact` |
| 表单当前值完全一致 | `--expected-value` | `expectedValue` | `assert_value` |

一次选一种。完整文字检查会忽略首尾空白、合并连续空白，区分大小写。例如期望「已确认」时，「未确认」和「已确认 2 笔」均无法通过。续跑时保留原检查类型和期望值。

### 需要用户决定或手动操作时

```sh
browserpilot handoff "选择导出格式" --choices '["CSV","PDF"]' --json
browserpilot handoff "请在此网页完成登录，然后继续" --timeout 120000 --json
```

- `browser_handoff` 的 `choices` 接受 2 至 6 个互不相同的单行选项。用户在原网页选择并发送后，`choiceIndex` 从 0 开始计数。选择 PDF 返回 1。回答只表达偏好，不会放行其他操作。
- 省略选项时，由用户在网页中完成手动步骤并点击继续。手动操作可跨整页跳转，选择卡和操作确认卡在原文档离开后失效。请勿索取密码或验证码。
- 等待时 CLI 在标准错误输出提示 `waiting_for_user`，支持进度的 MCP 客户端也能收到通知。同一连接上的其他任务应等用户完成后再控制该标签页。用户取消、超时或页面变化后，先重新观察，切勿猜测答案或重复提交。

---

## 中断后恢复与续跑

每个新计划使用一次新观察返回的 `operationId`。首次请求会认领该 ID；使用同一 ID 重发相同计划只返回已有回执，不会重复执行写操作。省略 ID 则按无追踪批次执行。操作 ID 和续跑控制参数请放在 MCP 顶层参数或 CLI 选项里，不要写进工作流文件或单个步骤。

- **没收到响应或状态为 `running`** — 保留原 `clientId` / `tabId` / 会话参数，只传 `operationId` 查询回执（CLI：`browserpilot batch --status "$OPERATION_ID" --client "$CLIENT_ID" --tab "$TAB_ID" --json`）。`cached` 表示查到已有回执；如需查看页面现状，请重新获取快照。
- **中途停止（`cancel`）** — 传入 `operationId` 和 `cancel: true` 且省略步骤（CLI：`browserpilot batch --cancel "$OPERATION_ID" --client "$CLIENT_ID" --tab "$TAB_ID" --json`）。看到 `cancelRequested` 后继续轮询直到终态。已发出的动作仍可能完成，`cancelled` 会阻止后续步骤并保留之前的效果。
- **断言未通过（`resumeFrom`）** — 显式传入 `returnSnapshot: true`（CLI `--snapshot`）可在检查失败时附带当前视口快照。若回执给出 `resumeFrom`，携带原 `operationId`、相同的字段恢复选项和该步骤编号，从失败断言开始传入剩余步骤即可（或传原完整列表；CLI 加 `--resume-from N`），且允许延长断言超时。
- **表单局部刷新（`recoverFields`）** — 按需开启 `recoverFields: true` 或 `--recover-fields`，批次执行期间仅当唯一 ID、父节点、所属表单、角色与标签一致时才允许重新定位原生控件。仅适用于 `fill`、`select_option`、`assert_value`，绝不重试点击。
- **结果未知与上限** — 原连接断开或 ID 过期后，请先核对页面与业务记录再决定是否重试。ID 在原连接内存中最多保留 30 分钟（上限 512 条）。同标签页并发提交不同的带 ID 批次会返回 `tab_busy`，其他标签页不受影响。

---

## 本地 CLI Agent 桥接（`browserpilot ask` / `agents`）

```bash
# 自动检测本机已安装的 CLI Agent（Antigravity ACP / Claude Code / Codex / Gemini / OpenCode 或 ~/.browserpilot/agents.json）
browserpilot agents

# 零 API Key 调用本机 CLI Agent 检查当前标签页（默认仅放行浏览器工具）
browserpilot ask "总结当前页面并检查控制台报错" --tab 1

# 确需本地工具时显式开启
browserpilot ask "排查登录接口失败原因" --agent claude-code --local
```

Agent 对话默认使用**仅浏览器凭据**。守护进程放行网页上的单步工具，拒绝任意 `browser_exec`、原始 CDP、本地文件路径与已存工作流执行。内置 Codex 对话还会禁用原生本机工具和继承的第三方 MCP。命令行需要本机能力时使用 `--local`。自定义 CLI 适配器属于受信任的本机程序，受限 MCP 凭据不会对适配器进程本身实施操作系统级沙箱。

侧边栏的「Agent 执行权限」按当前浏览器配置和 Agent 分别保存，新建对话、重开侧栏或重启浏览器后仍会沿用。「本地工具」会请求确认，「完全放行」会自动批准本地工具请求。选择「仅浏览器」即可撤销此前保存的授权。网页操作确认由「设置 → 安全与权限」单独管理。

### 在终端回答追问

支持结构化追问的 Agent 会列出题目和选项。交互式终端可以选编号、输入自定义内容，多选用逗号分隔，最后确认发送。直接回车可暂缓。只发送文字不会提前接管网页，首次使用网页工具时才建立控制。

```sh
browserpilot ask "整理订单，先向我确认筛选范围" --json
# 仅在返回 needs_input 且 next 为 reply 时，使用本次返回的 replyId
browserpilot ask --reply "$REPLY_ID" "仅待处理订单" --json
```

脚本收到 `status: "needs_input"` 时退出码为 2。读取 `questions` 后让用户决定。一次性 `replyId` 在原守护进程中最多保留 15 分钟，回复时沿用原权限模式，如有需要再次传入 `--permission-mode ask` 或 `auto`。不要切换 Agent、会话或浏览器。若 `next` 为 `new_prompt`、原网页已变化或凭据过期，先核对已执行的步骤，再由用户发起新指令。

---

## TypeScript SDK 与本地回归验证

- **SDK 入口**：使用 `DaemonClient` 连接本地守护进程，先通过 `resolveTarget` 确认浏览器和标签页，再将同一目标传入 `callTool`。直连独立 CDP 浏览器可使用 `DirectCDPTransport` 与 `SessionManager`。工作流文件通过 `parseWorkflowPayload` 解析。
- **基准与恢复测试**：
  - `node scripts/agent-eval.mjs` 记录 7 个标准工作流的耗时、工具调用数与错误率；配对基准方法见 [benchmarks/README.md](../../benchmarks/README.md)。
  - 在源码目录 `pnpm build` 后运行 `node scripts/agent-recovery.mjs --runs 3 --output recovery.json`，可在临时无头 Chrome 中复测 9 个确定性中断与恢复场景（无需模型或账号）。
- **全量本地单测**：将 `BROWSERPILOT_CHROME_BIN` 指向 Chrome for Testing 可执行文件，运行 `pnpm -r --workspace-concurrency=1 test`（设置 `BROWSERPILOT_REQUIRE_BROWSER_TESTS=1` 可在缺少浏览器时直接失败而非跳过）。
