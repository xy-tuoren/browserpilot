import { BROWSERPILOT_VERSION } from '@browserpilot/protocol'
import { detectSystemLocale } from './locale.js'
import type { CliFlags } from './args.js'

const REFERENCE = `BrowserPilot v${BROWSERPILOT_VERSION} — Zero-Click Pure-CDP Browser Control & DevTools CLI

Usage:
  browserpilot setup [--unpacked] [--extension-id <id>] [--dry-run] [--lang zh|en] [--verbose] [--show-token] [--json]
      Sync the extension and register Native Messaging. Preview without writes with --dry-run.
  browserpilot doctor [--json] [--lang zh|en] [--check | --smoke] [--client <id>]
      Check connection readiness with --check, or verify a temporary local demo page with --smoke.
  browserpilot daemon start | stop | restart | status | run | use <client|browser> | install-service | uninstall-service
  browserpilot clients [--json]                          List connected browsers/profiles (* = active default)
  browserpilot agents [test <id>] [--json]               Detect or connectivity-test local CLI agents (ACP / JSONL / custom)
  browserpilot ask "<prompt>" [--agent <id>] [--permission-mode browser-only|ask|auto] [--json] [--client <id>] [--tab <id>] [-s <id>]  Ask a local CLI agent to act on Chrome
  browserpilot ask --reply <replyId> "<answer>" [--permission-mode browser-only|ask|auto] [--json]
  browserpilot mcp [--full] [--caps <groups>] [--http [--port 19889]] [--cdp <url>]  Start MCP server (stdio or Streamable HTTP)
  browserpilot hook turn-ended [--session <id>] [--close-opened] [--keep-attached]   Clean up attached tabs at end of an agent turn
  browserpilot hook print <claude|codex|antigravity|all> [--close-opened]            Print copy-pasteable host Stop hook snippet
  browserpilot trust <list|add|remove|init-auth|auth> [domain|on|off|status]         Manage trusted domains & optional macOS Touch ID gate
  browserpilot connect-cdp <url>                         Attach daemon directly to a --remote-debugging-port Chrome
  browserpilot launch [--headless] [--port N] [--profile <dir>|--ephemeral] | status | stop  Launch/manage isolated Chrome for CI & local dev
  browserpilot browser start [--headless] [--cdp-port N] Launch Chrome/Chrome for Testing with BrowserPilot ready

Stateful Sessions, Replay, Codegen & Visual Trace:
  browserpilot session new [--json] [--tab-group <name>] [--tab-group-color <color>]
  browserpilot session list [--json] | update <id> [--tab-group <name>] [--tab-group-color <color>] | reset <id> | close <id>
  browserpilot exec [--json] [-s <id>] [-e '<js>' | -f <script.js|-> | -] [--verbose-errors|--console] [--restricted-sandbox] [--timeout <ms>] [--trace <report.html>]
  browserpilot batch <json|-> [--client <id>] [--tab <id>] [--json] [--snapshot]
      [--operation-id <id>] [--resume-from <step>] [--recover-fields]
      Use an operationId from snapshot --json. With --resume-from, send remaining steps from the failed check or the full plan.
      --snapshot also includes the visible page on a failed check. Keep operation controls out of the workflow file.
      --recover-fields matches uniquely identified native fields remounted during a batch.
  browserpilot batch --status <operationId> [--client <id>] [--tab <id>] [--json]
      Read progress or a prior result without sending steps.
  browserpilot batch --cancel <operationId> [--client <id>] [--tab <id>] [--json]
      Request a stop before the next action. Poll for the final status. An action in progress can finish.
  browserpilot run <flow.json> [--headless | --cdp <url> | --client <id> --tab <id>] [--trace [report.html]] [--open]
  browserpilot codegen [url] [--format playwright|browserpilot|skill|batch] [-o <file>] [--duration <sec>] [--client <id>] [--tab <id>]
      Standalone run --cdp requires one page. For multiple pages use connect-cdp, then --client and --tab.
  browserpilot trace <start|stop|status|open> [path] [--title <str>] [--open] [--json] [--tab <id>]

Session and direct commands accept --browser <name> | --profile <label> | --client <id> to target a browser,
and --tab-group "<name>" (or BROWSERPILOT_TAB_GROUP) for an explicitly named group.
Keep the same --session <id> for follow-ups or to share a task with MCP. Existing tabs stay in place by default.

Direct Quick Commands:
  browserpilot status [--json]
  browserpilot tabs [list|read-all|group|ungroup|organize] [--mode summary|markdown|snapshot] [--strategy domain|topic] [--ids 1,2] [--title <name>] [--color <c>] [--json]
  browserpilot bookmarks [tree|search|add|mkdir|batch|update|move|remove] [--folder <path>] [--parent <id>] [--title <str>] [--url <url>] [--depth <N>] [--folders-only] [--ensure-folder] [--skip-duplicates] [--recursive] [--json]
  browserpilot frames [--tab <id>] [--json]
  browserpilot find "<query>" [--frame <id|name|url|selector> | --main-only] [--limit <N>] [--viewport] [--tab <id>] [--json]
  browserpilot gif <start|frame|stop|clear|status|export> [outputPath] [--label <str>] [--width <N>] [--delay <ms>] [--tab <id>] [--json]
  browserpilot shortcut <list|save|get|run|delete> [name] [flow.json] [--inputs '<json>'] [--code <js>] [--desc <str>] [--json]
      For a local date at run time, use "inputName":"day","datePreset":"yesterday" on a fill step and its checks.
  browserpilot schedule <list|add|remove|run-now> [name] [--every 30m] [--flow <path>] [--shortcut <name>] [--code <js>] [--agent-prompt "<prompt>"] [--agent <id>] [--headed] [--json]
  browserpilot memory <list|get|set|delete|clear> [domain] [key] [value] [--note <str>] [--json]
  browserpilot open <url> [--session <id>] [--new] [--snapshot] [--background] [--no-group] [--tab-group <name>] [--json]
      The Chrome extension prefers an idle exact URL in this window. Keep reused pages open.
      Use --new for a separate copy. Keep --session stable for follow-ups. Parallel sessions use separate groups.
  browserpilot activate [<tabId>] [--tab <id>] [--url <substr>] [--json]
  browserpilot close [<tabId>] [--tab <id>] [--json]
  browserpilot navigate|goto <url> [--snapshot] [--tab <id>] [--json]
  browserpilot back | forward | reload [--ignore-cache] [--tab <id>] [--json]
  browserpilot snapshot [--json] [-i|--interactive] [--viewport] [--max-chars <N>] [--wrap-untrusted] [--tab <id>] [--search <regex>] [--scope <css>] [--frame <frame>] [--full]
  browserpilot markdown [--search <regex>] [--wrap-untrusted] [--full] [--tab <id>] [--json]
  browserpilot html [--selector <css>] [--search <regex>] [--wrap-untrusted] [--full] [--tab <id>] [--json]
  browserpilot click <ref|locator> [--strict] [--timeout <ms>] [--diff] [--force] [--double] [--button left|right|middle] [--modifiers Meta,Shift] [--tab <id>] [--json]
  browserpilot check | uncheck <ref|locator> [--strict] [--timeout <ms>] [--diff] [--force] [--tab <id>] [--json]
  browserpilot fill <ref|locator> <value> [--strict] [--timeout <ms>] [--diff] [--tab <id>] [--json]
  browserpilot fill-form '<json-fields>' [--diff] [--tab <id>] [--json]
  browserpilot select <ref|locator> <val1> [val2...] [--strict] [--timeout <ms>] [--diff] [--tab <id>] [--json]
  browserpilot upload <ref|locator> <file1> [file2...] [--tab <id>] [--json]
  browserpilot key <combo> [--diff] [--down|--up] [--repeat <N>] [--tab <id>] [--json]
  browserpilot hover <ref|locator> [--tab <id>] [--json]
  browserpilot drag <from> <to> [--mode auto|pointer|html5] [--steps <N>] | --points "x1,y1;x2,y2;..." [--tab <id>] [--json]
  browserpilot tap <ref|locator> | --x <N> --y <N> [--diff] [--tab <id>] [--json]
  browserpilot swipe <from> <to> [--steps <N>] [--duration <ms>] [--tab <id>] [--json]
  browserpilot scroll [down|up|left|right] [--until <locator>] [--max-scrolls <N>] [--amount <px>] [--target <ref|sel>] [--diff] [--tab <id>] [--json]
      For virtual lists omit --amount. Use --until 'text=Item' for a substring or 'text="Item"' for whole text including children.
  browserpilot dialog <accept|dismiss> [--prompt <text>] [--auto] [--tab <id>] [--json]
  browserpilot wait [--selector <ref|loc>] [--expected-text <str> | --exact-text <str> | --expected-value <str>] [--json] [--state visible|hidden|attached|detached] [--text <str>] [--gone] [--url <pat>] [--response <url>] [--fn <js>] [--popup] [--frame <f>] [--ms <N>] [--timeout <ms>]
  browserpilot handoff "<message>" [--choices '["A","B"]'] [--timeout <ms>] [--tab <id>] [--json]
  browserpilot clipboard <read|write> [text] [--html <html>] [--tab <id>] [--json]
  browserpilot pdf [outputPath] [--landscape] [--scale <N>] [--pages <range>] [--tab <id>] [--json]
  browserpilot init-script <add|remove|list> [jsOrId] [--run-now] [--tab <id>] [--json]
  browserpilot permissions <grant|reset> [perm1,perm2...] [--origin <url>] [--tab <id>] [--json]
  browserpilot locator <ref|selector> [--tab <id>] [--json]
  browserpilot screenshot [outputPath] [--full-page] [--grid] [--zoom x,y,w,h] [--clip x,y,w,h] [--tab <id>] [--json]
  browserpilot labeled-screenshot [outputPath] [--tab <id>] [--json]
  browserpilot console [--level error] [--search <str>] [--since-last] [--tab <id>] [--json]
  browserpilot network [--failed] [--search <str>] [--request-id <id>] [--tab <id>] [--json]
  browserpilot styles <ref|selector> [--tab <id>] [--json]
  browserpilot react <ref|selector> [--tab <id>] [--json]
  browserpilot eval '<js>' [--frame <frame>] [--tab <id>] [--json]
  browserpilot perf [metrics|heap|trace_start|trace_stop|cpu_start|cpu_stop] [--tab <id>] [--json]
  browserpilot downloads [list|wait|clear] [--dir <path>] [--tab <id>] [--json]
  browserpilot record-actions [start|stop|status|clear|assert_next] [--format all|playwright|browserpilot|skill|batch] [-o <file>] [--tab <id>] [--json]
  browserpilot skill [--path | --raw | --reference]      Read the agent guide or locate the installable skill folder
`

const EXAMPLES: Record<string, string> = {
  click: 'click e3 --strict --diff --json',
  fill: 'fill "#search" "BrowserPilot" --strict --json',
  wait: 'wait --selector "#status" --expected-text "Done" --timeout 5000 --json',
  setup: 'setup --dry-run', doctor: 'doctor --smoke', clients: 'clients --json', tabs: 'tabs list --json',
  snapshot: 'snapshot -i --viewport --json', find: 'find "Search" --json',
  ask: 'ask "Summarize this page" --permission-mode browser-only',
  handoff: `handoff "Which format?" --choices '["CSV","PDF"]' --json`,
  shortcut: 'shortcut list --json', session: 'session list --json',
  batch: 'batch --status <operationId> --json', open: 'open https://example.com --background --json',
  mcp: 'mcp --caps=interaction', frames: 'frames --json',
}

const aliases: Record<string, string> = {
  focus: 'activate', bookmark: 'bookmarks', shortcuts: 'shortcut', schedules: 'schedule',
}

function usageFor(cmd: string): string {
  const name = Object.hasOwn(aliases, cmd) ? aliases[cmd] : cmd
  const entries = REFERENCE.match(/^  browserpilot .*(?:\n      .*)*/gm) ?? []
  const usage = entries.filter(line => line.trim().split(/\s+/)[1].split('|').includes(name))
  if (!usage.length) throw new Error('Unknown command "' + cmd + '". Run "browserpilot --help --all".')
  return usage.join('\n')
}

export function printHelp(cmd?: string, flags: CliFlags = {}) {
  const zh = detectSystemLocale({ flag: flags.lang }) === 'zh'
  const version = 'BrowserPilot v' + BROWSERPILOT_VERSION
  const line = (cn: string, en: string) => zh ? cn : en
  let text: string
  if (cmd) {
    const example = Object.hasOwn(EXAMPLES, cmd) ? EXAMPLES[cmd] : undefined
    text = [version + '  /  ' + cmd, '', line('用法', 'Usage'), usageFor(cmd),
      ...(['ask', 'handoff', 'click', 'fill', 'wait', 'tabs', 'shortcut', 'snapshot', 'find', 'open', 'session', 'batch', 'exec'].includes(cmd)
        ? ['', line('选择浏览器', 'Select a browser') + '   --browser <name> | --profile <label> | --client <id>'] : []),
      ...(cmd === 'wait' ? [line('用 --expected-text 核对是否包含，--exact-text 核对完整文字，--expected-value 核对表单值。完整文字比较会合并空白，区分大小写。',
        'Use --expected-text for a substring, --exact-text for the entire label (case-sensitive, whitespace normalized), or --expected-value for an exact field value.')] : []),
      ...(cmd === 'ask' ? [line('默认仅浏览器。ask 模式在终端确认，auto 或 --local 自动批准本机权限。网页确认规则独立生效。',
        'Default browser-only. Use ask for interactive permissions. auto or --local auto-approves local tools. Page approvals still apply.'),
        line('等待回答时返回 needs_input（退出码 2）。用原权限模式和一次性 replyId 在 15 分钟内回复。',
          'needs_input exits with code 2. Reply within 15 minutes using the original permission mode and the one-use replyId.')] : []),
      ...(cmd === 'handoff' ? [line('让用户在网页上操作，或用 --choices 提供 2 至 6 个选项。返回的 choiceIndex 从 0 开始。回答不代表授权。',
        'Pause for a manual step or offer 2 to 6 options. choiceIndex starts at 0. An answer grants no permission.')] : []),
      ...(example ? ['', line('示例', 'Example'), '  browserpilot ' + example] : []),
    ].join('\n')
  } else if (flags.all) text = REFERENCE.trimEnd()
  else text = [
    version + line('  ·  浏览器控制与自动化', '  ·  Browser control and automation'),
    '', line('首次连接', 'First connection'),
    '  browserpilot setup           ' + line('安装本地连接服务', 'Set up the local bridge'),
    '  browserpilot doctor --smoke  ' + line('打开临时示例页验证读取', 'Verify a temporary local page'),
    '', line('日常操作', 'Common commands'),
    '  browserpilot clients         ' + line('查看已连接的浏览器', 'List connected browsers'),
    '  browserpilot tabs --json     ' + line('查看标签页和编号', 'List tabs and IDs'),
    '  browserpilot snapshot -i     ' + line('查找可交互元素', 'List interactive elements'),
    '  browserpilot ask "<prompt>"  ' + line('让本地 Agent 执行任务', 'Ask a local agent'),
    '  browserpilot shortcut list   ' + line('查看已保存的快捷流', 'List saved flows'),
    '', line('更多命令', 'More commands'),
    '  open · find · click · fill · wait · batch · exec · run · trace · mcp',
    '  browserpilot <command> --help   ' + line('查看用法', 'Command help'),
    '  browserpilot --help --all       ' + line('完整命令列表', 'Full reference'),
  ].join('\n')
  console.log(flags.json ? JSON.stringify({ command: cmd, help: text }) : text)
}
