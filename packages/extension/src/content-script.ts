/**
 * BrowserPilot Content Script (Isolated World, bundled as classic IIFE).
 * Idempotently initializes visual feedback overlay, element picker/pinning,
 * and zero-debugger live Side-Panel codegen recording.
 */

import { setSidePanelCodegenState } from './content/codegen.js'
import type { ControlBanner, ControlPreferences } from './content/control-bar.js'
import {
  moveGhostCursor,
  removeOrphanedOverlayHost,
  safeSendRuntimeMessage,
  setOverlayPreferences,
  setOverlayVisible,
  setPageMark,
  showActivity,
  updateControlBanner,
} from './content/overlay.js'
import { pinLastRightClickedElement, recordContextMenuTarget, startElementPicker } from './content/picker.js'

function bootstrapContentScript(): void {
  // Remove any orphaned floating capsule left behind in open tabs before an extension reload
  removeOrphanedOverlayHost()

  document.addEventListener(
    'contextmenu',
    (e) => {
      recordContextMenuTarget(e.target)
    },
    true,
  )

  let receivedBanner = false
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false
    if (msg.type === 'browserpilot:page-mark') {
      setPageMark(msg.mark)
      sendResponse({ ok: true })
      return false
    }
    if (msg.type === 'browserpilot:control-banner') {
      receivedBanner = true
      // The daemon loses its CDP context on detach. Remove the abandoned
      // isolated-world card locally, without reattaching the debugger.
      if (msg.clearDecision) {
        document.getElementById('__browserpilot_handoff_host')?.remove()
        document.getElementById('__browserpilot_approval_host')?.remove()
      }
      updateControlBanner(msg)
      sendResponse({ ok: true })
      return false
    }
    setOverlayPreferences(msg)
    // The picker and recorder can start on tabs that have not received banner updates.
    if (msg.type === 'browserpilot:start-picker' || (msg.type === 'browserpilot:set-codegen' && msg.active)) {
      void safeSendRuntimeMessage<ControlPreferences>({
        type: 'browserpilot:get-tab-banner',
      }).then((res) => { if (res) setOverlayPreferences(res) })
    }
    if (msg.type === 'browserpilot:set-overlay-visible') {
      setOverlayVisible(Boolean(msg.visible))
      sendResponse({ ok: true })
      return false
    }
    if (msg.type === 'browserpilot:highlight') {
      showActivity(msg)
      sendResponse({ ok: true })
      return false
    }
    if (msg.type === 'browserpilot:ghost-cursor') {
      moveGhostCursor(Number(msg.x ?? 0), Number(msg.y ?? 0), Boolean(msg.clicking))
      sendResponse({ ok: true })
      return false
    }
    if (msg.type === 'browserpilot:start-picker') {
      startElementPicker()
      sendResponse({ ok: true })
      return false
    }
    if (msg.type === 'browserpilot:pin-last-right-clicked') {
      sendResponse(pinLastRightClickedElement())
      return false
    }
    if (msg.type === 'browserpilot:set-codegen') {
      setSidePanelCodegenState(Boolean(msg.active), Boolean(msg.assertMode))
      sendResponse({ ok: true })
      return false
    }
    return false
  })

  // Re-sync in-page control banner, language & live codegen state after navigation or on-demand injection
  void safeSendRuntimeMessage<Partial<ControlBanner> & {
    codegenActive?: boolean
    codegenAssertMode?: boolean
  }>({
    type: 'browserpilot:get-tab-banner',
  }).then((res) => {
    if (res && typeof res === 'object') {
      // A newer push (e.g. detach during navigation) supersedes the initial read.
      if (!receivedBanner) {
        if (res.active) updateControlBanner({ ...res, active: true })
        else setOverlayPreferences(res)
      }
      if (res.codegenActive) {
        setSidePanelCodegenState(true, Boolean(res.codegenAssertMode))
      }
    }
  })
}

const bootGuard = globalThis as { __browserpilotContentBooted?: boolean }
if (!bootGuard.__browserpilotContentBooted) {
  bootGuard.__browserpilotContentBooted = true
  bootstrapContentScript()
}
