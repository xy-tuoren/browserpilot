import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

it.each([
  [undefined, 'high-risk'],
  [{ approvalMode: 'off' }, 'off'],
  [{ approvalMode: 'strict' }, 'strict'],
  [{ approvalMode: 'high-risk' }, 'high-risk'],
  [{ language: 'zh' }, 'off'],
] as const)('uses high-risk approval on fresh installs and keeps the saved choice (%j)', async (saved, expected) => {
  const { bgState, loadConfig, STORAGE_CONFIG_KEY } = await import('../src/bg/state.js')
  vi.stubGlobal('chrome', { storage: { local: { get: async () => ({ [STORAGE_CONFIG_KEY]: saved }) } } })
  await loadConfig()
  expect(bgState.config.approvalMode).toBe(expected)
})

it.each([
  { saved: { showHighlights: false }, glow: false, captions: false },
  { saved: { showHighlights: true }, glow: true, captions: true },
  { saved: { showHighlights: false, showEdgeGlow: true, showActionCaptions: true }, glow: true, captions: true },
  { saved: { showHighlights: true, showEdgeGlow: false, showActionCaptions: false }, glow: false, captions: false },
])('preserves existing visual and permission choices on upgrade ($saved)', async ({ saved, glow, captions }) => {
  const { bgState, controlPreferences, loadConfig, STORAGE_CONFIG_KEY } = await import('../src/bg/state.js')
  const config = {
    ...saved, theme: 'light', language: 'en', showGhostCursor: false, authToken: 'test-token',
    approvalMode: 'strict', domainRules: { blockedDomains: ['blocked.test'], allowedDomains: [], trustedDomains: ['trusted.test'] },
  }
  vi.stubGlobal('chrome', { storage: { local: { get: async () => ({ [STORAGE_CONFIG_KEY]: config }) } } })
  await loadConfig()
  expect(bgState.config).toMatchObject(config)
  expect(controlPreferences()).toEqual({
    theme: 'light', language: 'en', showHighlights: saved.showHighlights, showGhostCursor: false,
    showEdgeGlow: glow, showActionCaptions: captions, showAnimations: true,
  })
})
