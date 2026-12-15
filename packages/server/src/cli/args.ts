import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BROWSERPILOT_VERSION, type TabGroupColor } from '@browserpilot/protocol'

export type CliFlags = Record<string, string | boolean>

/** Shared by the CLI entrypoint and shortcut dispatch tests so target aliases cannot diverge. */
export function resolveCliTarget(flags: CliFlags): {
  tabId?: number
  sessionId?: string
  clientId?: string
  tabGroup?: string
  tabGroupColor?: TabGroupColor
} {
  for (const key of ['client', 'browser', 'profile', 'session', 's']) {
    const value = flags[key]
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
      throw new Error(`Missing value for ${key === 's' ? '-s' : '--' + key}`)
    }
  }
  if (flags.tab !== undefined &&
      (typeof flags.tab !== 'string' || !/^\d+$/.test(flags.tab) || !Number.isSafeInteger(Number(flags.tab)))) {
    throw new Error(`Invalid tabId: "${flags.tab}". Use --tab <id> from browserpilot tabs.`)
  }
  const rawGroup =
    typeof flags['tab-group'] === 'string'
      ? flags['tab-group']
      : typeof flags.group === 'string'
        ? flags.group
        : process.env.BROWSERPILOT_TAB_GROUP
  const tabGroup = rawGroup?.trim() || undefined
  const tabGroupColor =
    typeof flags['tab-group-color'] === 'string' && flags['tab-group-color'].trim()
      ? (flags['tab-group-color'].trim() as TabGroupColor)
      : undefined
  return {
    clientId: typeof flags.client === 'string' ? flags.client
      : typeof flags.browser === 'string' ? flags.browser
        : typeof flags.profile === 'string' ? flags.profile : undefined,
    tabId: typeof flags.tab === 'string' ? Number(flags.tab) : undefined,
    sessionId: typeof flags.s === 'string' ? flags.s : typeof flags.session === 'string' ? flags.session : undefined,
    ...(tabGroup ? { tabGroup } : {}),
    ...(tabGroupColor ? { tabGroupColor } : {}),
  }
}

export function resolveServerEntryDir(metaUrl: string): string {
  const dir = path.dirname(fileURLToPath(metaUrl))
  const base = path.basename(dir)
  if (base === 'cli' || base === 'chunks') {
    return path.dirname(dir)
  }
  return dir
}

export async function getExtensionDistPath(metaUrl = import.meta.url): Promise<string> {
  const entryDir = resolveServerEntryDir(metaUrl)
  const bundled = path.resolve(entryDir, '..', 'extension')
  try {
    await fs.access(path.join(bundled, 'manifest.json'))
    return bundled
  } catch {
    return path.resolve(entryDir, '..', '..', 'extension', 'dist')
  }
}

const BOOLEAN_FLAGS = new Set([
  'headless',
  'headed',
  'ephemeral',
  'json',
  'snapshot',
  'recover-fields',
  'open',
  'viewport',
  'viewport-only',
  'interactive',
  'full',
  'diff',
  'wrap-untrusted',
  'no-connect',
  'dry-run',
  'check',
  'smoke',
  'show-token',
  'verbose',
  'http',
  'force',
  'strict',
  'double',
  'auto',
  'gone',
  'popup',
  'landscape',
  'full-page',
  'grid',
  'failed',
  'since-last',
  'run-now',
  'restricted-sandbox',
  'ignore-cache',
  'no-extension',
  'no-background',
  'background',
  'no-group',
  'verbose-errors',
  'console',
  'no-screenshots',
  'no-snapshots',
  'no-network-bodies',
  'no-mask-passwords',
  'no-click-indicators',
  'no-labels',
  'no-progress',
  'collapsed',
  'collapse-others',
  'down',
  'up',
  'local',
  'close-opened',
  'keep-attached',
  'hook-json',
  'quiet',
  'owner-auth',
  'require-owner-auth',
  'enable',
  'help',
  'version',
])

export function parseFlags(argv: string[]): { positional: string[]; flags: CliFlags } {
  const positional: string[] = []
  const flags: CliFlags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1)
      } else {
        const key = arg.slice(2)
        const next = argv[i + 1]
        if (!BOOLEAN_FLAGS.has(key) && next && (next === '-' || !next.startsWith('-'))) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      }
    } else if (arg.startsWith('-') && arg.length === 2) {
      const key = arg.slice(1)
      const next = argv[i + 1]
      if (key !== 'i' && key !== 'h' && key !== 'v' && next && (next === '-' || !next.startsWith('-'))) {
        flags[key] = next
        i++
      } else {
        flags[key] = true
      }
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

export function parseRect(raw: unknown): { x: number; y: number; width: number; height: number } | undefined {
  if (typeof raw !== 'string') return undefined
  const nums = raw.split(',').map((s) => Number(s.trim()))
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
    throw new Error(`Expected x,y,width,height numeric tuple, got "${raw}"`)
  }
  return { x: nums[0], y: nums[1], width: nums[2], height: nums[3] }
}

export function printToolOutput(res: {
  content: Array<{ type: string; text?: string; mimeType?: string }>
  isError?: boolean
}): void {
  for (const item of res.content) {
    if (item.type === 'text' && item.text) {
      if (res.isError) console.error(item.text)
      else console.log(item.text)
    } else if (item.type === 'image') {
      console.log(`[image ${item.mimeType}]`)
    }
  }
  if (res.isError) process.exitCode = 1
}

export function printHelp(): void {
  console.log(`BrowserPilot v${BROWSERPILOT_VERSION} — Zero-Click Pure-CDP Browser Control & DevTools CLI

Usage:
  browserpilot setup [--extension-id <id>] [--dry-run] [--lang zh|en] [--verbose] [--show-token]
      Sync the extension and register Native Messaging. Preview without writes with --dry-run.
  browserpilot doctor [--json] [--lang zh|en] [--check | --smoke] [--client <id>]
      Check connection readiness with --check, or verify a temporary local demo page with --smoke.
  browserpilot daemon start | stop | restart | status | run | use <client|browser> | install-service | uninstall-service
  browserpilot clients                                   List connected browsers/profiles (* = active default)
  browserpilot agents [test <id>] [--json]               Detect or connectivity-test local CLI agents (ACP / JSONL / custom)
  browserpilot ask "<prompt>" [--agent <id>] [--local] [--client <id>] [--tab <id>] [-s <id>]  Ask a local CLI agent to act on Chrome
  browserpilot mcp [--full] [--caps <groups>] [--http [--port 19889]] [--cdp <url>]  Start MCP server (stdio or Streamable HTTP)
  browserpilot hook turn-ended [--session <id>] [--close-opened] [--keep-attached]   Clean up attached tabs at end of an agent turn
  browserpilot hook print <claude|codex|antigravity|all> [--close-opened]            Print copy-pasteable host Stop hook snippet
  browserpilot trust <list|add|remove|init-auth|auth> [domain|on|off|status]         Manage trusted domains & optional macOS Touch ID gate
  browserpilot connect-cdp <url>                         Attach daemon directly to a --remote-debugging-port Chrome
  browserpilot launch [--headless] [--port N] [--profile <dir>|--ephemeral] | status | stop  Launch/manage isolated Chrome for CI & local dev
  browserpilot browser start [--headless] [--cdp-port N] Launch Chrome/Chrome for Testing with BrowserPilot ready

Stateful Sessions, Replay, Codegen & Visual Trace:
  browserpilot session new [--tab-group <name>] [--tab-group-color <color>]
  browserpilot session list | update <id> [--tab-group <name>] [--tab-group-color <color>] | reset <id> | close <id>
  browserpilot exec [-s <id>] [-e '<js>' | -f <script.js|-> | -] [--verbose-errors|--console] [--restricted-sandbox] [--timeout <ms>] [--trace <report.html>]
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
and --tab-group "<task>" (or BROWSERPILOT_TAB_GROUP) to name the Chrome Tab Group after the current task.

Direct Quick Commands:
  browserpilot status
  browserpilot tabs [list|read-all|group|ungroup|organize] [--mode summary|markdown|snapshot] [--strategy domain|topic] [--ids 1,2] [--title <name>] [--color <c>]
  browserpilot frames [--tab <id>]
  browserpilot find "<query>" [--limit <N>] [--viewport] [--tab <id>] [--json]
  browserpilot gif <start|frame|stop|clear|status|export> [outputPath] [--label <str>] [--width <N>] [--delay <ms>] [--tab <id>]
  browserpilot shortcut <list|save|get|run|delete> [name] [flow.json] [--code <js>] [--desc <str>]
  browserpilot schedule <list|add|remove|run-now> [name] [--every 30m] [--flow <path>] [--shortcut <name>] [--code <js>] [--agent-prompt "<prompt>"] [--agent <id>] [--headed]
  browserpilot memory <list|get|set|delete|clear> [domain] [key] [value] [--note <str>]
  browserpilot open <url> [--snapshot] [--background] [--no-group] [--tab-group <name>] [--json]
  browserpilot activate [<tabId>] [--tab <id>] [--url <substr>] [--json]
  browserpilot close [<tabId>] [--tab <id>]
  browserpilot navigate|goto <url> [--snapshot] [--tab <id>] [--json]
  browserpilot back | forward | reload [--ignore-cache] [--tab <id>]
  browserpilot snapshot [--json] [-i|--interactive] [--viewport] [--max-chars <N>] [--wrap-untrusted] [--tab <id>] [--search <regex>] [--scope <css>] [--frame <frame>] [--full]
  browserpilot markdown [--search <regex>] [--wrap-untrusted] [--full] [--tab <id>]
  browserpilot html [--selector <css>] [--search <regex>] [--wrap-untrusted] [--full] [--tab <id>]
  browserpilot click <ref|locator> [--diff] [--force] [--double] [--button left|right|middle] [--modifiers Meta,Shift] [--tab <id>]
  browserpilot check | uncheck <ref|locator> [--strict] [--timeout <ms>] [--diff] [--force] [--tab <id>]
  browserpilot fill <ref|locator> <value> [--strict] [--timeout <ms>] [--diff] [--tab <id>]
  browserpilot fill-form '<json-fields>' [--diff] [--tab <id>]
  browserpilot select <ref|locator> <val1> [val2...] [--strict] [--timeout <ms>] [--diff] [--tab <id>]
  browserpilot upload <ref|locator> <file1> [file2...] [--tab <id>]
  browserpilot key <combo> [--diff] [--down|--up] [--repeat <N>] [--tab <id>]
  browserpilot hover <ref|locator> [--tab <id>]
  browserpilot drag <from> <to> [--mode auto|pointer|html5] [--steps <N>] | --points "x1,y1;x2,y2;..." [--tab <id>]
  browserpilot tap <ref|locator> | --x <N> --y <N> [--diff] [--tab <id>]
  browserpilot swipe <from> <to> [--steps <N>] [--duration <ms>] [--tab <id>]
  browserpilot scroll [down|up|left|right] [--until <locator>] [--max-scrolls <N>] [--amount <px>] [--target <ref|sel>] [--diff] [--tab <id>]
  browserpilot dialog <accept|dismiss> [--prompt <text>] [--auto] [--tab <id>]
  browserpilot wait [--selector <ref|loc>] [--expected-text <str> | --expected-value <str>] [--json] [--state visible|hidden|attached|detached] [--text <str>] [--gone] [--url <pat>] [--response <url>] [--fn <js>] [--popup] [--frame <f>] [--ms <N>] [--timeout <ms>]
  browserpilot handoff "<message>" [--timeout <ms>] [--tab <id>]
  browserpilot clipboard <read|write> [text] [--html <html>] [--tab <id>]
  browserpilot pdf [outputPath] [--landscape] [--scale <N>] [--pages <range>] [--tab <id>]
  browserpilot init-script <add|remove|list> [jsOrId] [--run-now] [--tab <id>]
  browserpilot permissions <grant|reset> [perm1,perm2...] [--origin <url>] [--tab <id>]
  browserpilot locator <ref|selector> [--tab <id>]
  browserpilot screenshot [outputPath] [--full-page] [--grid] [--zoom x,y,w,h] [--clip x,y,w,h] [--tab <id>]
  browserpilot labeled-screenshot [outputPath] [--tab <id>]
  browserpilot console [--level error] [--search <str>] [--since-last] [--tab <id>]
  browserpilot network [--failed] [--search <str>] [--request-id <id>] [--tab <id>]
  browserpilot styles <ref|selector> [--tab <id>]
  browserpilot react <ref|selector> [--tab <id>]
  browserpilot eval '<js>' [--frame <frame>] [--tab <id>]
  browserpilot perf [metrics|heap|trace_start|trace_stop|cpu_start|cpu_stop] [--tab <id>]
  browserpilot downloads [list|wait|clear] [--dir <path>] [--tab <id>]
  browserpilot record-actions [start|stop|status|clear|assert_next] [--format all|playwright|browserpilot|skill|batch] [-o <file>] [--tab <id>]
  browserpilot skill [--path | --raw | --reference]      Read the agent guide or locate the installable skill folder
`)
}
