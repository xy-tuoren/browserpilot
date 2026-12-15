import { observePage } from './observation.js'
import type { BrowserPilotTab } from '@browserpilot/core'
import { classifyActionRisk, matchesDomainPattern, type ApprovalMode, type ExtensionConfig } from '@browserpilot/protocol'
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

export async function enforceActionApproval(
  tab: BrowserPilotTab,
  input: {
    action: string
    target?: string
    detail?: string
    explicitMode?: ApprovalMode
  },
): Promise<void> {
  const hasExplicitOrEnv =
    input.explicitMode === 'off' ||
    input.explicitMode === 'high-risk' ||
    input.explicitMode === 'strict' ||
    ['off', 'high-risk', 'strict'].includes((process.env.BROWSERPILOT_APPROVAL_MODE || '').trim().toLowerCase())

  let extCfg: ExtensionConfig | null = hasExplicitOrEnv ? null : await readExtensionConfig(tab)
  const mode = resolveModeFromConfig(extCfg, input.explicitMode)
  if (mode === 'off') return

  const [meta, loadedCfg] = await Promise.all([
    tab.page.getUrlAndTitle().catch(() => ({ url: '', title: '' })),
    extCfg ? Promise.resolve(extCfg) : readExtensionConfig(tab),
  ])
  extCfg = loadedCfg

  // Each extension profile owns its trust decisions. Local trust is only used for
  // direct CDP connections, so revocation in one profile cannot be undone by disk state.
  const transport = tab.session.transport as {
    getExtensionConfig?: unknown
    rpc?: unknown
  }
  const usesExtensionConfig = typeof transport.getExtensionConfig === 'function' || typeof transport.rpc === 'function'
  const trusted = usesExtensionConfig
    ? (extCfg?.domainRules?.trustedDomains ?? []).some((domain) => matchesDomainPattern(meta.url, domain))
    : await isUrlTrustedForApproval(meta.url)
  if (trusted) {
    return
  }

  let targetText: string | undefined
  if (input.target) {
    const refEntry = tab.snapshots.getRef(tab.tabId, input.target)
    if (refEntry?.name) {
      targetText = refEntry.name
    } else if (/^[#.[a-zA-Z]/.test(input.target) && !input.target.includes('=')) {
      targetText = await tab.page
        .evaluate<string>(
          `(() => {
            try {
              const el = document.querySelector(${JSON.stringify(input.target)});
              return el ? ((el.innerText || el.textContent || el.getAttribute?.('aria-label') || el.value || '').trim().slice(0, 120)) : '';
            } catch { return ''; }
          })()`,
        )
        .catch(() => '')
    }
  }

  const assessment = classifyActionRisk({
    mode,
    action: input.action,
    target: input.target,
    targetText,
    url: meta.url,
  })
  if (assessment.risk !== 'high') return

  const detail =
    input.detail ||
    `${input.action}${input.target ? ` ${input.target}` : ''}${targetText ? ` ("${targetText.slice(0, 60)}")` : ''}`
  const res = await tab.page.requestActionApproval({
    action: input.action,
    detail,
    reason: assessment.reason,
  })
  if (!res.approved) {
    throw new Error(
      res.timedOut
        ? `High-risk action "${detail}" timed out waiting for user confirmation.`
        : `High-risk action "${detail}" was denied by user.`,
    )
  }

  if (res.trustSite && (res.hostname || meta.url)) {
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
