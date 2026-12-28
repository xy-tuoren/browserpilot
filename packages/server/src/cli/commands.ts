import fs from 'node:fs/promises'
import path from 'node:path'
import type { DaemonClient } from '../client.js'
import { getBrowserPilotHomeDir } from '../config.js'
import { parseWorkflowPayload, validateShortcutTemplate } from '@browserpilot/protocol'
import { parseRect, printToolOutput as printText, type CliFlags } from './args.js'
import { printDirectResult, printObservation } from './output.js'
import { runBatchCommand, runWaitCommand } from './control.js'

function defaultCapturePath(filename: string): string {
  return path.join(getBrowserPilotHomeDir(), 'shots', filename)
}

function parseOpenFallbackMeta(text: string): Record<string, unknown> {
  const m = /(?:Opened and attached|Reused existing) tab \[(\d+)\]:\s*(\S+)(?:\s+\("(.*)"\))?/.exec(text)
  if (!m) return { text }
  return {
    tabId: Number(m[1]),
    url: m[2],
    title: m[3] ?? '',
    ...(m[0].startsWith('Reused') && { reused: true }),
  }
}

async function readUtf8Stdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function runDirectToolShortcutCommand(
  client: DaemonClient,
  cmd: string,
  positional: string[],
  flags: CliFlags,
  opts: { tabId?: number; sessionId?: string; clientId?: string; tabGroup?: string; tabGroupColor?: string; noGroup?: boolean },
): Promise<void> {
  const { tabId, sessionId, clientId } = opts
  const printToolOutput = (result: Awaited<ReturnType<DaemonClient['callTool']>>) =>
    flags.json ? printDirectResult(cmd, positional[1], flags, result) : printText(result)
  // Every shortcut shares the routing envelope; command operands (e.g. close <tabId>) win.
  const callTool = (name: string, args?: Record<string, unknown>) =>
    name === 'browser_status'
      ? client.callTool(name)
      : client.callTool(name, { ...opts, ...args })

  switch (cmd) {
    case 'status':
      printToolOutput(await callTool('browser_status'))
      return
    case 'tabs': {
      const sub = (positional[1] || 'list').toLowerCase()
      if (sub === 'list') {
        printToolOutput(await callTool('browser_tabs', { clientId }))
        return
      }
      const parseIds = (raw: unknown): number[] | undefined =>
        typeof raw === 'string'
          ? raw
              .split(',')
              .map((s) => Number(s.trim()))
              .filter(Number.isFinite)
          : undefined
      if (sub === 'read-all' || sub === 'read_all' || sub === 'context') {
        printToolOutput(
          await callTool('browser_tabs_context', {
            action: 'read_all',
            tabIds: parseIds(flags.ids),
            tabGroup: typeof flags['tab-group'] === 'string' ? flags['tab-group'] : undefined,
            urlContains: typeof flags.filter === 'string' ? flags.filter : undefined,
            mode: typeof flags.mode === 'string' ? flags.mode : undefined,
            maxTabs: typeof flags['max-tabs'] === 'string' ? Number(flags['max-tabs']) : undefined,
            maxCharsPerTab: typeof flags['max-chars'] === 'string' ? Number(flags['max-chars']) : undefined,
            clientId,
          }),
        )
        return
      }
      if (sub === 'group' || sub === 'ungroup' || sub === 'organize') {
        printToolOutput(
          await callTool('browser_tabs_context', {
            action: sub,
            tabIds: parseIds(flags.ids ?? positional[2]),
            title: typeof flags.title === 'string' ? flags.title : undefined,
            color: typeof flags.color === 'string' ? flags.color : undefined,
            collapsed: Boolean(flags.collapsed),
            strategy: typeof flags.strategy === 'string' ? flags.strategy : undefined,
            minGroupSize: typeof flags['min-size'] === 'string' ? Number(flags['min-size']) : undefined,
            collapseOthers: Boolean(flags['collapse-others']),
            clientId,
          }),
        )
        return
      }
      throw new Error(`Unknown tabs subcommand "${sub}". Use: list, read-all, group, ungroup, organize.`)
    }
    case 'bookmark':
    case 'bookmarks': {
      const sub = (positional[1] || 'tree').toLowerCase()
      const emit = (res: Awaited<ReturnType<typeof callTool>>) => {
        if (flags.json) {
          if (res.isError) return printToolOutput(res)
          console.log(JSON.stringify(res.meta ?? { text: res.content.find((c) => c.type === 'text')?.text ?? '' }, null, 2))
          return
        }
        printToolOutput(res)
      }
      const folderPath = typeof flags.folder === 'string' ? flags.folder : typeof flags['folder-path'] === 'string' ? flags['folder-path'] : undefined
      const parentId = typeof flags.parent === 'string' ? flags.parent : typeof flags['parent-id'] === 'string' ? flags['parent-id'] : undefined
      const index = typeof flags.index === 'string' ? Number(flags.index) : undefined
      const dedupeScope = typeof flags['dedupe-scope'] === 'string' ? flags['dedupe-scope'] : undefined

      if (sub === 'tree' || sub === 'list' || sub === 'ls') {
        emit(
          await callTool('browser_bookmarks', {
            action: 'tree',
            parentId,
            folderPath: folderPath ?? positional[2],
            maxDepth: typeof flags.depth === 'string' ? Number(flags.depth) : typeof flags['max-depth'] === 'string' ? Number(flags['max-depth']) : undefined,
            foldersOnly: Boolean(flags['folders-only']),
            clientId,
          }),
        )
        return
      }
      if (sub === 'search' || sub === 'find') {
        const query = positional.slice(2).join(' ').trim() || (typeof flags.query === 'string' ? flags.query : undefined)
        const url = typeof flags.url === 'string' ? flags.url : undefined
        const title = typeof flags.title === 'string' ? flags.title : undefined
        if (!query && !url && !title) throw new Error('Usage: browserpilot bookmarks search <query> [--url <url>] [--title <title>] [--limit N]')
        emit(
          await callTool('browser_bookmarks', {
            action: 'search',
            query,
            url,
            title,
            limit: typeof flags.limit === 'string' ? Number(flags.limit) : undefined,
            clientId,
          }),
        )
        return
      }
      if (sub === 'add' || sub === 'create') {
        const url = typeof flags.url === 'string' ? flags.url : positional[2]
        const title = typeof flags.title === 'string' ? flags.title : positional[3]
        if (!url && !title) throw new Error('Usage: browserpilot bookmarks add <url> [--title "<name>"] [--folder <path>] [--ensure-folder] [--skip-duplicates]')
        emit(
          await callTool('browser_bookmarks', {
            action: 'create',
            title: title ?? url ?? '',
            ...(url ? { url } : {}),
            parentId,
            folderPath,
            index,
            ensureFolder: Boolean(flags['ensure-folder']),
            skipDuplicates: Boolean(flags['skip-duplicates']),
            dedupeScope,
            clientId,
          }),
        )
        return
      }
      if (sub === 'mkdir' || sub === 'create-folder' || sub === 'create_folder') {
        const title = typeof flags.title === 'string' ? flags.title : positional.slice(2).join(' ').trim()
        if (!title) throw new Error('Usage: browserpilot bookmarks mkdir "<folderName>" [--folder <parentPath>] [--parent <id>] [--ensure-folder]')
        emit(
          await callTool('browser_bookmarks', {
            action: 'create_folder',
            title,
            parentId,
            folderPath,
            index,
            ensureFolder: Boolean(flags['ensure-folder']),
            clientId,
          }),
        )
        return
      }
      if (sub === 'batch' || sub === 'batch-create' || sub === 'batch_create') {
        const src = positional[2]
        if (!src && process.stdin.isTTY) {
          throw new Error('Usage: browserpilot bookmarks batch <items.json | -> [--folder <path>] [--no-ensure-folder] [--no-skip-duplicates]')
        }
        const raw = !src || src === '-' ? await readUtf8Stdin() : await fs.readFile(path.resolve(src), 'utf8')
        const parsed = JSON.parse(raw) as unknown
        const items = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown[] }).items)
            ? (parsed as { items: unknown[] }).items
            : null
        if (!items) throw new Error('Batch bookmark JSON must be an array of { title, url?, folderPath?, parentId? } or { items: [...] }')
        emit(
          await callTool('browser_bookmarks', {
            action: 'batch_create',
            items,
            parentId,
            folderPath,
            ensureFolder: flags['no-ensure-folder'] ? false : true,
            skipDuplicates: flags['no-skip-duplicates'] ? false : true,
            dedupeScope,
            clientId,
          }),
        )
        return
      }
      if (sub === 'update' || sub === 'rename') {
        const id = positional[2]
        if (!id) throw new Error('Usage: browserpilot bookmarks update <id> [--title "<name>"] [--url "<url>"]')
        emit(
          await callTool('browser_bookmarks', {
            action: 'update',
            id,
            title: typeof flags.title === 'string' ? flags.title : undefined,
            url: typeof flags.url === 'string' ? flags.url : undefined,
            clientId,
          }),
        )
        return
      }
      if (sub === 'move' || sub === 'mv') {
        const id = positional[2]
        if (!id) throw new Error('Usage: browserpilot bookmarks move <id> [--folder <path>] [--parent <id>] [--index N] [--ensure-folder]')
        emit(
          await callTool('browser_bookmarks', {
            action: 'move',
            id,
            parentId,
            folderPath,
            index,
            ensureFolder: Boolean(flags['ensure-folder']),
            clientId,
          }),
        )
        return
      }
      if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
        const id = positional[2]
        if (!id) throw new Error('Usage: browserpilot bookmarks remove <id> [--recursive]')
        emit(
          await callTool('browser_bookmarks', {
            action: 'remove',
            id,
            recursive: Boolean(flags.recursive),
            clientId,
          }),
        )
        return
      }
      throw new Error(`Unknown bookmarks subcommand "${sub}". Use: tree, search, add, mkdir, batch, update, move, remove.`)
    }
    case 'find': {
      const query = positional.slice(1).join(' ').trim()
      if (!query || flags.frame === true) throw new Error('Usage: browserpilot find "<query>" [--frame <selector> | --main-only] [--limit N] [--viewport]')
      printObservation(
        await callTool('browser_find', {
          query,
          frame: typeof flags.frame === 'string' ? flags.frame : undefined,
          includeIframes: flags['main-only'] ? false : undefined,
          limit: typeof flags.limit === 'string' ? Number(flags.limit) : undefined,
          viewportOnly: Boolean(flags.viewport || flags['viewport-only']),
          tabId,
          sessionId,
          clientId,
        }), flags,
      )
      return
    }
    case 'gif': {
      const action = (positional[1] || 'status').toLowerCase()
      printToolOutput(
        await callTool('browser_gif', {
          action,
          label: typeof flags.label === 'string' ? flags.label : action === 'frame' ? positional[2] : undefined,
          outputPath: action === 'export' ? positional[2] : undefined,
          width: typeof flags.width === 'string' ? Number(flags.width) : undefined,
          delayMs: typeof flags.delay === 'string' ? Number(flags.delay) : undefined,
          showClickIndicators: flags['no-click-indicators'] ? false : undefined,
          showActionLabels: flags['no-labels'] ? false : undefined,
          showProgressBar: flags['no-progress'] ? false : undefined,
          loop: typeof flags.loop === 'string' ? Number(flags.loop) : undefined,
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'shortcut':
    case 'shortcuts': {
      const action = (positional[1] || 'list').toLowerCase()
      if (action === 'save') {
        const name = positional[2]
        const flowFile = positional[3]
        if (!name) throw new Error('Usage: browserpilot shortcut save <name> <flow.json> | --code "<js>" [--desc "..."]')
        let steps: unknown[] | undefined
        if (flowFile) {
          const raw = await fs.readFile(path.resolve(flowFile), 'utf8')
          steps = parseWorkflowPayload(raw, validateShortcutTemplate).steps
        }
        printToolOutput(
          await callTool('browser_shortcuts', {
            action: 'save',
            name,
            description: typeof flags.desc === 'string' ? flags.desc : undefined,
            steps,
            code: typeof flags.code === 'string' ? flags.code : undefined,
          }),
        )
        return
      }
      printToolOutput(
        await callTool('browser_shortcuts', {
          action,
          name: positional[2],
          ...(action === 'run' && typeof flags.inputs === 'string' ? { inputs: JSON.parse(flags.inputs) } : {}),
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'schedule':
    case 'schedules': {
      const rawAct = (positional[1] || 'list').toLowerCase()
      const action = rawAct === 'run-now' ? 'run_now' : rawAct
      printToolOutput(
        await callTool('browser_schedule', {
          action,
          name: positional[2],
          every: typeof flags.every === 'string' ? flags.every : undefined,
          flowPath: typeof flags.flow === 'string' ? path.resolve(flags.flow) : undefined,
          shortcut: typeof flags.shortcut === 'string' ? flags.shortcut : undefined,
          code: typeof flags.code === 'string' ? flags.code : undefined,
          headless: flags.headed ? false : true,
        }),
      )
      return
    }
    case 'memory': {
      const action = (positional[1] || 'list').toLowerCase()
      printToolOutput(
        await callTool('browser_memory', {
          action,
          domain: positional[2],
          key: positional[3],
          value: positional.slice(4).join(' ') || undefined,
          note: typeof flags.note === 'string' ? flags.note : undefined,
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'frames':
      printToolOutput(await callTool('browser_frames', { tabId, sessionId, clientId }))
      return
    case 'open': {
      const noGroup = Boolean(flags['no-group'])
      const background = Boolean(flags.background)
      const res = await callTool('browser_open_tab', {
        url: positional[1] || 'about:blank',
        ...(flags.new && { reuse: false }),
        ...(flags.snapshot && { returnSnapshot: true }),
        ...(background ? { active: false, background: true } : {}),
        ...(noGroup ? { noGroup: true, tabGroup: undefined, tabGroupColor: undefined } : {}),
        ...(!noGroup && typeof flags['tab-group'] === 'string' ? { tabGroup: flags['tab-group'] } : {}),
        sessionId,
        clientId,
      })
      if (flags.json) {
        if (res.isError) return printToolOutput(res)
        const payload = res.meta ?? parseOpenFallbackMeta(res.content.find((c) => c.type === 'text')?.text ?? '')
        console.log(JSON.stringify(flags.snapshot
          ? { ...payload, ...res.structuredContent, output: res.content[0]?.text }
          : payload))
        return
      }
      printToolOutput(res)
      return
    }
    case 'activate':
    case 'focus': {
      const rawPos = positional[1]?.trim()
      const urlFlag = typeof flags.url === 'string' ? flags.url : undefined
      let targetTabId: number | undefined = tabId
      let urlContains = urlFlag
      if (rawPos !== undefined && rawPos !== '') {
        const asNum = Number(rawPos)
        if (Number.isInteger(asNum) && asNum >= 0) {
          targetTabId = asNum
        } else if (!urlContains) {
          urlContains = rawPos
        }
      }
      if (targetTabId === undefined && !urlContains) {
        throw new Error('Usage: browserpilot activate <tabId> (or --tab <id> / --url <substr>)')
      }
      if (targetTabId !== undefined && (!Number.isInteger(targetTabId) || targetTabId < 0)) {
        throw new Error(`Invalid tabId: "${String(flags.tab ?? rawPos ?? targetTabId)}"`)
      }
      const res = await callTool('browser_select_tab', {
        ...(targetTabId !== undefined ? { tabId: targetTabId } : {}),
        ...(urlContains ? { urlContains } : {}),
        sessionId,
        clientId,
      })
      if (flags.json) {
        if (res.isError) return printToolOutput(res)
        console.log(JSON.stringify(res.meta ?? { tabId: targetTabId }))
        return
      }
      printToolOutput(res)
      return
    }
    case 'close': {
      const rawTab = positional[1]?.trim()
      const explicitTab = rawTab !== undefined ? Number(rawTab) : undefined
      if (rawTab !== undefined && (rawTab === '' || !Number.isInteger(explicitTab) || explicitTab! < 0)) {
        throw new Error(`Invalid tabId: "${positional[1]}"`)
      }
      const closeTabId = explicitTab !== undefined ? explicitTab : tabId
      if (closeTabId === undefined) {
        throw new Error('Usage: browserpilot close <tabId> (or browserpilot close --tab <id>)')
      }
      if (!Number.isInteger(closeTabId) || closeTabId < 0) {
        throw new Error(`Invalid tabId: "${String(flags.tab ?? closeTabId)}"`)
      }
      printToolOutput(await callTool('browser_close_tab', { tabId: closeTabId }))
      return
    }
    case 'navigate':
    case 'goto':
      printObservation(await callTool('browser_navigate', {
        url: positional[1], tabId, sessionId, ...(flags.snapshot && { returnSnapshot: true }),
      }), flags)
      return
    case 'back':
      printToolOutput(await callTool('browser_history', { action: 'back', tabId, sessionId }))
      return
    case 'forward':
      printToolOutput(await callTool('browser_history', { action: 'forward', tabId, sessionId }))
      return
    case 'reload':
      printToolOutput(
        await callTool('browser_history', {
          action: 'reload',
          ignoreCache: Boolean(flags['ignore-cache']),
          tabId,
          sessionId,
        }),
      )
      return
    case 'snapshot':
      printObservation(
        await callTool('browser_snapshot', {
          tabId,
          sessionId,
          clientId,
          interactiveOnly: Boolean(flags.i || flags.interactive),
          viewportOnly: Boolean(flags.viewport || flags['viewport-only']),
          maxChars: typeof flags['max-chars'] === 'string' ? Number(flags['max-chars']) : undefined,
          wrapUntrusted: Boolean(flags['wrap-untrusted']),
          search: typeof flags.search === 'string' ? flags.search : undefined,
          scope: typeof flags.scope === 'string' ? flags.scope : undefined,
          frame: typeof flags.frame === 'string' ? flags.frame : undefined,
          showDiffSinceLastCall: flags.full ? false : undefined,
        }), flags,
      )
      return
    case 'markdown':
      printToolOutput(
        await callTool('browser_markdown', {
          tabId,
          sessionId,
          clientId,
          wrapUntrusted: Boolean(flags['wrap-untrusted']),
          search: typeof flags.search === 'string' ? flags.search : undefined,
          showDiffSinceLastCall: flags.full ? false : undefined,
        }),
      )
      return
    case 'html':
      printToolOutput(
        await callTool('browser_clean_html', {
          tabId,
          sessionId,
          clientId,
          wrapUntrusted: Boolean(flags['wrap-untrusted']),
          selector: typeof flags.selector === 'string' ? flags.selector : undefined,
          search: typeof flags.search === 'string' ? flags.search : undefined,
          showDiffSinceLastCall: flags.full ? false : undefined,
          includeStyles: Boolean(flags['include-styles']),
        }),
      )
      return
    case 'click': {
      const rawMods =
        typeof flags.modifiers === 'string'
          ? flags.modifiers.split(',').map((s) => {
              const l = s.trim().toLowerCase()
              if (l === 'cmd' || l === 'meta' || l === 'command') return 'Meta'
              if (l === 'ctrl' || l === 'control') return 'Control'
              if (l === 'alt' || l === 'option') return 'Alt'
              if (l === 'shift') return 'Shift'
              return s.trim()
            })
          : undefined
      printToolOutput(
        await callTool('browser_click', {
          target: positional[1],
          button: typeof flags.button === 'string' ? flags.button : undefined,
          clickCount: flags.double
            ? 2
            : typeof flags['click-count'] === 'string'
              ? Number(flags['click-count'])
              : undefined,
          modifiers: rawMods,
          force: Boolean(flags.force),
          strict: Boolean(flags.strict),
          timeoutMs: typeof flags.timeout === 'string' ? Number(flags.timeout) : undefined,
          returnDiff: Boolean(flags.diff),
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'check':
    case 'uncheck':
      printToolOutput(
        await callTool('browser_check', {
          target: positional[1],
          checked: cmd === 'check',
          force: Boolean(flags.force),
          strict: Boolean(flags.strict),
          timeoutMs: typeof flags.timeout === 'string' ? Number(flags.timeout) : undefined,
          returnDiff: Boolean(flags.diff),
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    case 'select': {
      const values = positional.slice(2)
      if (!positional[1] || !values.length) throw new Error('Usage: browserpilot select <target> <value> [value2...]')
      printToolOutput(
        await callTool('browser_select_option', {
          target: positional[1],
          value: values.length === 1 ? values[0] : undefined,
          values: values.length > 1 ? values : undefined,
          strict: Boolean(flags.strict),
          timeoutMs: typeof flags.timeout === 'string' ? Number(flags.timeout) : undefined,
          returnDiff: Boolean(flags.diff),
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'upload': {
      const files = positional.slice(2)
      if (!positional[1] || !files.length) throw new Error('Usage: browserpilot upload <target> <file1> [file2...]')
      printToolOutput(
        await callTool('browser_upload_file', {
          target: positional[1],
          files,
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'drag': {
      if (typeof flags.points === 'string') {
        const points = flags.points.split(';').map((pair) => {
          const [x, y] = pair.split(',').map((n) => Number(n.trim()))
          if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`Invalid point "${pair}" in --points`)
          return { x, y }
        })
        printToolOutput(
          await callTool('browser_drag', {
            points,
            steps: typeof flags.steps === 'string' ? Number(flags.steps) : undefined,
            tabId,
            sessionId,
            clientId,
          }),
        )
        return
      }
      printToolOutput(
        await callTool('browser_drag', {
          fromTarget: positional[1],
          toTarget: positional[2],
          mode: typeof flags.mode === 'string' ? flags.mode : undefined,
          steps: typeof flags.steps === 'string' ? Number(flags.steps) : undefined,
          returnDiff: Boolean(flags.diff),
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'tap': {
      printToolOutput(
        await callTool('browser_touch', {
          action: 'tap',
          target: positional[1],
          x: typeof flags.x === 'string' ? Number(flags.x) : undefined,
          y: typeof flags.y === 'string' ? Number(flags.y) : undefined,
          returnDiff: Boolean(flags.diff),
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'swipe': {
      printToolOutput(
        await callTool('browser_touch', {
          action: 'swipe',
          fromTarget: positional[1],
          toTarget: positional[2],
          fromX: typeof flags['from-x'] === 'string' ? Number(flags['from-x']) : undefined,
          fromY: typeof flags['from-y'] === 'string' ? Number(flags['from-y']) : undefined,
          toX: typeof flags['to-x'] === 'string' ? Number(flags['to-x']) : undefined,
          toY: typeof flags['to-y'] === 'string' ? Number(flags['to-y']) : undefined,
          steps: typeof flags.steps === 'string' ? Number(flags.steps) : undefined,
          durationMs: typeof flags.duration === 'string' ? Number(flags.duration) : undefined,
          returnDiff: Boolean(flags.diff),
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'dialog': {
      const action = (positional[1] || 'accept').toLowerCase()
      printToolOutput(
        await callTool('browser_handle_dialog', {
          accept: action !== 'dismiss' && action !== 'cancel',
          promptText: typeof flags.prompt === 'string' ? flags.prompt : undefined,
          auto: Boolean(flags.auto),
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'clipboard': {
      const action = (positional[1] || 'read').toLowerCase()
      printToolOutput(
        await callTool('browser_clipboard', {
          action,
          text: positional.slice(2).join(' ') || undefined,
          html: typeof flags.html === 'string' ? flags.html : undefined,
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'pdf':
      printToolOutput(
        await callTool('browser_pdf', {
          path: positional[1] || defaultCapturePath(`browserpilot-page-${Date.now()}.pdf`),
          landscape: Boolean(flags.landscape),
          printBackground: flags['no-background'] ? false : true,
          scale: typeof flags.scale === 'string' ? Number(flags.scale) : undefined,
          pageRanges: typeof flags.pages === 'string' ? flags.pages : undefined,
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    case 'init-script': {
      const action = (positional[1] || 'list').toLowerCase()
      printToolOutput(
        await callTool('browser_init_script', {
          action,
          script: action === 'add' ? positional[2] : undefined,
          id: action === 'remove' ? positional[2] : undefined,
          runNow: Boolean(flags['run-now']),
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'permissions': {
      const action = (positional[1] || 'grant').toLowerCase()
      const perms = positional[2] ? positional[2].split(',').map((s) => s.trim()).filter(Boolean) : []
      printToolOutput(
        await callTool('browser_permissions', {
          action,
          permissions: perms,
          origin: typeof flags.origin === 'string' ? flags.origin : undefined,
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'locator': {
      const res = await callTool('browser_inspect_element', {
        target: positional[1],
        tabId,
        sessionId,
        clientId,
      })
      const rec = (res.meta?.info as { recommendedLocator?: string } | undefined)?.recommendedLocator
      if (rec && !flags.json) console.log(rec)
      else printToolOutput(res)
      return
    }
    case 'fill-form': {
      const rawFields = positional[1]
      if (!rawFields) {
        throw new Error('Provide JSON array of fields: browserpilot fill-form \'[{"target":"#name","value":"Alice"}]\'')
      }
      const fields = JSON.parse(rawFields) as unknown[]
      printToolOutput(await callTool('browser_fill_form', { fields, tabId, sessionId, clientId }))
      return
    }
    case 'handoff': {
      let choices: unknown
      if (flags.choices !== undefined) {
        try { choices = JSON.parse(String(flags.choices)) }
        catch {
          return printToolOutput({
            isError: true,
            content: [{ type: 'text', text: 'Use --choices with a JSON array of 2 to 6 labels.' }],
            structuredContent: { status: 'rejected', reason: 'invalid_choices', next: 'fix_request' },
          })
        }
      }
      printToolOutput(
        await callTool('browser_handoff', {
          message: positional[1] || (choices === undefined ? 'Please complete this step in Chrome, then click "Done, Continue AI".' : ''),
          choices,
          timeoutMs: typeof flags.timeout === 'string' ? Number(flags.timeout) : undefined,
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'hover':
      printToolOutput(await callTool('browser_hover', { target: positional[1], tabId, sessionId }))
      return
    case 'scroll': {
      const dir = positional[1]
      const direction = dir === 'up' || dir === 'down' || dir === 'left' || dir === 'right' ? dir : 'down'
      printToolOutput(
        await callTool('browser_scroll', {
          direction,
          amount: typeof flags.amount === 'string' ? Number(flags.amount) : undefined,
          target: typeof flags.target === 'string' ? flags.target : undefined,
          untilTarget: typeof flags.until === 'string' ? flags.until : undefined,
          maxScrolls: typeof flags['max-scrolls'] === 'string' ? Number(flags['max-scrolls']) : undefined,
          returnDiff: Boolean(flags.diff),
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'batch':
      return runBatchCommand(callTool, positional[1], flags)
    case 'wait':
      return runWaitCommand(callTool, flags)
    case 'fill':
      printToolOutput(
        await callTool('browser_fill', {
          target: positional[1],
          value: positional[2] ?? '',
          strict: Boolean(flags.strict),
          timeoutMs: typeof flags.timeout === 'string' ? Number(flags.timeout) : undefined,
          returnDiff: Boolean(flags.diff),
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    case 'type':
      printToolOutput(
        await callTool('browser_type', {
          target: positional[2] ? positional[1] : undefined,
          text: positional[2] ?? positional[1],
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    case 'key':
      printToolOutput(
        await callTool('browser_press_key', {
          key: positional[1],
          action: flags.down ? 'down' : flags.up ? 'up' : 'press',
          repeat: typeof flags.repeat === 'string' ? Number(flags.repeat) : undefined,
          returnDiff: Boolean(flags.diff),
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    case 'screenshot': {
      const zoomRect = parseRect(flags.zoom)
      const clipRect = parseRect(flags.clip)
      printToolOutput(
        await callTool('browser_screenshot', {
          path: positional[1] || defaultCapturePath(`browserpilot-shot-${Date.now()}.png`),
          fullPage: Boolean(flags['full-page']),
          grid: Boolean(flags.grid),
          gridStep: typeof flags['grid-step'] === 'string' ? Number(flags['grid-step']) : undefined,
          clip: clipRect,
          zoom: zoomRect
            ? { ...zoomRect, scale: typeof flags.scale === 'string' ? Number(flags.scale) : 2 }
            : undefined,
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    }
    case 'labeled-screenshot':
      printToolOutput(
        await callTool('browser_labeled_screenshot', {
          path: positional[1] || defaultCapturePath(`browserpilot-som-${Date.now()}.png`),
          tabId,
          sessionId,
        }),
      )
      return
    case 'console':
      printToolOutput(
        await callTool('browser_console', {
          level: typeof flags.level === 'string' ? flags.level : undefined,
          search: typeof flags.search === 'string' ? flags.search : undefined,
          sinceLastCall: Boolean(flags['since-last']),
          tabId,
          sessionId,
        }),
      )
      return
    case 'network':
      printToolOutput(
        await callTool('browser_network', {
          failedOnly: Boolean(flags.failed),
          search: typeof flags.search === 'string' ? flags.search : undefined,
          requestId: typeof flags['request-id'] === 'string' ? flags['request-id'] : undefined,
          sinceLastCall: Boolean(flags['since-last']),
          tabId,
          sessionId,
        }),
      )
      return
    case 'styles':
      printToolOutput(await callTool('browser_styles', { target: positional[1], tabId, sessionId }))
      return
    case 'react':
      printToolOutput(await callTool('browser_react_info', { target: positional[1], tabId, sessionId }))
      return
    case 'eval':
      printToolOutput(
        await callTool('browser_evaluate', {
          expression: positional[1],
          frame: typeof flags.frame === 'string' ? flags.frame : undefined,
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    case 'perf':
      printToolOutput(
        await callTool('browser_performance', { action: positional[1] || 'metrics', tabId, sessionId }),
      )
      return
    case 'downloads':
      printToolOutput(
        await callTool('browser_downloads', {
          action: positional[1] || 'list',
          downloadDir: typeof flags.dir === 'string' ? flags.dir : undefined,
          filenamePattern: typeof flags.pattern === 'string' ? flags.pattern : undefined,
          timeoutMs: typeof flags.timeout === 'string' ? Number(flags.timeout) : undefined,
          tabId,
          sessionId,
        }),
      )
      return
    case 'record-actions':
      printToolOutput(
        await callTool('browser_action_recorder', {
          action: positional[1] || 'status',
          format: typeof flags.format === 'string' ? flags.format : undefined,
          outputPath: typeof flags.o === 'string' ? flags.o : typeof flags.output === 'string' ? flags.output : undefined,
          tabId,
          sessionId,
          clientId,
        }),
      )
      return
    default:
      throw new Error(`Unknown command "${cmd}". Run "browserpilot --help" for usage.`)
  }
}
