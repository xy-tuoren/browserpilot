import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  AgentActiveTabContext,
  AgentAdapterSpec,
  DetectedAgentInfo,
} from '@browserpilot/protocol'
import { ensureBrowserPilotHome, getBrowserPilotHomeDir } from '../config.js'
import { withFileLock, writeFileAtomic } from '../file-store.js'
import { getSiteMemory } from '../shortcuts-memory.js'

/**
 * Built-in local CLI agent adapter presets covering:
 * 1. Native ACP (Agent Client Protocol) CLIs & official ACP bridges
 * 2. Native structured JSONL CLIs (Claude Code, Codex CLI)
 * Users can override any preset or register arbitrary ACP / JSONL / Stdio CLIs in
 * `~/.browserpilot/agents.json` without changing source code.
 */
export const BUILTIN_AGENT_ADAPTERS: AgentAdapterSpec[] = [
  {
    id: 'agy-acp',
    name: 'Antigravity (ACP)',
    description: 'Local Antigravity CLI over standard Agent Client Protocol (agy acp)',
    protocol: 'acp',
    command: 'agy',
    args: ['acp'],
    mcpInjection: 'acp-native',
    builtin: true,
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    description: 'Local Anthropic Claude Code CLI (stream-json + BrowserPilot HTTP MCP)',
    protocol: 'jsonl',
    jsonlFormat: 'claude',
    command: 'claude',
    args: [
      '-p',
      '{{prompt}}',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
    ],
    resumeArgs: ['--resume', '{{sessionId}}'],
    mcpInjection: 'claude-mcp-config',
    builtin: true,
  },
  {
    id: 'codex-cli',
    name: 'Codex CLI',
    description: 'Local OpenAI Codex CLI (codex exec --json)',
    protocol: 'jsonl',
    jsonlFormat: 'codex',
    command: 'codex',
    args: ['exec', '--json', '{{prompt}}'],
    resumeArgs: ['exec', 'resume', '{{sessionId}}', '--json', '{{prompt}}'],
    mcpInjection: 'codex-config',
    builtin: true,
  },
  {
    id: 'gemini-acp',
    name: 'Gemini CLI (ACP)',
    description: 'Local Google Gemini CLI over standard Agent Client Protocol (gemini --acp)',
    protocol: 'acp',
    command: 'gemini',
    args: ['--acp'],
    mcpInjection: 'acp-native',
    builtin: true,
  },
  {
    id: 'opencode-acp',
    name: 'OpenCode (ACP)',
    description: 'Local OpenCode CLI over standard Agent Client Protocol (opencode acp)',
    protocol: 'acp',
    command: 'opencode',
    args: ['acp'],
    mcpInjection: 'acp-native',
    builtin: true,
  },
  {
    id: 'claude-acp',
    name: 'Claude Code (ACP)',
    description: 'Claude Code via official ACP bridge (claude-agent-acp)',
    protocol: 'acp',
    command: 'claude-agent-acp',
    args: [],
    mcpInjection: 'acp-native',
    builtin: true,
  },
  {
    id: 'codex-acp',
    name: 'Codex (ACP)',
    description: 'Codex CLI via ACP bridge (codex-acp)',
    protocol: 'acp',
    command: 'codex-acp',
    args: [],
    mcpInjection: 'acp-native',
    builtin: true,
  },
]

export function getCustomAgentsPath(): string {
  return path.join(getBrowserPilotHomeDir(), 'agents.json')
}

export async function loadCustomAgentAdapters(): Promise<AgentAdapterSpec[]> {
  try {
    const raw = await fs.readFile(getCustomAgentsPath(), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { agents?: unknown }).agents)
        ? (parsed as { agents: unknown[] }).agents
        : []
    return list
      .filter((item): item is AgentAdapterSpec => {
        if (!item || typeof item !== 'object') return false
        const a = item as Partial<AgentAdapterSpec>
        return (
          typeof a.id === 'string' &&
          a.id.trim().length > 0 &&
          typeof a.command === 'string' &&
          a.command.trim().length > 0 &&
          (a.protocol === 'acp' || a.protocol === 'jsonl' || a.protocol === 'stdio')
        )
      })
      .map((a) => ({
        ...a,
        id: a.id.trim(),
        name: a.name?.trim() || a.id.trim(),
        command: a.command.trim(),
        builtin: false,
      }))
  } catch {
    return []
  }
}

const VALID_ADAPTER_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/

export async function saveCustomAgentAdapter(spec: AgentAdapterSpec): Promise<AgentAdapterSpec> {
  const id = typeof spec.id === 'string' ? spec.id.trim() : ''
  const command = typeof spec.command === 'string' ? spec.command.trim() : ''
  if (!id || !VALID_ADAPTER_ID_RE.test(id)) {
    throw new Error('Agent adapter "id" must be 1-64 characters matching [a-zA-Z0-9._-]')
  }
  if (!command || /[\0\r\n]/.test(command)) {
    throw new Error('Agent adapter "command" is required and cannot contain control characters')
  }
  if (spec.protocol !== 'acp' && spec.protocol !== 'jsonl' && spec.protocol !== 'stdio') {
    throw new Error('Agent adapter "protocol" must be "acp", "jsonl", or "stdio"')
  }
  if (spec.args !== undefined && (!Array.isArray(spec.args) || spec.args.some((a) => typeof a !== 'string'))) {
    throw new Error('Agent adapter "args" must be an array of strings')
  }
  if (
    spec.resumeArgs !== undefined &&
    (!Array.isArray(spec.resumeArgs) || spec.resumeArgs.some((a) => typeof a !== 'string'))
  ) {
    throw new Error('Agent adapter "resumeArgs" must be an array of strings')
  }
  if (
    spec.env !== undefined &&
    (!spec.env || typeof spec.env !== 'object' || Array.isArray(spec.env) || Object.values(spec.env).some((v) => typeof v !== 'string'))
  ) {
    throw new Error('Agent adapter "env" must be a string-to-string record')
  }
  if (spec.timeoutMs !== undefined && (!Number.isFinite(spec.timeoutMs) || spec.timeoutMs < 1_000 || spec.timeoutMs > 3_600_000)) {
    throw new Error('Agent adapter "timeoutMs" must be between 1000 and 3600000 ms')
  }

  const normalized: AgentAdapterSpec = {
    ...spec,
    id,
    name: typeof spec.name === 'string' && spec.name.trim() ? spec.name.trim() : id,
    command,
    builtin: false,
  }
  const filePath = getCustomAgentsPath()
  return await withFileLock(filePath, async () => {
    const current = await loadCustomAgentAdapters()
    const idx = current.findIndex((a) => a.id === id)
    if (idx >= 0) current[idx] = normalized
    else current.push(normalized)
    await ensureBrowserPilotHome()
    await writeFileAtomic(filePath, JSON.stringify(current, null, 2) + '\n', 0o600)
    return normalized
  })
}

export async function removeCustomAgentAdapter(id: string): Promise<boolean> {
  const needle = id.trim()
  const filePath = getCustomAgentsPath()
  return await withFileLock(filePath, async () => {
    const current = await loadCustomAgentAdapters()
    const next = current.filter((a) => a.id !== needle)
    if (next.length === current.length) return false
    await ensureBrowserPilotHome()
    await writeFileAtomic(filePath, JSON.stringify(next, null, 2) + '\n', 0o600)
    return true
  })
}

export async function loadAllAgentAdapters(): Promise<AgentAdapterSpec[]> {
  const custom = await loadCustomAgentAdapters()
  const byId = new Map<string, AgentAdapterSpec>()
  for (const preset of BUILTIN_AGENT_ADAPTERS) {
    byId.set(preset.id, preset)
  }
  for (const userSpec of custom) {
    byId.set(userSpec.id, userSpec)
  }
  return Array.from(byId.values())
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath)
    if (!stat.isFile()) return false
    if (process.platform === 'win32') return true
    await fs.access(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function compareSemverDesc(a: string, b: string): number {
  const parse = (s: string) =>
    s
      .replace(/^v/i, '')
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0)
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0)
    if (diff !== 0) return diff
  }
  return b.localeCompare(a)
}

async function listVersionManagerBinDirs(homeDir: string): Promise<string[]> {
  const dirs: string[] = []
  // Scan NVM installed node versions (newest first) so GUI/LaunchAgent daemons find globally installed npm CLIs
  const nvmVersionsRoot = path.join(homeDir, '.nvm', 'versions', 'node')
  try {
    const entries = (await fs.readdir(nvmVersionsRoot)).sort(compareSemverDesc)
    for (const ver of entries.slice(0, 6)) {
      dirs.push(path.join(nvmVersionsRoot, ver, 'bin'))
    }
  } catch {}
  return dirs
}

/**
 * Returns a deduplicated list of executable search directories combining `PATH` with
 * common user/package-manager/version-manager bin paths. This ensures Chrome Native Messaging
 * and LaunchAgent/systemd daemons (which inherit minimal `/usr/bin:/bin` PATHs) still discover
 * user-installed local CLIs such as `agy`, `claude`, `codex`, `gemini`, `opencode`, and `ffmpeg`.
 */
export async function getAugmentedSearchPaths(
  options: {
    envPath?: string
    homeDir?: string
    platform?: NodeJS.Platform
    extraDirs?: string[]
  } = {},
): Promise<string[]> {
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? os.homedir()
  const delimiter = platform === 'win32' ? ';' : ':'
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  const rawEnvPath = options.envPath ?? process.env.PATH ?? ''
  const candidates: string[] = [
    ...rawEnvPath.split(delimiter).filter(Boolean),
    ...(options.extraDirs ?? []),
    path.dirname(process.execPath),
  ]

  if (platform === 'win32') {
    const appData = process.env.APPDATA || pathMod.join(homeDir, 'AppData', 'Roaming')
    const localAppData = process.env.LOCALAPPDATA || pathMod.join(homeDir, 'AppData', 'Local')
    candidates.push(
      pathMod.join(appData, 'npm'),
      pathMod.join(localAppData, 'pnpm'),
      pathMod.join(homeDir, '.local', 'bin'),
      pathMod.join(homeDir, '.volta', 'bin'),
      pathMod.join(homeDir, '.bun', 'bin'),
      pathMod.join(homeDir, '.cargo', 'bin'),
      pathMod.join(localAppData, 'Programs'),
    )
  } else {
    candidates.push(
      pathMod.join(homeDir, '.local', 'bin'),
      pathMod.join(homeDir, '.claude', 'local'),
      pathMod.join(homeDir, '.opencode', 'bin'),
      pathMod.join(homeDir, '.volta', 'bin'),
      pathMod.join(homeDir, '.asdf', 'shims'),
      pathMod.join(homeDir, '.mise', 'shims'),
      pathMod.join(homeDir, '.fnm', 'current', 'bin'),
      pathMod.join(homeDir, '.npm-global', 'bin'),
      pathMod.join(homeDir, '.pnpm'),
      pathMod.join(homeDir, 'Library', 'pnpm'),
      pathMod.join(homeDir, '.bun', 'bin'),
      pathMod.join(homeDir, '.cargo', 'bin'),
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    )
    if (platform === process.platform) {
      candidates.push(...(await listVersionManagerBinDirs(homeDir)))
    }
  }

  const seen = new Set<string>()
  const out: string[] = []
  for (const dir of candidates) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    const key = platform === 'win32' ? trimmed.toLowerCase() : trimmed
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

/**
 * Builds an augmented `PATH` string for spawned CLI subprocesses so shebangs like
 * `#!/usr/bin/env node` succeed even when Daemon was started by Chrome Native Messaging or launchd.
 */
export async function buildAugmentedEnvPath(resolvedExecutablePath?: string): Promise<string> {
  const extraDirs = resolvedExecutablePath ? [path.dirname(resolvedExecutablePath)] : []
  const dirs = await getAugmentedSearchPaths({ extraDirs })
  return dirs.join(path.delimiter)
}

/**
 * Fast, cross-platform executable lookup across `$PATH` and standard user/NVM/Homebrew bin paths
 * without spawning an interactive shell.
 */
export async function resolveExecutable(
  command: string,
  options?: { envPath?: string; homeDir?: string; platform?: NodeJS.Platform; extraDirs?: string[] },
): Promise<string | null> {
  const trimmed = command.trim()
  if (!trimmed) return null

  if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    return (await isExecutableFile(trimmed)) ? path.resolve(trimmed) : null
  }

  const platform = options?.platform ?? process.platform
  const dirs = await getAugmentedSearchPaths(options)
  const exts =
    platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .filter(Boolean)
      : ['']

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, ext && !trimmed.toLowerCase().endsWith(ext.toLowerCase()) ? trimmed + ext : trimmed)
      if (await isExecutableFile(candidate)) return candidate
    }
  }
  return null
}

export async function listDetectedAgents(): Promise<DetectedAgentInfo[]> {
  const adapters = await loadAllAgentAdapters()
  const results = await Promise.all(
    adapters.map(async (spec): Promise<DetectedAgentInfo> => {
      const resolvedPath = await resolveExecutable(spec.command)
      return {
        id: spec.id,
        name: spec.name,
        description: spec.description,
        protocol: spec.protocol,
        command: spec.command,
        available: Boolean(resolvedPath),
        resolvedPath: resolvedPath ?? undefined,
        builtin: Boolean(spec.builtin),
        supportsResume: spec.protocol === 'acp' || Boolean(spec.resumeArgs?.length),
        supportsPermissions: spec.protocol === 'acp',
      }
    }),
  )
  // Put available agents first while preserving preset order within each group
  return results.sort((a, b) => Number(b.available) - Number(a.available))
}

export async function resolveAgentAdapter(agentId?: string): Promise<{
  spec: AgentAdapterSpec
  resolvedPath: string
}> {
  const adapters = await loadAllAgentAdapters()
  if (agentId?.trim()) {
    const found = adapters.find((a) => a.id === agentId.trim())
    if (!found) {
      throw new Error(`Unknown agent adapter "${agentId}". Check GET /api/agents or ~/.browserpilot/agents.json.`)
    }
    const resolvedPath = await resolveExecutable(found.command)
    if (!resolvedPath) {
      throw new Error(`Agent "${found.name}" command "${found.command}" was not found in PATH.`)
    }
    return { spec: found, resolvedPath }
  }

  for (const spec of adapters) {
    const resolvedPath = await resolveExecutable(spec.command)
    if (resolvedPath) return { spec, resolvedPath }
  }

  throw new Error(
    'No supported local CLI agent found in PATH. Install Claude Code, Antigravity (agy), Codex CLI, Gemini CLI, OpenCode, or register a custom CLI in ~/.browserpilot/agents.json.',
  )
}

export function interpolateTemplateArgs(
  args: string[],
  vars: Record<string, string | undefined>,
): string[] {
  return args.map((arg) =>
    arg.replace(/\{\{(\w+)\}\}/g, (_m, key: string) => vars[key] ?? ''),
  )
}

/**
 * Prepends compact active-page metadata and domain-scoped local Site Memory so any
 * local CLI agent immediately knows which Chrome tab it is helping with.
 */
export async function buildContextualPrompt(
  prompt: string,
  activeTab?: AgentActiveTabContext,
  includePageContext = true,
): Promise<string> {
  if (!includePageContext || !activeTab) return prompt

  const lines: string[] = ['[BrowserPilot Active Browser Context]']
  if (activeTab.tabId !== undefined) lines.push(`- Active tabId: ${activeTab.tabId}`)
  if (activeTab.title) lines.push(`- Page title: ${activeTab.title}`)
  if (activeTab.url) lines.push(`- Page URL: ${activeTab.url}`)
  if (activeTab.pinnedSelector) {
    lines.push(
      `- User-pinned element: ${activeTab.pinnedSelector}${activeTab.pinnedText ? ` ("${activeTab.pinnedText.slice(0, 80)}")` : ''}`,
    )
  }

  if (activeTab.url && /^https?:\/\//i.test(activeTab.url)) {
    try {
      const mem = await getSiteMemory(activeTab.url)
      const keys = Object.keys(mem)
      if (keys.length > 0) {
        lines.push('- Local Site Memory:')
        for (const k of keys.slice(0, 8)) {
          const item = mem[k]
          lines.push(`  * ${k}: ${item.value}${item.note ? ` (${item.note})` : ''}`)
        }
      }
    } catch {
      // ignore memory lookup errors
    }
  }

  if (lines.length === 1) return prompt
  lines.push(
    '- Use BrowserPilot tools (browser_snapshot, browser_find, browser_click, browser_fill, etc.) directly on this tab when browser actions are requested, and pass a concise task name in `tabGroup` (2-5 words / 4-10 Chinese chars summarizing the goal) on your first browser tool call so Chrome\'s Tab Group reflects the task.',
  )
  lines.push('')
  lines.push(prompt)
  return lines.join('\n')
}
