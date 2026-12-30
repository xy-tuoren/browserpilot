import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createDemoVideo, renderTraceViewerHtml, type ExecSandboxMode, type PdfOptions } from '@browserpilot/core'
import {
  bindShortcutInputs,
  isChatCommandName,
  SHORTCUT_DATE_PRESETS,
  shortcutInputNames,
  shortcutStepIssue,
  validateShortcutTemplate,
  type BookmarkBatchItemInput,
  type BookmarkBatchResult,
  type BookmarkNode,
  type ShortcutIssue,
  type TabGroupColor,
  type TraceData,
} from '@browserpilot/protocol'
import { runWorkflowOnTab, type ReplayFlowStep } from '../workflow.js'
import { addSchedule, executeScheduledTask, listSchedules, removeSchedule, toggleSchedule } from '../scheduler.js'
import {
  clearSiteMemories,
  deleteShortcut,
  deleteSiteMemory,
  getShortcut,
  getSiteMemory,
  listShortcuts,
  listSiteMemories,
  sanitizeShortcutName,
  saveShortcut,
  setSiteMemory,
} from '../shortcuts-memory.js'
import { enforceActionApproval } from './guardrails.js'
import { textResult, type ToolDefinition, type ToolDispatchContext, type ToolExecutionResult } from './types.js'

// The sandbox keeps mutable state and a last-used tab. Use the same task
// boundary as browser_open_tab, without exposing conversation IDs in traces.
function scriptSession(sessionId?: string, task?: string): string {
  if (sessionId || !task) return sessionId || 'default'
  return 'task-' + createHash('sha256').update(task).digest('hex').slice(0, 24)
}

export const CONTEXT_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'browser_clipboard',
    description: 'Read from or write plain text / rich HTML to the browser clipboard (great for pasting formatted content into Notion/Feishu/Docs via Cmd+V).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'write'] },
        text: { type: 'string', description: 'Plain text to copy when action=write' },
        html: { type: 'string', description: 'Optional rich HTML alongside plain text when action=write' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_pdf',
    description: 'Export the current page to a PDF file via CDP Page.printToPDF.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Output .pdf file path' },
        landscape: { type: 'boolean' },
        printBackground: { type: 'boolean' },
        displayHeaderFooter: { type: 'boolean' },
        scale: { type: 'number' },
        paperWidth: { type: 'number' },
        paperHeight: { type: 'number' },
        pageRanges: { type: 'string', description: 'e.g. "1-3, 5"' },
        preferCSSPageSize: { type: 'boolean' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_init_script',
    description: 'Add, remove, or list persistent initialization scripts that run before any page JavaScript on future navigations.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'remove', 'list'] },
        script: { type: 'string', description: 'JavaScript source to inject when action=add' },
        runNow: { type: 'boolean', description: 'Also execute immediately on the current page when action=add' },
        id: { type: 'string', description: 'Script identifier returned by add, required when action=remove' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_permissions',
    description: 'Grant or reset browser permissions (clipboard-read, clipboard-write, geolocation, notifications, camera, microphone) for the current or explicit origin.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['grant', 'reset'] },
        permissions: { type: 'array', items: { type: 'string' } },
        origin: { type: 'string' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_emulate',
    description: 'Emulate viewport size, mobile, color scheme (dark/light), CPU throttling, network preset, user-agent, timezone, locale, or geolocation.',
    inputSchema: {
      type: 'object',
      properties: {
        width: { type: 'number' },
        height: { type: 'number' },
        deviceScaleFactor: { type: 'number' },
        mobile: { type: 'boolean' },
        colorScheme: { type: 'string', enum: ['light', 'dark', 'no-preference'] },
        cpuThrottlingRate: { type: 'number' },
        networkPreset: { type: 'string', enum: ['online', 'offline', 'slow-3g', 'fast-3g', '4g'] },
        userAgent: { type: 'string' },
        timezone: { type: 'string' },
        locale: { type: 'string' },
        latitude: { type: 'number' },
        longitude: { type: 'number' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_cookies',
    description: 'Safe page-scoped cookie operations (get, set, delete). Never clears profile-wide browser cookies.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set', 'delete'] },
        name: { type: 'string' },
        value: { type: 'string' },
        domain: { type: 'string' },
        url: { type: 'string' },
        path: { type: 'string' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_storage',
    description: 'Read, write, or clear localStorage or sessionStorage on the current origin.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['local', 'session'] },
        action: { type: 'string', enum: ['get', 'set', 'clear'] },
        key: { type: 'string' },
        value: { type: 'string' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['kind', 'action'],
    },
  },
  {
    name: 'browser_record',
    description:
      'Record the active tab as an MP4, WebM, or animated GIF via CDP screencast + ffmpeg (optional page audio capture), or create a smart idle-sped-up demo video/GIF.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop', 'cancel', 'create_demo'] },
        outputPath: { type: 'string' },
        recordingPath: { type: 'string' },
        frameRate: { type: 'number' },
        audio: { type: 'boolean', description: 'Tap page <audio>/<video>/AudioContext into the recording (default false)' },
        speed: { type: 'number', description: 'Speed multiplier for idle gaps (default 6 when actionTimestamps given, else 2)' },
        durationMs: { type: 'number' },
        actionTimestamps: { type: 'array', items: { type: 'number' }, description: 'Timestamps from stop() so only idle gaps are sped up while interactions stay 1x' },
        paddingMs: { type: 'number' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_gif',
    description:
      'Record step-by-step browser interactions into a crisp shareable animated GIF with optional click indicators, bilingual action caption pills, and step progress bar (works with ffmpeg OR built-in zero-dependency GIF89a encoder).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'frame', 'stop', 'clear', 'status', 'export'] },
        label: { type: 'string', description: 'Caption label when action=frame' },
        outputPath: { type: 'string', description: 'Output .gif file path when action=export' },
        width: { type: 'number', description: 'Output GIF width in px (default 800)' },
        delayMs: { type: 'number', description: 'Frame delay in ms (default 900)' },
        showClickIndicators: { type: 'boolean', description: 'Overlay click rings at interaction points (default true)' },
        showActionLabels: { type: 'boolean', description: 'Overlay action caption pill on each frame (default true)' },
        showProgressBar: { type: 'boolean', description: 'Overlay step progress bar (default true)' },
        loop: { type: 'number', description: 'Loop count (0 = infinite, default 0)' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_shortcuts',
    description:
      'Manage local /name flows. Omit steps on save to use this chat turn’s captured actions.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'save', 'get', 'run', 'delete'] },
        name: { type: 'string', description: 'ASCII /command slug (e.g. "daily-check"); use "description" for Chinese titles' },
        inputs: { type: 'object', description: 'Manual inputName fields only' },
        description: { type: 'string', description: 'Side panel title (any language)' },
        steps: { type: 'array', items: { type: 'object' }, description:
          'Replace a value with inputName. For local YYYY-MM-DD share inputName and datePreset with linked checks. ' +
          'Rules (Monday first): ' + SHORTCUT_DATE_PRESETS.join(', ') },
        code: { type: 'string', description: 'Exec JS snippet (requires Allow Local Tools)' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_schedule',
    description:
      'Create, list, remove, or immediately trigger recurring scheduled browser tasks persisted in ~/.browserpilot/schedules.json and run automatically by the BrowserPilot daemon.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove', 'toggle', 'run_now'] },
        name: { type: 'string', description: 'Task name (or id for remove / toggle / run_now)' },
        id: { type: 'string', description: 'Task ID for remove / toggle / run_now' },
        every: { type: 'string', description: 'Recurring interval (e.g. "15m", "1h", "24h")' },
        flowPath: { type: 'string', description: 'Path to a workflow flow.json file' },
        shortcut: { type: 'string', description: 'Name of a saved BrowserPilot shortcut to run' },
        code: { type: 'string', description: 'Inline BrowserPilot exec JS code to run' },
        agentPrompt: { type: 'string', description: 'Natural-language prompt to run via a local CLI agent (ACP/JSONL/Stdio)' },
        agentId: { type: 'string', description: 'Optional local CLI agent adapter ID (e.g. "agy-acp", "claude-code")' },
        enabled: { type: 'boolean', description: 'Explicit enabled state when action=toggle' },
        headless: { type: 'boolean', description: 'Run in isolated headless Chrome (default true)' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_memory',
    description:
      'Local-first per-domain Browser Memory (~/.browserpilot/memory.json): store, retrieve, list, or delete site-specific notes, verified selectors, and user preferences with zero cloud upload.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set', 'list', 'delete', 'clear'] },
        domain: { type: 'string', description: 'Hostname or URL (defaults to current tab hostname if omitted)' },
        key: { type: 'string', description: 'Memory key (e.g. "login_selector", "preferred_currency")' },
        value: { type: 'string', description: 'Memory value to store when action=set' },
        note: { type: 'string', description: 'Optional context note when action=set' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_bookmarks',
    description:
      'Manage Chrome bookmarks (tree, search, create, batch_create with dedupe/auto-folder, update, move, remove; syncs with Google Account).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['tree', 'search', 'create', 'create_folder', 'batch_create', 'update', 'move', 'remove'],
        },
        id: { type: 'string' },
        parentId: { type: 'string' },
        folderPath: { type: 'string', description: 'e.g. "书签栏/设计/动效"' },
        title: { type: 'string' },
        url: { type: 'string' },
        query: { type: 'string' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              url: { type: 'string' },
              parentId: { type: 'string' },
              folderPath: { type: 'string' },
              index: { type: 'number' },
            },
            required: ['title'],
          },
        },
        index: { type: 'number' },
        maxDepth: { type: 'number' },
        foldersOnly: { type: 'boolean' },
        limit: { type: 'number' },
        ensureFolder: { type: 'boolean', description: 'Auto-create missing folders' },
        skipDuplicates: { type: 'boolean', description: 'Skip duplicate URLs' },
        dedupeScope: { type: 'string', enum: ['global', 'folder'] },
        recursive: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_downloads',
    description: 'Configure download directory, list downloads, or wait for a file download to finish and return its local file path.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['configure', 'list', 'wait', 'clear'] },
        downloadDir: { type: 'string', description: 'Target folder for Direct CDP downloads' },
        filenamePattern: { type: 'string', description: 'Optional substring/regex to match downloaded filename' },
        timeoutMs: { type: 'number' },
        sinceTimestamp: { type: 'number' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_action_recorder',
    description:
      'Record live user interactions (clicks, dblclicks, checks, fills, selects, keys, scrolls, navigations, and Alt+Shift+Click assertions) across Shadow DOM & iframes, and generate Playwright TS, BrowserPilot JS, browser_batch JSON, or Agent Skill Markdown.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop', 'status', 'clear', 'assert_next'] },
        recordingId: { type: 'string', description: 'Check that this is still the recording returned by start' },
        maskPasswords: { type: 'boolean', description: 'Mask password inputs as <REDACTED_PASSWORD> (default true)' },
        format: {
          type: 'string',
          enum: ['all', 'playwright', 'browserpilot', 'script', 'batch', 'skill'],
          description: 'Output format on stop (default "all")',
        },
        outputPath: { type: 'string', description: 'Optional file path to save generated code on stop' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_trace',
    description:
      'Start, stop, check status of, or open an interactive Playwright-style HTML Trace Viewer capturing Before/After screenshots, click reticle & bounding boxes, DOM snapshots, Console logs, and Network requests (+ API response previews) for every browser action.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop', 'status', 'open'] },
        title: { type: 'string', description: 'Optional trace report title when action=start' },
        path: { type: 'string', description: 'Output .html / .json file path on stop, or input file path on open' },
        format: { type: 'string', enum: ['html', 'json'] },
        screenshots: { type: 'boolean', description: 'Capture Before/After screenshots per step (default true)' },
        snapshots: { type: 'boolean', description: 'Capture compact AX/DOM summary per step (default true)' },
        networkBodies: { type: 'boolean', description: 'Capture XHR/Fetch response body previews (default true)' },
        openViewer: { type: 'boolean', description: 'Automatically open the interactive Trace Viewer in Chrome on stop' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_exec',
    description:
      'Execute a multi-step async JavaScript snippet inside an isolated stateful session sandbox with helpers (state, tabs, locator, route, waitForFileChooser, trace, actionRecorder, snapshot, screenshot, cleanHTML, markdown, inspect, getLatestLogs, getNetwork, getStyles, getReactInfo, cdp).',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        sessionId: { type: 'string', description: 'Reuse this session for script state across clients. Otherwise state follows the current task.' },
        tabId: { type: 'number' },
        tabGroup: {
          type: 'string',
          description: 'Omit unless the user requests a separate group.',
        },
        timeoutMs: { type: 'number' },
        tracePath: {
          type: 'string',
          description: 'Save a trace (.html or .json) even on failure',
        },
        sandboxMode: {
          type: 'string',
          enum: ['standard', 'restricted'],
          description: 'Optional sandbox policy ("restricted" blocks fs/child_process/net require() calls)',
        },
        verboseErrors: {
          type: 'boolean',
          description:
            'Include console/CSP errors on success (default summary only)',
        },
      },
      required: ['code'],
    },
  },
]

function formatBookmarkTreeLines(nodes: BookmarkNode[], depth = 0): string[] {
  const lines: string[] = []
  const indent = '  '.repeat(depth)
  for (const node of nodes) {
    if (node.url !== undefined) {
      lines.push(`${indent}- [${node.id}] ${node.title || '(untitled)'} — ${node.url}`)
    } else {
      const childList = node.children ?? []
      const folderCount = childList.filter((c) => c.url === undefined).length
      const urlCount = childList.filter((c) => c.url !== undefined).length
      const stats = childList.length > 0 ? ` (${urlCount} urls, ${folderCount} folders)` : ''
      const syncTag = node.syncing ? ' [synced]' : ''
      lines.push(`${indent}[Folder ${node.id}] ${node.title || '(root)'}${syncTag}${stats}`)
      if (childList.length > 0) {
        lines.push(...formatBookmarkTreeLines(childList, depth + 1))
      }
    }
  }
  return lines
}

export async function executeContextTool(
  ctx: ToolDispatchContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolExecutionResult | null> {
  const { manager, sessionId, explicitTabId, resolveTab, groupTask, groupTaskLabel } = ctx

  switch (name) {
    case 'browser_clipboard': {
      const tab = await resolveTab()
      const action = String(args.action)
      if (action === 'read') {
        const data = await tab.page.readClipboard()
        return textResult(data.html ? `Text:\n${data.text}\n\nHTML:\n${data.html}` : data.text, { ...data })
      }
      if (action === 'write') {
        await tab.page.writeClipboard(String(args.text ?? ''), args.html as string | undefined)
        return textResult(`Copied ${String(args.text ?? '').length} char(s)${args.html ? ' (+ HTML)' : ''} to clipboard`)
      }
      throw new Error(`Unsupported clipboard action: ${action}`)
    }

    case 'browser_pdf': {
      const tab = await resolveTab()
      const pdf = await tab.page.printToPDF({
        path: args.path as string | undefined,
        landscape: args.landscape as boolean | undefined,
        printBackground: args.printBackground as boolean | undefined,
        displayHeaderFooter: args.displayHeaderFooter as boolean | undefined,
        scale: args.scale as number | undefined,
        paperWidth: args.paperWidth as number | undefined,
        paperHeight: args.paperHeight as number | undefined,
        pageRanges: args.pageRanges as string | undefined,
        preferCSSPageSize: args.preferCSSPageSize as boolean | undefined,
      } as PdfOptions)
      return textResult(
        pdf.path
          ? `Saved PDF to ${pdf.path} (${(pdf.sizeBytes / 1024).toFixed(1)} KB)`
          : `Generated PDF (${(pdf.sizeBytes / 1024).toFixed(1)} KB, base64 length ${pdf.base64.length})`,
        { path: pdf.path, sizeBytes: pdf.sizeBytes },
      )
    }

    case 'browser_init_script': {
      const tab = await resolveTab()
      const action = String(args.action)
      if (action === 'add') {
        const entry = await tab.page.addInitScript(String(args.script ?? ''), { runNow: Boolean(args.runNow) })
        return textResult(`Added init script [${entry.id}]: ${entry.preview}`, { entry })
      }
      if (action === 'remove') {
        const removed = await tab.page.removeInitScript(String(args.id ?? ''))
        return textResult(removed ? `Removed init script [${args.id}]` : `Init script [${args.id}] removed from CDP`)
      }
      if (action === 'list') {
        const list = tab.page.listInitScripts()
        return textResult(
          list.length ? list.map((s) => `[${s.id}] ${s.preview}`).join('\n') : '(no active init scripts)',
          { scripts: list },
        )
      }
      throw new Error(`Unsupported init_script action: ${action}`)
    }

    case 'browser_permissions': {
      const tab = await resolveTab()
      const action = String(args.action)
      if (action === 'grant') {
        const perms = (args.permissions as string[]) ?? []
        await tab.page.grantPermissions(perms, args.origin as string | undefined)
        return textResult(`Granted permissions: ${perms.join(', ')}`)
      }
      if (action === 'reset') {
        await tab.page.resetPermissions()
        return textResult('Reset browser permissions')
      }
      throw new Error(`Unsupported permissions action: ${action}`)
    }

    case 'browser_emulate': {
      const tab = await resolveTab()
      await tab.page.emulate({
        width: args.width as number | undefined,
        height: args.height as number | undefined,
        deviceScaleFactor: args.deviceScaleFactor as number | undefined,
        mobile: args.mobile as boolean | undefined,
        colorScheme: args.colorScheme as 'light' | 'dark' | 'no-preference' | undefined,
        cpuThrottlingRate: args.cpuThrottlingRate as number | undefined,
        networkPreset: args.networkPreset as 'online' | 'offline' | 'slow-3g' | 'fast-3g' | '4g' | undefined,
        userAgent: args.userAgent as string | undefined,
        timezone: args.timezone as string | undefined,
        locale: args.locale as string | undefined,
        geolocation:
          typeof args.latitude === 'number' && typeof args.longitude === 'number'
            ? { latitude: args.latitude, longitude: args.longitude }
            : undefined,
      })
      return textResult('Emulation settings applied')
    }

    case 'browser_cookies': {
      const tab = await resolveTab()
      const action = String(args.action)
      await enforceActionApproval(tab, { action: 'cookies', detail: `cookies.${action}(${String(args.name ?? args.url ?? 'page')})` }, ctx)
      if (action === 'get') {
        const cookies = await tab.page.getCookies(args.url ? [String(args.url)] : undefined)
        return textResult(JSON.stringify(cookies, null, 2))
      }
      if (action === 'set') {
        await tab.page.setCookie({
          name: String(args.name),
          value: String(args.value ?? ''),
          url: args.url as string | undefined,
          domain: args.domain as string | undefined,
          path: args.path as string | undefined,
        })
        return textResult(`Set cookie "${args.name}"`)
      }
      if (action === 'delete') {
        await tab.page.deleteCookies(String(args.name), {
          url: args.url as string | undefined,
          domain: args.domain as string | undefined,
          path: args.path as string | undefined,
        })
        return textResult(`Deleted cookie "${args.name}"`)
      }
      throw new Error(`Unknown cookies action: ${action}`)
    }

    case 'browser_storage': {
      const tab = await resolveTab()
      const kind = args.kind === 'session' ? 'session' : 'local'
      const action = String(args.action)
      await enforceActionApproval(tab, { action: 'storage', detail: `${kind}Storage.${action}(${String(args.key ?? '')})` }, ctx)
      if (action === 'get') return textResult(JSON.stringify(await tab.page.getStorage(kind), null, 2))
      if (action === 'set') {
        await tab.page.setStorage(kind, String(args.key), String(args.value ?? ''))
        return textResult(`Set ${kind}Storage["${args.key}"]`)
      }
      if (action === 'clear') {
        await tab.page.clearStorage(kind)
        return textResult(`Cleared ${kind}Storage`)
      }
      throw new Error(`Unknown storage action: ${action}`)
    }

    case 'browser_record': {
      const tab = await resolveTab()
      const action = String(args.action)
      if (action === 'start') {
        const out = await tab.recorder.start({
          outputPath: String(args.outputPath ?? `./browserpilot-recording-${Date.now()}.mp4`),
          frameRate: args.frameRate as number | undefined,
          audio: args.audio as boolean | undefined,
        })
        return textResult(`Recording started -> ${out.outputPath}${out.audio ? ' (audio tap enabled)' : ''}`)
      }
      if (action === 'stop') {
        const res = await tab.recorder.stop()
        return textResult(JSON.stringify(res, null, 2))
      }
      if (action === 'cancel') {
        await tab.recorder.cancel()
        return textResult('Recording cancelled')
      }
      if (action === 'create_demo') {
        const out = await createDemoVideo({
          recordingPath: String(args.recordingPath),
          outputPath: args.outputPath as string | undefined,
          speed: args.speed as number | undefined,
          durationMs: args.durationMs as number | undefined,
          actionTimestamps: args.actionTimestamps as number[] | undefined,
          paddingMs: args.paddingMs as number | undefined,
        })
        return textResult(`Created demo video -> ${out}`)
      }
      throw new Error(`Unknown record action: ${action}`)
    }

    case 'browser_gif': {
      const tab = await resolveTab()
      const action = String(args.action)
      if (action === 'start') {
        const res = await tab.gif.start({ clearExisting: true, captureInitial: true })
        return textResult(`GIF recording started (${res.frameCount} initial frame captured)`, res)
      }
      if (action === 'frame') {
        const frame = await tab.gif.captureFrame(typeof args.label === 'string' ? args.label : 'Step')
        if (!frame) throw new Error('Failed to capture GIF frame')
        return textResult(`Captured GIF frame #${frame.index}: ${frame.label}`, { index: frame.index, label: frame.label })
      }
      if (action === 'stop') {
        const res = tab.gif.stop()
        return textResult(`GIF recording paused (${res.frameCount} frame(s) buffered)`, res)
      }
      if (action === 'clear') {
        tab.gif.clear()
        return textResult('Cleared GIF recording buffer')
      }
      if (action === 'status') {
        const st = tab.gif.getStatus()
        return textResult(JSON.stringify(st, null, 2), st)
      }
      if (action === 'export') {
        const out = await tab.gif.export({
          outputPath: typeof args.outputPath === 'string' ? args.outputPath : undefined,
          width: typeof args.width === 'number' ? args.width : undefined,
          delayMs: typeof args.delayMs === 'number' ? args.delayMs : undefined,
          showClickIndicators: args.showClickIndicators as boolean | undefined,
          showActionLabels: args.showActionLabels as boolean | undefined,
          showProgressBar: args.showProgressBar as boolean | undefined,
          loop: typeof args.loop === 'number' ? args.loop : undefined,
        })
        return textResult(
          `Exported animated GIF -> ${out.path} (${out.frameCount} frame(s), ${out.width}x${out.height}, ${(out.sizeBytes / 1024).toFixed(1)} KB, encoder=${out.encoder})`,
          { ...out },
        )
      }
      throw new Error(`Unknown browser_gif action: ${action}`)
    }

    case 'browser_shortcuts': {
      const action = String(args.action)
      if (action === 'list') {
        const items = await listShortcuts()
        if (!items.length) return textResult('(no saved shortcuts)', { shortcuts: [] })
        const lines = items.map(
          (s) => `/${s.name} — ${s.description || (s.steps ? `${s.steps.length} step(s)` : 'JS script')}`,
        )
        return textResult(lines.join('\n'), { shortcuts: items })
      }
      if (action === 'get') {
        const sc = await getShortcut(String(args.name ?? ''))
        if (!sc) throw new Error(`Shortcut "${args.name}" not found`)
        return textResult(JSON.stringify(sc, null, 2), { shortcut: sc })
      }
      if (action === 'save') {
        const rawName = String(args.name ?? '').trim()
        if (!rawName) {
          throw new Error('Missing required parameter "name" for browser_shortcuts (save).')
        }
        let slug: string
        try {
          slug = sanitizeShortcutName(rawName)
        } catch {
          throw new Error(
            `Invalid shortcut command name "${rawName}". Use ASCII letters, digits, "_" or "-" for "name" (e.g. "daily-check"), and put Chinese or display titles in "description".`,
          )
        }
        if (!isChatCommandName(slug)) {
          throw new Error(
            `Invalid shortcut command name "${rawName}". Command names must be 1-48 ASCII characters matching [a-z0-9_-] without trailing "-".`,
          )
        }

        const hasExplicitSteps = Array.isArray(args.steps) && args.steps.length > 0
        const hasCode = typeof args.code === 'string' && args.code.trim().length > 0
        let stepsToSave: ReplayFlowStep[] | undefined = hasExplicitSteps
          ? (args.steps as ReplayFlowStep[])
          : undefined
        let usedCaptured = false

        const describeIssue = (issue: ShortcutIssue): string => ({
          sensitive: 'Cannot save shortcut: sensitive fields or credential values were detected.',
          target: 'Cannot save shortcut: a target used a transient snapshot ref (e.g. e12) or could not be reliably located. Use a stable selector (#id, role=button[name="..."]) or omit "steps" to save captured actions.',
          'multiple-tabs': 'Cannot save shortcut: actions spanned multiple tabs. Complete reusable steps on a single tab.',
          'manual-step': 'This flow requires a manual step. Start a new flow after the user completes that step.',
          incomplete: 'Cannot save shortcut: one or more browser actions failed or did not complete.',
          unsupported: 'Cannot save shortcut: contains unsupported actions, non-HTTP(S) URLs, or exceeds 100 steps.',
        })[issue]

        if (!stepsToSave && !hasCode && ctx.shortcutCapture) {
          const captured = ctx.shortcutCapture.resolveForSave()
          if (!captured) {
            throw new Error(
              'No reusable browser actions were captured in this turn. Perform the browser actions first or pass an explicit "steps" array.',
            )
          }
          if ('issue' in captured) {
            throw new Error(describeIssue(captured.issue))
          }
          stepsToSave = captured.steps
          usedCaptured = true
        }

        if (ctx.accessPolicy === 'browser-only') {
          if (hasCode) {
            throw new Error(
              'browser_shortcuts (save) with "code" requires Allow Local Tools. Browser-only access can save declarative workflow steps, not host JavaScript scripts.',
            )
          }
          if (!stepsToSave?.length || stepsToSave.length > 100) {
            throw new Error('Shortcut must include 1-100 valid declarative workflow steps.')
          }
          const existing = await getShortcut(slug)
          if (existing?.code) {
            throw new Error(
              `Cannot overwrite script shortcut "/${slug}" in browser-only mode (requires Allow Local Tools). Choose another name.`,
            )
          }
          const validated = validateShortcutTemplate(stepsToSave)
          for (const step of validated) {
            const issue = shortcutStepIssue(step)
            if (issue) throw new Error(describeIssue(issue))
          }
          stepsToSave = validated
        }

        const description = typeof args.description === 'string' ? args.description.trim() || undefined : undefined
        const saved = await saveShortcut({
          name: slug,
          description,
          steps: stepsToSave,
          code: hasCode ? String(args.code) : undefined,
        })
        ctx.shortcutCapture?.markSaved(saved.name)
        const inputNames = shortcutInputNames(saved.steps ?? [])
        const dates = [...new Set((saved.steps ?? []).flatMap(s => s.datePreset ? [s.datePreset] : []))]
        const details = [
          saved.description ? `"${saved.description}"` : '',
          saved.steps ? `${saved.steps.length} step${saved.steps.length === 1 ? '' : 's'}` : 'JS script',
          usedCaptured ? 'captured from session' : '',
          inputNames.length ? `inputs: ${inputNames.join(', ')}` : '',
          dates.length ? `local dates: ${dates.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join(', ')
        return textResult(`Saved shortcut /${saved.name}${details ? ` (${details})` : ''}`, { shortcut: saved })
      }
      if (action === 'delete') {
        const removed = await deleteShortcut(String(args.name ?? ''))
        return textResult(removed ? `Deleted shortcut /${args.name}` : `Shortcut "${args.name}" not found`, { deleted: removed })
      }
      if (action === 'run') {
        const saved = ctx.shortcutRun?.example ?? await getShortcut(String(args.name ?? ''))
        if (!saved) throw new Error(`Shortcut "${args.name}" not found`)
        const tab = await resolveTab()
        const sc = ctx.shortcutRun ? await ctx.shortcutRun.prepare(saved, tab) : saved
        if (sc.code && (!sc.steps || !sc.steps.length)) {
          ctx.shortcutRun?.start(['script'])
          const res = await manager.exec(scriptSession(sessionId, groupTask), sc.code, { tabId: tab.tabId, groupTask, groupTaskLabel })
          const out = [res.stdout, res.returnValue !== undefined ? JSON.stringify(res.returnValue) : '']
            .filter(Boolean)
            .join('\n')
          if (res.error) {
            return { content: [{ type: 'text', text: `Shortcut /${sc.name} error: ${res.error}` }], isError: true }
          }
          return textResult(`Executed shortcut /${sc.name}\n${out || '(ok)'}`)
        }
        const steps = bindShortcutInputs(sc.steps ?? [], args.inputs as Record<string, string> | undefined)
        await runWorkflowOnTab(ctx, tab, steps)
        return textResult(`Executed shortcut /${sc.name}: ${steps.length}/${steps.length} step(s) passed`, {
          name: sc.name,
          steps: steps.length,
        })
      }
      throw new Error(`Unknown browser_shortcuts action: ${action}`)
    }

    case 'browser_schedule': {
      const action = String(args.action)
      if (action === 'list') {
        const list = await listSchedules()
        if (!list.length) return textResult('(no scheduled tasks)', { schedules: [] })
        const lines = list.map(
          (t) =>
            `[${t.id}] ${t.name} (every ${t.every}, ${t.headless ? 'headless' : 'active-browser'}, runs=${t.runCount}${t.lastStatus ? `, last=${t.lastStatus}` : ''})`,
        )
        return textResult(lines.join('\n'), { schedules: list })
      }
      if (action === 'add') {
        const task = await addSchedule({
          name: String(args.name ?? ''),
          every: String(args.every ?? '1h'),
          flowPath: typeof args.flowPath === 'string' ? args.flowPath : undefined,
          shortcut: typeof args.shortcut === 'string' ? args.shortcut : undefined,
          code: typeof args.code === 'string' ? args.code : undefined,
          agentPrompt: typeof args.agentPrompt === 'string' ? args.agentPrompt : undefined,
          agentId: typeof args.agentId === 'string' ? args.agentId : undefined,
          headless: args.headless !== false,
        })
        return textResult(`Scheduled task "${task.name}" [${task.id}] every ${task.every}`, { task })
      }
      if (action === 'toggle') {
        const key = String(args.id ?? args.name ?? '')
        const task = await toggleSchedule(key, typeof args.enabled === 'boolean' ? args.enabled : undefined)
        if (!task) throw new Error(`Scheduled task "${key}" not found`)
        return textResult(`Scheduled task "${task.name}" is now ${task.enabled ? 'enabled' : 'disabled'}`, { task })
      }
      if (action === 'remove') {
        const key = String(args.id ?? args.name ?? '')
        const ok = await removeSchedule(key)
        return textResult(ok ? `Removed scheduled task "${key}"` : `Scheduled task "${key}" not found`, { removed: ok })
      }
      if (action === 'run_now') {
        const key = String(args.id ?? args.name ?? '').trim().toLowerCase()
        const list = await listSchedules()
        const task = list.find((t) => t.id.toLowerCase() === key || t.name.toLowerCase() === key)
        if (!task) throw new Error(`Scheduled task "${key}" not found`)
        const report = await executeScheduledTask(task, () => ({
          accessPolicy: ctx.accessPolicy,
          getManager: () => manager,
          listClients: () => [],
          registerTraceHtml: ctx.registerTraceHtml,
        }), undefined, { tabId: ctx.explicitTabId, sessionId: ctx.sessionId })
        if (!report.ok) {
          return { content: [{ type: 'text', text: `Scheduled task "${report.name}" failed: ${report.error}` }], isError: true }
        }
        return textResult(
          `Scheduled task "${report.name}" succeeded in ${report.durationMs}ms${report.output ? `\n${report.output}` : ''}`,
          { ...report },
        )
      }
      throw new Error(`Unknown browser_schedule action: ${action}`)
    }

    case 'browser_memory': {
      const action = String(args.action)
      if (action === 'list') {
        const store = await listSiteMemories()
        const domains = Object.keys(store)
        if (!domains.length) return textResult('(no site memories stored)', { memory: store })
        const lines = domains.map((d) => `${d}: ${Object.keys(store[d]).join(', ')}`)
        return textResult(lines.join('\n'), { memory: store })
      }
      if (action === 'clear') {
        await clearSiteMemories()
        return textResult('Cleared all local site memories')
      }
      let domain = typeof args.domain === 'string' ? args.domain.trim() : ''
      if (!domain) {
        const tab = await resolveTab()
        const meta = await tab.page.getUrlAndTitle().catch(() => ({ url: '', title: '' }))
        domain = meta.url
      }
      if (!domain) throw new Error('Provide domain or open an http(s) tab first')
      if (action === 'get') {
        const entries = await getSiteMemory(domain)
        return textResult(JSON.stringify(entries, null, 2), { domain, entries })
      }
      if (action === 'set') {
        const saved = await setSiteMemory(
          domain,
          String(args.key ?? ''),
          String(args.value ?? ''),
          typeof args.note === 'string' ? args.note : undefined,
        )
        return textResult(`Saved memory [${saved.domain}] ${saved.key} = ${saved.item.value}`, saved)
      }
      if (action === 'delete') {
        const removed = await deleteSiteMemory(domain, typeof args.key === 'string' ? args.key : undefined)
        return textResult(removed ? `Deleted memory for ${domain}` : `No memory found for ${domain}`, { deleted: removed })
      }
      throw new Error(`Unknown browser_memory action: ${action}`)
    }

    case 'browser_bookmarks': {
      const action = String(args.action)
      const transport = manager.getTransport() as {
        rpc?: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>
      }
      if (typeof transport.rpc !== 'function') {
        throw new Error(
          'Chrome bookmarks require the BrowserPilot Chrome extension (not available in standalone Direct CDP mode).',
        )
      }

      if (action === 'tree') {
        const res = await transport.rpc<{ roots: BookmarkNode[]; totalFolders: number; totalBookmarks: number }>(
          'bookmarks.tree',
          {
            ...(typeof args.parentId === 'string' ? { parentId: args.parentId } : {}),
            ...(typeof args.folderPath === 'string' ? { folderPath: args.folderPath } : {}),
            ...(typeof args.maxDepth === 'number' ? { maxDepth: args.maxDepth } : {}),
            ...(typeof args.foldersOnly === 'boolean' ? { foldersOnly: args.foldersOnly } : {}),
          },
        )
        const lines = [
          `Chrome Bookmarks (${res.totalBookmarks} bookmarks across ${res.totalFolders} folders):`,
          ...formatBookmarkTreeLines(res.roots),
        ]
        return textResult(lines.join('\n'), { ...res })
      }

      if (action === 'search') {
        const res = await transport.rpc<{ matches: BookmarkNode[]; total: number }>('bookmarks.search', {
          ...(typeof args.query === 'string' ? { query: args.query } : {}),
          ...(typeof args.url === 'string' ? { url: args.url } : {}),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        })
        const lines = res.matches.length === 0
          ? ['(no matching bookmarks)']
          : [
              `Found ${res.total} matching bookmark(s)${res.total > res.matches.length ? ` (showing ${res.matches.length})` : ''}:`,
              ...res.matches.map((m) =>
                m.url !== undefined
                  ? `- [${m.id}] ${m.title || '(untitled)'} — ${m.url}${m.path ? ` (${m.path})` : ''}`
                  : `- [Folder ${m.id}] ${m.title}${m.path ? ` (${m.path})` : ''}`,
              ),
            ]
        return textResult(lines.join('\n'), { ...res })
      }

      if (action === 'create' || action === 'create_folder') {
        const res = await transport.rpc<{
          node?: BookmarkNode
          created?: boolean
          skipped?: boolean
          reason?: string
          existingId?: string
          existingPath?: string
          createdFolders: BookmarkNode[]
        }>('bookmarks.create', {
          title: typeof args.title === 'string' ? args.title : '',
          ...(action === 'create' && typeof args.url === 'string' ? { url: args.url } : {}),
          ...(typeof args.parentId === 'string' ? { parentId: args.parentId } : {}),
          ...(typeof args.folderPath === 'string' ? { folderPath: args.folderPath } : {}),
          ...(typeof args.index === 'number' ? { index: args.index } : {}),
          ...(typeof args.ensureFolder === 'boolean' ? { ensureFolder: args.ensureFolder } : {}),
          ...(typeof args.skipDuplicates === 'boolean' ? { skipDuplicates: args.skipDuplicates } : {}),
          ...(typeof args.dedupeScope === 'string' ? { dedupeScope: args.dedupeScope } : {}),
        })
        if (res.skipped) {
          return textResult(
            `Skipped duplicate bookmark (existing [${res.existingId}]${res.existingPath ? ` at ${res.existingPath}` : ''})`,
            res,
          )
        }
        const n = res.node!
        const kindLabel = n.url !== undefined ? 'bookmark' : 'folder'
        const folderNotice = res.createdFolders.length > 0 ? ` (created ${res.createdFolders.length} folder(s))` : ''
        return textResult(
          `Created ${kindLabel} [${n.id}] "${n.title}"${n.url ? ` -> ${n.url}` : ''}${n.path ? ` in ${n.path}` : ''}${folderNotice}`,
          res,
        )
      }

      if (action === 'batch_create') {
        const items = Array.isArray(args.items) ? (args.items as BookmarkBatchItemInput[]) : []
        const res = await transport.rpc<BookmarkBatchResult>('bookmarks.batchCreate', {
          items,
          ...(typeof args.parentId === 'string' ? { parentId: args.parentId } : {}),
          ...(typeof args.folderPath === 'string' ? { folderPath: args.folderPath } : {}),
          ...(typeof args.ensureFolder === 'boolean' ? { ensureFolder: args.ensureFolder } : {}),
          ...(typeof args.skipDuplicates === 'boolean' ? { skipDuplicates: args.skipDuplicates } : {}),
          ...(typeof args.dedupeScope === 'string' ? { dedupeScope: args.dedupeScope } : {}),
        })
        const lines = [
          `Batch bookmarks complete: created ${res.created.length}, skipped ${res.skipped.length} duplicate(s), created ${res.createdFolders.length} folder(s).`,
        ]
        if (res.createdFolders.length > 0) {
          lines.push(`Created folders: ${res.createdFolders.map((f) => `[${f.id}] ${f.path ?? f.title}`).join(', ')}`)
        }
        if (res.skipped.length > 0) {
          lines.push(`Skipped duplicates: ${res.skipped.map((s) => `${s.title} (${s.existingPath ?? s.existingId})`).join(', ')}`)
        }
        return textResult(lines.join('\n'), { ...res })
      }

      if (action === 'update') {
        const res = await transport.rpc<{ node: BookmarkNode }>('bookmarks.update', {
          id: String(args.id ?? ''),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
          ...(typeof args.url === 'string' ? { url: args.url } : {}),
        })
        return textResult(`Updated bookmark [${res.node.id}] "${res.node.title}"${res.node.url ? ` -> ${res.node.url}` : ''}`, res)
      }

      if (action === 'move') {
        const res = await transport.rpc<{ node: BookmarkNode; createdFolders: BookmarkNode[] }>('bookmarks.move', {
          id: String(args.id ?? ''),
          ...(typeof args.parentId === 'string' ? { parentId: args.parentId } : {}),
          ...(typeof args.folderPath === 'string' ? { folderPath: args.folderPath } : {}),
          ...(typeof args.index === 'number' ? { index: args.index } : {}),
          ...(typeof args.ensureFolder === 'boolean' ? { ensureFolder: args.ensureFolder } : {}),
        })
        return textResult(`Moved bookmark [${res.node.id}] "${res.node.title}" -> parent [${res.node.parentId ?? ''}]`, res)
      }

      if (action === 'remove') {
        const res = await transport.rpc<{ removed: boolean; id: string; recursive: boolean }>('bookmarks.remove', {
          id: String(args.id ?? ''),
          ...(typeof args.recursive === 'boolean' ? { recursive: args.recursive } : {}),
        })
        return textResult(`Removed bookmark [${res.id}]${res.recursive ? ' (recursive)' : ''}`, res)
      }

      throw new Error(`Unknown browser_bookmarks action: ${action}`)
    }

    case 'browser_downloads': {
      const tab = await resolveTab()
      const action = String(args.action)
      if (action === 'configure') {
        const res = await tab.downloads.configure(args.downloadDir as string | undefined)
        return textResult(JSON.stringify(res, null, 2))
      }
      if (action === 'list') {
        const list = await tab.downloads.list()
        return textResult(JSON.stringify(list, null, 2))
      }
      if (action === 'wait') {
        const entry = await tab.downloads.waitForDownload({
          timeoutMs: args.timeoutMs as number | undefined,
          filenamePattern: args.filenamePattern as string | undefined,
          sinceTimestamp: args.sinceTimestamp as number | undefined,
        })
        return textResult(JSON.stringify(entry, null, 2))
      }
      if (action === 'clear') {
        tab.downloads.clear()
        return textResult('Cleared tracked downloads')
      }
      throw new Error(`Unknown downloads action: ${action}`)
    }

    case 'browser_action_recorder': {
      const tab = await resolveTab()
      const action = String(args.action)
      if (typeof args.recordingId === 'string' && !tab.actionRecorder.isRecording(args.recordingId)) {
        throw new Error('The original recording has stopped. Confirm the target before starting a new recording.')
      }
      if (action === 'start') {
        const res = await tab.actionRecorder.start({
          maskPasswords: args.maskPasswords as boolean | undefined,
        })
        return textResult(`Action recording started on ${res.url || `tab [${tab.tabId}]`}`, res)
      }
      if (action === 'clear') {
        tab.actionRecorder.clearSteps()
        return textResult('Cleared recorded steps')
      }
      if (action === 'assert_next') {
        await tab.actionRecorder.setAssertMode(true)
        return textResult('Assertion mode armed: click any element in Chrome (or Alt+Shift+Click) to record an assertion')
      }
      if (action === 'status') {
        const steps = tab.actionRecorder.getSteps()
        return textResult(
          JSON.stringify(
            {
              recording: tab.actionRecorder.isRecording(),
              recordedSteps: steps.length,
              steps,
            },
            null,
            2,
          ),
          { recording: tab.actionRecorder.isRecording(), steps },
        )
      }
      if (action === 'stop') {
        const res = await tab.actionRecorder.stop()
        const fmt = String(args.format ?? 'all')
        const rendered =
          fmt === 'playwright'
            ? res.playwrightScript
            : fmt === 'skill'
              ? res.skillMarkdown
              : fmt === 'script' || fmt === 'browserpilot'
                ? res.execScript
                : fmt === 'batch'
                  ? JSON.stringify(res.batchSteps, null, 2)
                  : JSON.stringify(res, null, 2)

        if (typeof args.outputPath === 'string' && args.outputPath.trim()) {
          const outPath = path.resolve(args.outputPath)
          await fs.mkdir(path.dirname(outPath), { recursive: true })
          await fs.writeFile(outPath, rendered, 'utf8')
          return textResult(`${rendered}\n\n// Saved to ${outPath}`, { outputPath: outPath, stepCount: res.steps.length })
        }
        return textResult(rendered, { stepCount: res.steps.length })
      }
      throw new Error(`Unknown action_recorder action: ${action}`)
    }

    case 'browser_trace': {
      const action = String(args.action)
      if (action === 'open') {
        const rawPath = String(args.path ?? '').trim()
        if (!rawPath) throw new Error('Provide path to a .html or .json trace file')
        const resolved = path.resolve(rawPath)
        const rawContent = await fs.readFile(resolved, 'utf8')
        const html = resolved.endsWith('.json')
          ? renderTraceViewerHtml(JSON.parse(rawContent) as TraceData)
          : rawContent
        const viewerUrl = ctx.registerTraceHtml?.(html)
        if (viewerUrl) {
          await manager.openTab({ url: viewerUrl, sessionId, groupTask, groupTaskLabel, tabGroup: ctx.tabGroup, tabGroupColor: ctx.tabGroupColor })
          return textResult(`Opened Trace Viewer in Chrome -> ${viewerUrl}`, { viewerUrl, path: resolved })
        }
        return textResult(`Loaded trace report (${resolved}, ${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KB)`, {
          path: resolved,
        })
      }

      const tab = await resolveTab()
      if (action === 'start') {
        const started = await tab.trace.start({
          title: args.title as string | undefined,
          screenshots: args.screenshots as boolean | undefined,
          snapshots: args.snapshots as boolean | undefined,
          networkBodies: args.networkBodies as boolean | undefined,
        })
        return textResult(`Trace recording started on ${started.url || `tab [${tab.tabId}]`} ("${started.title}")`, started)
      }
      if (action === 'status') {
        const st = tab.trace.getStatus()
        return textResult(JSON.stringify(st, null, 2), st)
      }
      if (action === 'stop') {
        const fmt = args.format === 'json' ? 'json' : 'html'
        const outPath =
          typeof args.path === 'string' && args.path.trim()
            ? args.path
            : `./browserpilot-trace-${Date.now()}.${fmt}`
        const stopped = await tab.trace.stop({ path: outPath, format: fmt })
        const viewerUrl = ctx.registerTraceHtml?.(stopped.html)
        if (viewerUrl) {
          stopped.summary.viewerUrl = viewerUrl
          if (args.openViewer) {
            await manager.openTab({ url: viewerUrl, sessionId, groupTask, groupTaskLabel, tabGroup: ctx.tabGroup, tabGroupColor: ctx.tabGroupColor }).catch(() => {})
          }
        }
        const lines = [
          `Saved Trace report -> ${stopped.summary.path} (${(stopped.summary.sizeBytes / 1024).toFixed(1)} KB)`,
          `Steps: ${stopped.summary.stepCount} | Network: ${stopped.summary.networkCount} | Errors: ${stopped.summary.errorCount} | Duration: ${(stopped.summary.durationMs / 1000).toFixed(2)}s`,
        ]
        if (viewerUrl) {
          lines.push(`Viewer URL: ${viewerUrl}${args.openViewer ? ' (opened in Chrome)' : ''}`)
        }
        return textResult(lines.join('\n'), { ...stopped.summary })
      }
      throw new Error(`Unknown browser_trace action: ${action}`)
    }

    case 'browser_exec': {
      const verboseErrors = Boolean(args.verboseErrors)
      const res = await manager.exec(scriptSession(sessionId, groupTask), String(args.code), {
        groupTask,
        groupTaskLabel,
        timeoutMs: args.timeoutMs as number | undefined,
        tabId: explicitTabId,
        tabGroup: (args.tabGroup as string | undefined) ?? ctx.tabGroup,
        tabGroupColor: (args.tabGroupColor as TabGroupColor | undefined) ?? ctx.tabGroupColor,
        tracePath: typeof args.tracePath === 'string' && args.tracePath.trim() ? args.tracePath : undefined,
        sandboxMode: args.sandboxMode as ExecSandboxMode | undefined,
      })
      const chunks: string[] = []
      if (res.stdout) chunks.push(res.stdout)
      if (res.returnValue !== undefined) {
        chunks.push(`=> ${typeof res.returnValue === 'string' ? res.returnValue : JSON.stringify(res.returnValue, null, 2)}`)
      }
      if (res.uncaughtBrowserErrors.length > 0) {
        const formattedErrs = formatExecBrowserErrors(res.uncaughtBrowserErrors, {
          verbose: verboseErrors || Boolean(res.error),
        })
        if (formattedErrs.text) chunks.push(formattedErrs.text)
      }
      if (res.tracePath) {
        chunks.push(`Saved Trace report -> ${res.tracePath}`)
      }
      if (res.error) {
        return { content: [{ type: 'text', text: `${chunks.join('\n')}\nERROR: ${res.error}`.trim() }], isError: true }
      }
      return textResult(chunks.join('\n') || '(ok)', res.tracePath ? { tracePath: res.tracePath } : undefined)
    }

    default:
      return null
  }
}

export function formatExecBrowserErrors(
  errors: string[],
  options: { verbose?: boolean; maxLen?: number; maxEntries?: number } = {},
): { text: string; total: number; unique: number } {
  const maxLen = options.maxLen ?? 240
  const maxEntries = options.maxEntries ?? 12
  const counts = new Map<string, number>()
  let total = 0

  for (const raw of errors) {
    const normalized = String(raw ?? '').replace(/\s+/g, ' ').trim()
    if (!normalized) continue
    total += 1
    const truncated = normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1)}…` : normalized
    counts.set(truncated, (counts.get(truncated) ?? 0) + 1)
  }

  if (total === 0) return { text: '', total: 0, unique: 0 }
  const unique = counts.size

  if (!options.verbose) {
    return {
      text: `[Page console errors suppressed: ${total} total, ${unique} unique — pass --verbose-errors to inspect]`,
      total,
      unique,
    }
  }

  const entries = Array.from(counts.entries())
  const shown = entries.slice(0, maxEntries)
  const lines = [
    `Page console errors (${total} total, ${unique} unique):`,
    ...shown.map(([msg, count]) => `- ${msg}${count > 1 ? ` (×${count})` : ''}`),
  ]
  if (entries.length > maxEntries) {
    lines.push(`... (+${entries.length - maxEntries} more unique error(s))`)
  }
  return { text: lines.join('\n'), total, unique }
}
