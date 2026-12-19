# Agent 批次控制、断点续跑与本地验证

[English](../agent-control.md) | **简体中文** · [← 返回 README](../../README.zh-CN.md)

BrowserPilot 提供幂等的批次执行与回执机制，让 AI Agent 能够以「观察 → 批量执行 → 断言核对」的闭环稳定操作真实网页，并在断线、响应丢失、断言失败或表单局部重渲染时安全恢复，避免重复提交。

---

## 观察、执行与核对

BrowserPilot 内置 Agent 默认运行在**仅浏览器（browser-only）**权限模式，其 20 个工具中已包含 `browser_batch`。外部 MCP 客户端可在默认 `core` 配置上追加 `--caps=interaction` 开启批处理。工具分组控制工具发现，实际权限由连接凭证决定。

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

Agent 对话默认使用**仅浏览器凭据**：守护进程放行网页上的单步工具，拒绝任意 `browser_exec`、原始 CDP、本地文件路径与已存工作流执行；内置 Codex 对话还会禁用原生本机工具和继承的第三方 MCP。需要本机能力时使用 `--local` 或在侧边栏切换 **允许本地工具**。自定义 CLI 适配器属于受信任的本机程序，受限 MCP 凭据不会对适配器进程本身实施操作系统级沙箱。

---

## TypeScript SDK 与本地回归验证

- **SDK 入口**：使用 `DaemonClient` 连接本地守护进程，先通过 `resolveTarget` 确认浏览器和标签页，再将同一目标传入 `callTool`。直连独立 CDP 浏览器可使用 `DirectCDPTransport` 与 `SessionManager`。工作流文件通过 `parseWorkflowPayload` 解析。
- **基准与恢复测试**：
  - `node scripts/agent-eval.mjs` 记录 7 个标准工作流的耗时、工具调用数与错误率；配对基准方法见 [benchmarks/README.md](../../benchmarks/README.md)。
  - 在源码目录 `pnpm build` 后运行 `node scripts/agent-recovery.mjs --runs 3 --output recovery.json`，可在临时无头 Chrome 中复测 9 个确定性中断与恢复场景（无需模型或账号）。
- **全量本地单测**：将 `BROWSERPILOT_CHROME_BIN` 指向 Chrome for Testing 可执行文件，运行 `pnpm -r --workspace-concurrency=1 test`（设置 `BROWSERPILOT_REQUIRE_BROWSER_TESTS=1` 可在缺少浏览器时直接失败而非跳过）。
