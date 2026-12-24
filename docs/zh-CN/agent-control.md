# Agent 批次控制、断点续跑与本地验证

[English](../agent-control.md) | **简体中文** · [← 返回 README](../../README.zh-CN.md)

BrowserPilot 提供幂等的批次执行与回执机制，让 AI Agent 能够以「观察 → 批量执行 → 断言核对」的闭环稳定操作真实网页，并在断线、响应丢失、断言失败或表单局部重渲染时安全恢复，避免重复提交。

---

## 从终端确认连接和权限

1. 运行 `browserpilot doctor --check --json`。先看 `stage` 和 `nextStep`，多浏览器时加 `--client <id>`。用 `doctor --smoke` 验证临时页面读取。`localAgentAvailable` 单独表示本机是否检测到 Agent。
2. `browserpilot click --help` 查看单个命令，`browserpilot --help --all` 展开完整帮助。脚本可用 `clients`、`tabs`、`snapshot`、`fill`、`click` 和 `wait` 的 `--json` 输出。已执行的动作仍需检查目标结果。
3. 网页确认期间，终端会在标准错误流提示原标签页。确认最多等 45 秒，请求剩余时间不足时会提前结束。MCP 客户端可通过进度令牌接收提示。拒绝或超时均不会自动重发操作。
4. `browserpilot ask "..." --permission-mode ask` 在交互终端列出 Agent 的授权选项。直接回车、无效选项、非交互输入以及 `--json` 模式都会拒绝待确认的权限请求。网页确认独立生效。

## 标签页分组

「自动分组 AI 新开的标签页」默认开启。AI 在窗口中新开第一个标签页时会创建 `browserpilot` 组，后续新页和并行任务共用这个组。读取、选择或操作已有标签页会保留原分组。遇到同名的用户组时，新页保持未分组。

- 只有用户要求单独分组时，才在 `browserpilot open` 或 `session new` 中指定 `--tab-group "组名"`。单次命令的组名不会修改会话默认值。
- 临时查资料可以用 `browserpilot open <网址> --background --no-group`。切换自动分组只影响后续新页。
- 手动移动页面、更改组名或组色后，断开控制会保留这些调整。使用 `tabs organize` 批量整理时，默认跳过已分组的标签页。

如果在 Chrome 中启用了自动固定新组，直接关闭带组的窗口可能会在书签栏留下入口。先在 BrowserPilot 断开这些标签页，扩展会取消自己创建且未经用户修改的分组，网页仍会保留。[了解 Chrome 如何保存和取消分组](https://support.google.com/chrome/answer/2391819?co=GENIE.Platform%3DDesktop&hl=zh-Hans)。

## 观察、执行与核对

侧栏 Agent 的默认 **仅浏览器** 模式提供 21 个工具，其中包括 `browser_batch`。外部 MCP 的默认 `core` 也有 21 个工具，包含 `browser_exec`。外部客户端可追加 `--caps=interaction` 开启批处理。工具分组决定列表，连接凭证决定权限。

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
   - 失败时检查 `completed`、`failedStep`（从 1 开始）、`reason` 与 `next`。提交结果不明时先观察页面，并用 `browser_wait` 配合 `expectedText` / `expectedValue` 单独复查，避免重复提交。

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

---

## TypeScript SDK 与本地回归验证

- **SDK 入口**：使用 `DaemonClient` 连接本地守护进程，先通过 `resolveTarget` 确认浏览器和标签页，再将同一目标传入 `callTool`。直连独立 CDP 浏览器可使用 `DirectCDPTransport` 与 `SessionManager`。工作流文件通过 `parseWorkflowPayload` 解析。
- **基准与恢复测试**：
  - `node scripts/agent-eval.mjs` 记录 7 个标准工作流的耗时、工具调用数与错误率；配对基准方法见 [benchmarks/README.md](../../benchmarks/README.md)。
  - 在源码目录 `pnpm build` 后运行 `node scripts/agent-recovery.mjs --runs 3 --output recovery.json`，可在临时无头 Chrome 中复测 9 个确定性中断与恢复场景（无需模型或账号）。
- **全量本地单测**：将 `BROWSERPILOT_CHROME_BIN` 指向 Chrome for Testing 可执行文件，运行 `pnpm -r --workspace-concurrency=1 test`（设置 `BROWSERPILOT_REQUIRE_BROWSER_TESTS=1` 可在缺少浏览器时直接失败而非跳过）。
