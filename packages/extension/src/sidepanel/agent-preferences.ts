import type { AgentPermissionMode, DetectedAgentInfo } from '@browserpilot/protocol'
import { STORAGE_AGENT_KEY } from './chat-utils.js'

// Extension-origin storage is profile-local. Synchronous writes survive closing
// the panel immediately after choosing a mode and do not race chat restoration.
export function lastAgentId(): string {
  try { return localStorage.getItem(STORAGE_AGENT_KEY) ?? '' } catch { return '' }
}

export function rememberAgentId(id: string): void {
  if (!id) return
  try { localStorage.setItem(STORAGE_AGENT_KEY, id) } catch {}
}

export function permissionKey(id: string): string {
  return 'bp_sidepanel_agent_permission_v1:' + id
}

export function readAgentPermission(agent?: DetectedAgentInfo): AgentPermissionMode {
  if (!agent?.available) return 'browser-only'
  try {
    const raw = localStorage.getItem(permissionKey(agent.id))
    if (raw) {
      const saved = JSON.parse(raw)
      // An adapter can be replaced under the same ID. Do not carry a grant
      // over to a different executable, protocol, or custom/built-in adapter.
      if (saved?.command === agent.command && saved.protocol === agent.protocol &&
          saved.builtin === agent.builtin && saved.resolvedPath === agent.resolvedPath &&
          (saved.mode === 'ask' || saved.mode === 'auto')) return saved.mode
    }
  } catch {}
  return 'browser-only'
}

export function saveAgentPermission(agent: DetectedAgentInfo, mode: AgentPermissionMode): boolean {
  const key = permissionKey(agent.id)
  try {
    if (mode === 'browser-only') localStorage.removeItem(key)
    else {
      const { command, protocol, builtin, resolvedPath } = agent
      localStorage.setItem(key, JSON.stringify({ mode, command, protocol, builtin, resolvedPath }))
    }
    return true
  } catch {
    // If saving a downgrade fails (e.g. storage quota), discard any older grant.
    try { localStorage.removeItem(key) } catch {}
    return false
  }
}
