import type { DetectedAgentInfo } from '@browserpilot/protocol'
import { Window } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { permissionKey, readAgentPermission, saveAgentPermission } from '../src/sidepanel/agent-preferences.js'

const agent: DetectedAgentInfo = {
  id: 'local', name: 'Local', available: true, builtin: false, protocol: 'acp',
  command: 'local', resolvedPath: '/bin/local', supportsResume: true, supportsPermissions: true,
}

describe('side panel agent permissions', () => {
  beforeEach(() => { vi.stubGlobal('localStorage', new Window().localStorage) })
  afterEach(() => { vi.unstubAllGlobals() })

  it('keeps grants with the chosen adapter and clears them when returning to browser only', () => {
    expect(saveAgentPermission(agent, 'auto')).toBe(true)
    expect(readAgentPermission({ ...agent, name: 'New display name' })).toBe('auto')
    expect(readAgentPermission({ ...agent, id: 'other' })).toBe('browser-only')
    expect(readAgentPermission({ ...agent, available: false })).toBe('browser-only')
    expect(readAgentPermission({ ...agent, builtin: true })).toBe('browser-only')
    expect(readAgentPermission({ ...agent, protocol: 'stdio' })).toBe('browser-only')
    expect(readAgentPermission({ ...agent, command: 'other' })).toBe('browser-only')
    expect(readAgentPermission({ ...agent, resolvedPath: '/bin/other' })).toBe('browser-only')
    expect(saveAgentPermission(agent, 'browser-only')).toBe(true)
    expect(localStorage.getItem(permissionKey(agent.id))).toBeNull()
    expect(readAgentPermission(agent)).toBe('browser-only')
  })

  it('does not revive an older grant when the replacement cannot be written', () => {
    saveAgentPermission(agent, 'auto')
    const storage = localStorage
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.getItem(key),
      setItem: () => { throw new Error('quota exceeded') },
      removeItem: (key: string) => storage.removeItem(key),
    })
    expect(saveAgentPermission(agent, 'ask')).toBe(false)
    expect(readAgentPermission(agent)).toBe('browser-only')
  })

  it('defaults to browser only for missing, unknown or broken choices', () => {
    expect(readAgentPermission()).toBe('browser-only')
    for (const value of ['auto', 'null', '{}', JSON.stringify({ ...agent, mode: 'invalid', allowLocalTools: true })]) {
      localStorage.setItem(permissionKey(agent.id), value)
      expect(readAgentPermission(agent)).toBe('browser-only')
    }
  })
})
