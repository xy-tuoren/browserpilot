import path from 'node:path'
import { DaemonClient } from '../client.js'
import { isDaemonReachable, readDaemonConfig } from '../config.js'
import { resolveServerEntryDir, type CliFlags } from './args.js'

export type SupportedHookHost = 'claude' | 'codex' | 'antigravity'

export interface HookSnippetOptions {
  nodePath?: string
  cliPath?: string
  closeOpenedTabs?: boolean
  keepAttached?: boolean
}

export interface HostHookSnippet {
  host: SupportedHookHost
  targetFile: string
  note: string
  command: string
  json: Record<string, unknown>
}

function quoteShellArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:-]+$/.test(arg)) return arg
  return `"${arg.replace(/(["\\$`])/g, '\\$1')}"`
}

export function buildTurnEndedCommand(options: HookSnippetOptions = {}): string {
  const nodePath = options.nodePath ?? process.execPath
  const cliPath = options.cliPath ?? path.resolve(resolveServerEntryDir(import.meta.url), 'cli.js')
  const parts = [quoteShellArg(nodePath), quoteShellArg(cliPath), 'hook', 'turn-ended', '--hook-json']
  if (options.closeOpenedTabs) parts.push('--close-opened')
  if (options.keepAttached) parts.push('--keep-attached')
  return parts.join(' ')
}

/**
 * Generates copy-pasteable host `Stop` hook configuration snippets for Claude Code,
 * Codex CLI, and Antigravity CLI/IDE without modifying any user config files on disk.
 */
export function buildHostStopHookSnippet(
  host: SupportedHookHost,
  options: HookSnippetOptions = {},
): HostHookSnippet {
  const command = buildTurnEndedCommand(options)

  if (host === 'claude') {
    return {
      host: 'claude',
      targetFile: '~/.claude/settings.json',
      note: 'Merge into the top-level "hooks" object in ~/.claude/settings.json (or project .claude/settings.json).',
      command,
      json: {
        hooks: {
          Stop: [
            {
              hooks: [
                {
                  type: 'command',
                  command,
                  timeout: 5,
                },
              ],
            },
          ],
        },
      },
    }
  }

  if (host === 'codex') {
    return {
      host: 'codex',
      targetFile: '~/.codex/hooks.json',
      note: 'Add to ~/.codex/hooks.json (enable `[features] codex_hooks = true` in ~/.codex/config.toml if needed).',
      command,
      json: {
        hooks: {
          Stop: [
            {
              hooks: [
                {
                  type: 'command',
                  command,
                  timeout: 5,
                },
              ],
            },
          ],
        },
      },
    }
  }

  return {
    host: 'antigravity',
    targetFile: '~/.gemini/antigravity-cli/hooks.json (or .agents/hooks.json)',
    note: 'Merge this named hook entry into hooks.json. Antigravity uses a flat Stop handler list and expects JSON on stdout (`--hook-json` prints `{}`).',
    command,
    json: {
      'browserpilot-turn-cleanup': {
        Stop: [
          {
            type: 'command',
            command,
            timeout: 5,
          },
        ],
      },
    },
  }
}

export async function runHookCommand(positional: string[], flags: CliFlags): Promise<void> {
  const sub = (positional[1] || '').toLowerCase()

  if (sub === 'print') {
    const rawHost = (positional[2] || 'all').toLowerCase()
    const snippetOpts: HookSnippetOptions = {
      closeOpenedTabs: Boolean(flags['close-opened']),
      keepAttached: Boolean(flags['keep-attached']),
    }

    if (rawHost === 'all') {
      const hosts: SupportedHookHost[] = ['claude', 'codex', 'antigravity']
      if (flags.json) {
        console.log(JSON.stringify(hosts.map((h) => buildHostStopHookSnippet(h, snippetOpts)), null, 2))
        return
      }
      for (const h of hosts) {
        const s = buildHostStopHookSnippet(h, snippetOpts)
        console.log(`\n# ${h.toUpperCase()} — ${s.targetFile}`)
        console.log(`# ${s.note}`)
        console.log(JSON.stringify(s.json, null, 2))
      }
      return
    }

    if (rawHost !== 'claude' && rawHost !== 'codex' && rawHost !== 'antigravity') {
      throw new Error('Usage: browserpilot hook print <claude|codex|antigravity|all> [--close-opened] [--keep-attached]')
    }
    const snippet = buildHostStopHookSnippet(rawHost, snippetOpts)
    if (flags.json) {
      console.log(JSON.stringify(snippet.json, null, 2))
      return
    }
    console.log(`# Target: ${snippet.targetFile}`)
    console.log(`# ${snippet.note}`)
    console.log(JSON.stringify(snippet.json, null, 2))
    return
  }

  if (sub === 'turn-ended') {
    const hookJsonMode = Boolean(flags['hook-json']) || (!process.stdout.isTTY && !flags.json && !flags.quiet)
    const quiet = Boolean(flags.quiet)
    const sessionId =
      typeof flags.s === 'string' ? flags.s : typeof flags.session === 'string' ? flags.session : undefined
    const clientId =
      typeof flags.client === 'string'
        ? flags.client
        : typeof flags.browser === 'string'
          ? flags.browser
          : typeof flags.profile === 'string'
            ? flags.profile
            : undefined
    const closeOpenedTabs = Boolean(flags['close-opened'])
    const detachTabs = !Boolean(flags['keep-attached'])

    const emitResult = (payload: {
      ok: boolean
      daemonRunning: boolean
      detachedTabIds: number[]
      closedTabIds: number[]
      error?: string
    }) => {
      if (quiet) return
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2))
        return
      }
      if (hookJsonMode) {
        // Host Stop hooks (Antigravity/Claude/Codex) accept `{}` with exit code 0 to allow normal stop
        console.log('{}')
        return
      }
      if (!payload.daemonRunning) {
        console.log('BrowserPilot daemon not running; skipped turn cleanup.')
        return
      }
      console.log(
        `Turn cleanup complete (detached: ${payload.detachedTabIds.length}, closed: ${payload.closedTabIds.length})`,
      )
    }

    try {
      const cfg = await readDaemonConfig()
      if (!cfg || !(await isDaemonReachable(cfg))) {
        emitResult({ ok: true, daemonRunning: false, detachedTabIds: [], closedTabIds: [] })
        return
      }
      const res = await new DaemonClient(cfg).notifyTurnEnded({
        clientId,
        sessionId,
        detachTabs,
        closeOpenedTabs,
      })
      emitResult({
        ok: res.ok,
        daemonRunning: true,
        detachedTabIds: res.detachedTabIds,
        closedTabIds: res.closedTabIds,
      })
    } catch (err) {
      // Host Stop hooks MUST NOT block or crash the user's agent turn
      emitResult({
        ok: false,
        daemonRunning: false,
        detachedTabIds: [],
        closedTabIds: [],
        error: err instanceof Error ? err.message : String(err),
      })
    }
    return
  }

  throw new Error(
    'Usage:\n' +
      '  browserpilot hook turn-ended [--session <id>] [--client <id>] [--close-opened] [--keep-attached] [--hook-json] [--quiet]\n' +
      '  browserpilot hook print <claude|codex|antigravity|all> [--close-opened] [--keep-attached]',
  )
}
