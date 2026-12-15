import {
  shortcutPreview,
  type AgentActiveTabContext,
  type AssertionDiagnostic,
  type ExtensionLanguage,
  type ShortcutListEntry,
  type ResolvedBrowserTarget,
  type ShortcutAction,
  type ShortcutFailure,
  type ShortcutProgress,
} from '@browserpilot/protocol'
import { displayLabel } from '../page-label.js'
import { daemonFetchJson, type DaemonConnectionInfo } from './api.js'

export interface FlowTarget extends ResolvedBrowserTarget {
  pageDigest?: string
  title: string
  host: string
  browser?: string
}

export interface StepPreview {
  action: ShortcutAction
  detail?: string
}

export interface FlowPreview extends Pick<ShortcutListEntry, 'name' | 'revision' | 'description'> {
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
}

function hostOf(url?: string): string {
  try { return new URL(url || '').host } catch { return '' }
}

// Keep a display-only summary in panel memory. No values, script source, URL query or auth token.
export function previewFlow(input: ShortcutListEntry): FlowPreview {
  const sc = shortcutPreview(input)
  const steps: StepPreview[] = (sc.steps ?? []).map(({ action, ms, target, url }) => ({
    action,
    detail: ms !== undefined ? ms + ' ms' : url ? hostOf(url) : target,
  }))
  if (!steps.length) steps.push({ action: 'script' })
  const description = sc.description === 'Saved from AI Chat' || sc.description === 'Saved from Side Panel Recorder'
    ? undefined : sc.description
  return { name: sc.name, description, revision: sc.revision, steps }
}

export async function fetchFlowPreviews(connection?: DaemonConnectionInfo): Promise<FlowPreview[]> {
  const list = await daemonFetchJson<{ shortcuts?: ShortcutListEntry[] }>('/api/shortcuts?view=preview', { connection })
  return (list.shortcuts ?? []).map(previewFlow)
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
  return { clientId, tabId: tab.tabId, pageDigest, host, title, browser }
}

export function sameTab(a?: FlowTarget, b?: FlowTarget): boolean {
  return !!a && !!b && a.clientId === b.clientId && a.tabId === b.tabId
}

export function samePage(a?: FlowTarget, b?: FlowTarget): boolean {
  return sameTab(a, b) && a?.pageDigest === b?.pageDigest
}
