import {
  shortcutPreview,
  type AgentActiveTabContext,
  type AssertionDiagnostic,
  type ExtensionLanguage,
  type ShortcutListEntry,
  type ShortcutDatePreset,
  type ResolvedBrowserTarget,
  type ShortcutAction,
  type ShortcutFailure,
  type ShortcutProgress,
} from '@browserpilot/protocol'
import { displayLabel } from '../page-label.js'
import { daemonFetchJson, type DaemonConnectionInfo } from './api.js'

export interface FlowTarget extends ResolvedBrowserTarget {
  pageDigest?: string
  origin?: string
  title: string
  host: string
  browser?: string
}

export interface StepPreview {
  action: ShortcutAction
  destination?: string
  detail?: string
  inputName?: string
  datePreset?: ShortcutDatePreset
  expectedOrigin?: string
}

export interface FlowPreview extends Pick<ShortcutListEntry, 'name' | 'revision' | 'description'> {
  pinned?: boolean
  /** Only a verified /api/demo/open response may opt into the demo routes. */
  demo?: { language: ExtensionLanguage; returnTabId?: number }
  steps: StepPreview[]
}

export interface PanelRun {
  flow: FlowPreview
  target: FlowTarget
  runId?: string
  status: 'starting' | ShortcutProgress | 'done' | 'failed' | 'stopped' | 'unknown'
  reason?: ShortcutFailure
  diagnostic?: AssertionDiagnostic
  completed: number
  startedAt: number
  finishedAt?: number
  legacy?: boolean
  recheckIndex?: number
  checkedPage?: FlowTarget
  /** Only a recheck explicitly requested from this task may join its history. */
  original?: PanelRun
  checks?: PanelRun[]
}

export function hostOf(url?: string): string {
  try { return new URL(url || '').host } catch { return '' }
}

export function originOf(url?: string): string {
  try { return new URL(url || '').origin } catch { return '' }
}

export function flowOrigins(flow: FlowPreview): string[] {
  return [...new Set(flow.steps.flatMap(s => [s.expectedOrigin || '', s.destination || '']).filter(Boolean))]
}

export function flowSites(flow: FlowPreview): string[] {
  return [...new Set(flowOrigins(flow).map(hostOf).filter(Boolean))]
}

/** Display-only profile preferences, keyed by exact saved revision. A reused
 * command must never inherit the title or pin of a different workflow. */
function preferenceKey(flow: FlowPreview) {
  return 'bp_flow_display_v1:' + flow.name + ':' + (flow.revision || '')
}

export function saveFlowDisplay(flow: FlowPreview, patch?: { title?: string; pinned?: boolean }): boolean {
  try {
    const key = preferenceKey(flow)
    if (!patch) localStorage.removeItem(key)
    else {
      const saved = JSON.parse(localStorage.getItem(key) || '{}')
      localStorage.setItem(key, JSON.stringify({ ...saved, ...patch }))
    }
    return true
  } catch { return false }
}

function withDisplay(flow: FlowPreview): FlowPreview {
  try {
    const saved = JSON.parse(localStorage.getItem(preferenceKey(flow)) || '{}')
    if (typeof saved.title === 'string' && saved.title.trim()) flow.description = saved.title.trim().slice(0, 64)
    if (saved.pinned === true) flow.pinned = true
  } catch { /* Profile storage may be disabled. The real command stays usable. */ }
  return flow
}

export function sortFlows(list: FlowPreview[]) {
  return list.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || a.name.localeCompare(b.name))
}

// Keep a display-only summary in panel memory. No values, script source, URL query or auth token.
export function previewFlow(input: ShortcutListEntry): FlowPreview {
  const sc = shortcutPreview(input)
  const steps: StepPreview[] = (sc.steps ?? []).map(({ action, ms, target, url, inputName, datePreset, expectedOrigin }) => ({
    action,
    ...(inputName && { inputName }),
    ...(datePreset && { datePreset }),
    ...(expectedOrigin && { expectedOrigin }),
    ...(url && (action === 'navigate' || action === 'goto') && { destination: originOf(url) }),
    detail: ms !== undefined ? ms + ' ms' : url ? hostOf(url) : target,
  }))
  if (!steps.length) steps.push({ action: 'script' })
  const description = sc.description === 'Saved from AI Chat' || sc.description === 'Saved from Side Panel Recorder'
    ? undefined : sc.description
  return { name: sc.name, description, revision: sc.revision, steps }
}

export async function fetchFlowPreviews(connection?: DaemonConnectionInfo): Promise<FlowPreview[]> {
  const list = await daemonFetchJson<{ shortcuts?: ShortcutListEntry[] }>('/api/shortcuts?view=preview', { connection })
  return sortFlows((list.shortcuts ?? []).map(item => withDisplay(previewFlow(item))))
}

export async function identifyPage(connection: DaemonConnectionInfo | null, tab?: AgentActiveTabContext | null): Promise<FlowTarget | undefined> {
  const clientId = connection?.clientId
  if (!clientId || tab?.tabId === undefined) return
  let pageDigest: string | undefined
  if (tab.url) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tab.url))
    pageDigest = Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, '0')).join('')
  }
  const host = hostOf(tab.url)
  const title = tab.title === tab.url ? host : displayLabel(tab.title) || host
  const browser = [connection.browser, connection.profile?.trim()].filter(Boolean).join(' / ')
  return { clientId, tabId: tab.tabId, pageDigest, origin: originOf(tab.url), host, title, browser }
}

export function sameTab(a?: FlowTarget, b?: FlowTarget): boolean {
  return !!a && !!b && a.clientId === b.clientId && a.tabId === b.tabId
}

export function samePage(a?: FlowTarget, b?: FlowTarget): boolean {
  return sameTab(a, b) && a?.pageDigest === b?.pageDigest
}
