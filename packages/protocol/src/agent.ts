// ============================================================================
// Unified Local CLI Agent Bridge Specification (ACP / JSONL / Stdio)
// ============================================================================

export type AgentProtocol = 'acp' | 'jsonl' | 'stdio'

export type AgentJsonlFormat = 'claude' | 'codex' | 'gemini' | 'agy' | 'generic'

export type AgentPermissionMode = 'browser-only' | 'ask' | 'auto'

/**
 * Resolves the effective `AgentPermissionMode` from an incoming chat request,
 * preserving full backward compatibility with legacy `{ allowLocalTools?: boolean }` callers.
 */
export function resolveAgentPermissionMode(input?: {
  permissionMode?: unknown
  allowLocalTools?: boolean
}): AgentPermissionMode {
  if (
    input?.permissionMode === 'browser-only' ||
    input?.permissionMode === 'ask' ||
    input?.permissionMode === 'auto'
  ) {
    return input.permissionMode
  }
  return input?.allowLocalTools ? 'auto' : 'browser-only'
}

export type AgentMcpInjectionMode =
  | 'acp-native'
  | 'claude-mcp-config'
  | 'codex-config'
  | 'env-only'
  | 'none'

/**
 * Declarative adapter specification for connecting any local CLI agent to BrowserPilot.
 * Built-in presets cover ACP-native agents (Antigravity, Gemini CLI, OpenCode, ACP bridges)
 * and structured JSONL CLIs (Claude Code, Codex CLI), while users can add or override any
 * custom CLI/script in `~/.browserpilot/agents.json` without modifying source code.
 */
export interface AgentAdapterSpec {
  id: string
  name: string
  description?: string
  protocol: AgentProtocol
  /** Executable name in $PATH or absolute path */
  command: string
  /**
   * CLI arguments. Supports placeholders:
   * `{{prompt}}`, `{{sessionId}}`, `{{cwd}}`, `{{mcpUrl}}`, `{{mcpConfigPath}}`,
   * `{{daemonUrl}}`, `{{daemonToken}}`, `{{tabId}}`.
   */
  args?: string[]
  /** Optional extra arguments appended when resuming an existing session */
  resumeArgs?: string[]
  /** When true (for `stdio` protocol), write prompt to stdin instead of CLI args */
  stdinPrompt?: boolean
  /** Stream parser dialect for `jsonl` protocol */
  jsonlFormat?: AgentJsonlFormat
  /** How BrowserPilot injects its MCP server / Daemon context into the spawned CLI */
  mcpInjection?: AgentMcpInjectionMode
  /** Additional static environment variables */
  env?: Record<string, string>
  /** Default working directory */
  cwd?: string
  /** Execution timeout in ms (default 180000) */
  timeoutMs?: number
  /** True for built-in presets */
  builtin?: boolean
}

export interface DetectedAgentInfo {
  id: string
  name: string
  description?: string
  protocol: AgentProtocol
  command: string
  available: boolean
  resolvedPath?: string
  builtin: boolean
  supportsResume: boolean
  supportsPermissions: boolean
}

export interface AgentTestResult {
  ok: boolean
  agentId: string
  name: string
  protocol: AgentProtocol
  resolvedPath?: string
  durationMs: number
  version?: string
  agentInfo?: { name?: string; version?: string }
  capabilities?: { loadSession?: boolean; mcpHttp?: boolean }
  detail?: string
  error?: string
}

export interface AgentActiveTabContext {
  tabId?: number
  url?: string
  title?: string
  pinnedSelector?: string
  pinnedText?: string
}

export interface AgentChatRequest {
  /** CLI continuation. A handle carries routing only and is never an approval. */
  replyId?: string
  requestReply?: boolean
  /** A fresh, read-only failure diagnosis confined to this tab and URL digest. */
  inspectPageDigest?: string
  /** Recheck the original page before delivering a follow-up answer. */
  replyPageDigest?: string
  /** A pending question with recorded steps. Only the matching server-side
   * capture may supply the first part of this workflow. */
  replyRunId?: string
  /** Ask the daemon to return reusable browser steps from this turn. */
  prepareShortcut?: boolean
  /** Prefer deterministic, single-tab actions for an explicit create-flow request. */
  createShortcut?: boolean
  /** Latest captured replayable steps from an earlier turn in this conversation (for follow-up direct save). */
  previousShortcutSteps?: import('./workflow.js').ReplayFlowStep[]
  /** Browser connection for this turn. The daemon resolves selectors to a stable connection ID. */
  clientId?: string
  /** Adapter ID from GET /api/agents (defaults to highest-priority available agent) */
  agentId?: string
  /** User message or instruction */
  prompt: string
  /** Optional session ID returned by a previous turn for multi-turn continuation */
  sessionId?: string
  /** Stable side-panel conversation for grouping tabs, independent of adapter restarts. */
  conversationId?: string
  /** Optional canonical task phrase for automatic groups. Never raw conversation text. */
  groupTaskLabel?: string
  /** Optional client-chosen run ID for cancellation */
  runId?: string
  /** Working directory for the agent process */
  cwd?: string
  /** Active browser tab metadata automatically injected as page context */
  activeTab?: AgentActiveTabContext
  /** Include current active tab URL/title/Site Memory context (default true) */
  includePageContext?: boolean
  /**
   * Execution permission mode for the invoked local CLI agent:
   * - `'browser-only'` (default): Safe browser-only sandbox; blocks local file/shell tools.
   * - `'ask'`: Unlocks local tools while requiring interactive approval (ACP permission cards / workspace-scoped edits).
   * - `'auto'`: Unlocks local tools and auto-approves permission requests without interactive prompts.
   */
  permissionMode?: AgentPermissionMode
  /**
   * Legacy boolean alias: when `permissionMode` is omitted, `false` maps to `'browser-only'`
   * and `true` maps to `'auto'`.
   */
  allowLocalTools?: boolean
  /** Optional model override if supported by the adapter */
  model?: string
  /** Optional group explicitly requested for new tabs. Existing tabs keep their groups. */
  tabGroup?: string
}

export interface AgentPermissionOption {
  id: string
  label: string
  kind?: 'allow' | 'deny'
}

export interface AgentPermissionDecision {
  requestId: string
  optionId?: string
  allow?: boolean
}

/**
 * Normalized SSE event stream emitted by `POST /api/agent/chat`.
 * Shields the Chrome Side Panel (and SDK clients) completely from per-CLI wire differences.
 */
export type AgentStreamEvent =
  | {
      type: 'session'
      runId: string
      agentId: string
      sessionId: string
      model?: string
      protocol: AgentProtocol
    }
  | {
      type: 'thinking'
      runId: string
      text: string
    }
  | {
      type: 'delta'
      runId: string
      text: string
    }
  | {
      type: 'tool_call'
      runId: string
      callId: string
      name: string
      input?: unknown
    }
  | {
      type: 'tool_result'
      runId: string
      callId: string
      name?: string
      output?: string
      isError?: boolean
      durationMs?: number
    }
  | {
      type: 'permission'
      runId: string
      requestId: string
      title: string
      detail?: string
      toolName?: string
      options: AgentPermissionOption[]
    }
  | {
      type: 'done'
      reply?: { replyId: string; expiresAt: number; clientId?: string; tabId?: number }
      shortcut?: import('./chat-shortcut.js').ChatShortcut
      savedShortcut?: string
      touchedTabIds?: number[]
      runId: string
      sessionId?: string
      text?: string
      stopReason?: string
      durationMs?: number
      costUsd?: number
    }
  | {
      type: 'error'
      runId: string
      message: string
    }
