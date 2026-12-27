import { pageRequest } from './task-events.js'
import { observePage } from './observation.js'
import type { ToolDispatchContext } from './types.js'
import { framePointUnchanged, type BrowserPilotTab, type ResolvedElement } from '@browserpilot/core'
import { canCommitAction, classifyActionRisk, matchesDomainPattern, type ApprovalMode, type ExtensionConfig } from '@browserpilot/protocol'
import { addTrustedDomain, isUrlTrustedForApproval, normalizeMemoryDomain } from '../shortcuts-memory.js'

async function readExtensionConfig(tab: BrowserPilotTab): Promise<ExtensionConfig | null> {
  const transport = tab.session.transport as {
    getExtensionConfig?: () => Promise<ExtensionConfig | null>
    rpc?: (method: string, params?: Record<string, unknown>) => Promise<{ config?: ExtensionConfig } | null>
  }
  if (typeof transport.getExtensionConfig === 'function') {
    return await transport.getExtensionConfig().catch(() => null)
  }
  if (typeof transport.rpc !== 'function') return null
  try {
    const cfgRes = await transport.rpc('extension.getConfig')
    if (cfgRes?.config) return cfgRes.config
  } catch {
    // Fallback for legacy/mock transports implementing only extension.getState
  }
  const st = await transport.rpc('extension.getState').catch(() => null)
  return st?.config ?? null
}

function resolveModeFromConfig(cfg: ExtensionConfig | null, explicit?: ApprovalMode): ApprovalMode {
  if (explicit === 'off' || explicit === 'high-risk' || explicit === 'strict') {
    return explicit
  }
  const envRaw = (process.env.BROWSERPILOT_APPROVAL_MODE || '').trim().toLowerCase()
  if (envRaw === 'high-risk' || envRaw === 'strict' || envRaw === 'off') {
    return envRaw
  }
  const m = cfg?.approvalMode
  if (m === 'high-risk' || m === 'strict') return m
  return 'off'
}

export async function resolveApprovalMode(
  tab: BrowserPilotTab,
  explicit?: ApprovalMode,
): Promise<ApprovalMode> {
  if (explicit === 'off' || explicit === 'high-risk' || explicit === 'strict') {
    return explicit
  }
  const envRaw = (process.env.BROWSERPILOT_APPROVAL_MODE || '').trim().toLowerCase()
  if (envRaw === 'high-risk' || envRaw === 'strict' || envRaw === 'off') {
    return envRaw
  }
  const cfg = await readExtensionConfig(tab)
  return resolveModeFromConfig(cfg, explicit)
}

interface ApprovalInput {
  action: string
  target?: string
  element?: ResolvedElement
  point?: { x: number; y: number }
  activationKey?: 'Enter' | 'Space'
  keyPhase?: 'down' | 'up'
  detail?: string
  explicitMode?: ApprovalMode
}

// Read the action's label, never user-entered values or the contents of a form.
// readElementProperty uses the same frame, shadow and locator resolution as clicks.
interface ControlEvidence { label: string; inFrame?: boolean; controlId?: string }
const CONTROL_LABEL = `function(enter) {
  let el = this;
  if (!el?.closest || el.matches('body,html')) return '';
  if (enter && el.matches('input') && el.form) {
    el = el.form.querySelector('button:not([type]), button[type="submit"], input[type="submit"]') || el;
  }
  el = el.closest('button,a[href],[role="button"],[role="menuitem"],input,select,textarea,[contenteditable]') || el;
  const label = el.getAttribute('aria-label') || el.getAttribute('title') || '';
  if (el.isContentEditable || el.matches('input:not([type="submit"]):not([type="button"]):not([type="reset"]),textarea,select,[role="textbox"]')) {
    return label.slice(0, 120);
  }
  const text = el.matches('input') ? el.value : el.innerText || el.textContent || '';
  return {
    label: [label, text.trim() === label || text.length > 160 ? '' : text].join(' ').trim().slice(0, 200),
    inFrame: el.ownerDocument.defaultView !== el.ownerDocument.defaultView.top,
    controlId: [el.id, el.getAttribute('data-testid'), el.getAttribute('name')].filter(Boolean).join(' ').slice(0, 300),
  };
}`

async function readActionEvidence(tab: BrowserPilotTab, input: ApprovalInput): Promise<ControlEvidence> {
  const normalize = (result: string | ControlEvidence, fallback = ''): ControlEvidence => {
    if (typeof result === 'string') return { label: result || fallback }
    return { ...result, label: result.label || fallback }
  }
  if (input.point || input.activationKey) {
    const start = input.point
      ? `document.elementFromPoint(${input.point.x}, ${input.point.y})`
      : 'document.activeElement'
    const child = input.point
      ? `el.shadowRoot?.elementFromPoint(${input.point.x}, ${input.point.y})`
      : 'el.shadowRoot?.activeElement || el.contentDocument?.activeElement'
    return normalize(await tab.page.evaluate<string | ControlEvidence>(`(() => {
      let el = ${start};
      while (el) {
        const inner = ${child};
        if (!inner || inner === el) break;
        el = inner;
      }
      return el ? (${CONTROL_LABEL}).call(el, ${input.activationKey === 'Enter'}) : '';
    })()`).catch(() => ''))
  }
  if (!input.target) return { label: '' }
  const ref = tab.snapshots.getRef(tab.tabId, input.target)
  if (input.element) {
    return normalize(await tab.page.readElementProperty<string | ControlEvidence>(input.element, CONTROL_LABEL), ref?.name)
  }
  if (ref?.name) return { label: ref.name }
  return normalize(await tab.page.readElementProperty<string | ControlEvidence>(input.target, CONTROL_LABEL, 250).catch(() => ''))
}

async function stillMatchesApproval(
  tab: BrowserPilotTab, input: ApprovalInput, url: string, evidence: ControlEvidence,
): Promise<boolean> {
  if (url && (await tab.page.getUrlAndTitle()).url !== url) return false
  if (input.element) {
    // Keep the resolved node alive through the prompt. Reusing a selector could
    // approve an unrelated replacement control at the exact same coordinates.
    const { center, frameOffset } = input.element
    const x = center.x - (frameOffset?.x ?? 0)
    const y = center.y - (frameOffset?.y ?? 0)
    const hit = await tab.page.readElementProperty<boolean>(input.element, `function() {
      if (!this.isConnected || this.matches(':disabled,[aria-disabled="true"]')) return false;
      const node = this.getRootNode().elementFromPoint(${x}, ${y});
      return node && (this.contains(node) || (node.matches('button,a[href],[role="button"]') && node.contains(this)) ||
        Array.from(this.labels || []).some(label => label.contains(node)));
    }`)
    if (!hit || !await framePointUnchanged(tab.session, input.element)) return false
  }
  if (input.element || input.point || input.activationKey) {
    const current = await readActionEvidence(tab, input)
    return current.label === evidence.label && current.controlId === evidence.controlId && current.inFrame === evidence.inFrame
  }
  return true
}

export class ApprovalError extends Error {
  constructor(readonly reason: 'approval_denied' | 'approval_expired' | 'approval_cancelled' | 'approval_changed', message: string) {
    super(message)
  }
}

export async function enforceActionApproval(tab: BrowserPilotTab, input: ApprovalInput, ctx?: ToolDispatchContext): Promise<void> {
  const signals = [ctx?.call?.signal, ctx?.batchSignal, ctx?.shortcutRun?.delaySignal].filter((s): s is AbortSignal => !!s)
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
  const checkCancelled = () => {
    if (signal?.aborted) throw new ApprovalError('approval_cancelled', 'Approval was cancelled before the action.')
  }
  checkCancelled()
  const mode = await resolveApprovalMode(tab, input.explicitMode)
  checkCancelled()
  // Even in automatic mode, check the label of an action that can commit a change.
  if (mode === 'off' && !canCommitAction(input.action)) return
  const [meta, evidence] = await Promise.all([
    tab.page.getUrlAndTitle().catch(() => ({ url: '', title: '' })),
    readActionEvidence(tab, input),
  ])
  const { label: targetText, inFrame, controlId } = evidence
  const assessment = classifyActionRisk({
    mode,
    action: input.action,
    target: input.target,
    targetText, inFrame, controlId,
    url: meta.url,
  })
  checkCancelled()
  if (assessment.risk !== 'high') return

  // Each extension profile owns its trust decisions. Never let persisted trust
  // suppress a one-time decision or restore revoked trust from a different profile.
  const transport = tab.session.transport
  const usesExtensionConfig = typeof transport.getExtensionConfig === 'function' || 'rpc' in transport
  const allowSiteTrust = !assessment.requiresOneTimeApproval
  const extCfg = allowSiteTrust && usesExtensionConfig ? await readExtensionConfig(tab) : null
  if (allowSiteTrust) {
    const trusted = usesExtensionConfig
      ? (extCfg?.domainRules?.trustedDomains ?? []).some(domain => matchesDomainPattern(meta.url, domain))
      : await isUrlTrustedForApproval(meta.url)
    checkCancelled()
    if (trusted) return
  }
  const detail =
    input.detail ||
    `${input.action}${input.target ? ` ${input.target}` : ''}${targetText ? ` ("${targetText.slice(0, 60)}")` : ''}`
  // Allow time for the final receipt and cleanup before the caller times out.
  const expiresAt = Math.min(Date.now() + 45_000, (ctx?.call?.deadline ?? Infinity) - 3_000)
  const timeoutMs = expiresAt - Date.now()
  if (timeoutMs <= 0) throw new ApprovalError('approval_expired', 'No time left for page approval. Action not sent.')
  checkCancelled()
  const close = pageRequest(tab, ctx, input.action, expiresAt, input.keyPhase === 'up')
  const point = input.element?.center ?? input.point
  const box = input.element?.box
  const res = await tab.page.requestActionApproval({
    signal, timeoutMs, action: input.keyPhase ? 'key_' + input.keyPhase : input.action, detail, reason: assessment.reason, allowSiteTrust,
    targetLabel: !input.detail && (input.action === 'click' || input.action === 'tap') ? targetText : undefined,
    target: point && {
      cx: point.x, cy: point.y, x: box?.x ?? point.x, y: box?.y ?? point.y,
      width: box?.width ?? 0, height: box?.height ?? 0,
    },
  }).finally(close)
  checkCancelled()
  if (res.timedOut || Date.now() >= expiresAt) throw new ApprovalError('approval_expired', 'Page approval timed out. Action not sent.')
  if (res.pageChanged) throw new ApprovalError('approval_changed', 'The page changed during approval. Inspect it before retrying.')
  if (!res.approved) throw new ApprovalError('approval_denied', 'Page approval denied. Action not sent.')

  if (!await stillMatchesApproval(tab, input, meta.url, evidence)) {
    throw new ApprovalError('approval_changed', 'The page or target changed during approval. Inspect the page again before retrying.')
  }
  checkCancelled()

  if (allowSiteTrust && res.trustSite && (res.hostname || meta.url)) {
    const host = res.hostname || meta.url
    // Keep extension trust profile-scoped; importing the shared local list here
    // would restore previously revoked sites whenever any other site is trusted.
    const extRpc = (
      tab.session.transport as {
        rpc?: (method: string, params?: Record<string, unknown>) => Promise<unknown>
      }
    ).rpc
    if (typeof extRpc === 'function' && extCfg) {
      const currentCfg = (await readExtensionConfig(tab)) ?? extCfg
      const mergedTrusted = Array.from(new Set([...(currentCfg.domainRules?.trustedDomains ?? []), normalizeMemoryDomain(host)]))
      await extRpc
        .call(tab.session.transport, 'extension.setConfig', {
          domainRules: {
            ...currentCfg.domainRules,
            trustedDomains: mergedTrusted,
          },
        })
        .catch(() => {})
    } else if (!usesExtensionConfig) {
      await addTrustedDomain(host).catch(() => [])
    }
    checkCancelled()
    if (!await stillMatchesApproval(tab, input, meta.url, evidence)) {
      throw new ApprovalError('approval_changed', 'The page or target changed while saving the site preference.')
    }
    checkCancelled()
  }
}

export async function appendPostActionDiff(
  tab: BrowserPilotTab,
  baseText: string,
  returnDiff: unknown,
): Promise<string> {
  if (!returnDiff) return baseText
  const snap = await observePage(tab, { viewportOnly: true, showDiffSinceLastCall: true, maxChars: 6_000 })
    .catch(() => null)
  if (!snap?.text) return baseText
  return `${baseText}\n\n--- Page Diff ---\n${snap.text}`
}
