import { randomUUID } from 'node:crypto'
import { SENSITIVE_ASSERTION_LABEL, type RefTarget } from '@browserpilot/protocol'
import type { RawAXNode } from '../snapshot.js'
import type { BrowserPilotTab } from '../tab.js'

// Keep object identity inside the original JS realm. No globals, selectors supplied by the
// caller, or field values. A new form with the same labels is a different target.
const CAPTURE_FIELD = `function() {
  const source = this, root = source.getRootNode(), parent = source.parentNode, form = source.form;
  if (!source.isConnected || !source.id || !parent) return null;
  if (!(source instanceof HTMLTextAreaElement || source instanceof HTMLSelectElement ||
      (source instanceof HTMLInputElement && ['text', 'search', 'number'].includes(source.type)))) return null;
  const identity = el => [el.localName, el.type, el.id, el.name, el.autocomplete,
    ...['aria-label', 'aria-labelledby', 'placeholder', 'title'].map(a => el.getAttribute(a))];
  const key = identity(source);
  if (key.some(v => v && ${SENSITIVE_ASSERTION_LABEL}.test(v.normalize('NFKC'))) ||
      /cc-|password|one-time-code/i.test(source.autocomplete)) return null;
  const selector = '#' + CSS.escape(source.id);
  if (root.querySelectorAll(selector).length !== 1) return null;
  return function(verifyLive) {
    const matches = root.querySelectorAll(selector), current = matches[0];
    if (matches.length !== 1 || !current.isConnected || current.parentNode !== parent ||
        current.form !== form || !identity(current).every((v, i) => v === key[i])) return null;
    if (current === source) return verifyLive ? source : true;
    return source.isConnected ? null : current;
  };
}`

type RemoteResult = { result?: { type?: string; subtype?: string; objectId?: string; value?: unknown } }

/** Short-lived guards for a single batch. Never rebind a previously issued public snapshot ref. */
export class FieldRecovery {
  private readonly group = 'bp-fields-' + randomUUID()
  private readonly sessions = new Set<string | undefined>()
  private readonly guards = new Map<string, { source: RefTarget; objectId: string }>()
  private readonly view: symbol

  constructor(
    private readonly tab: BrowserPilotTab,
    // A paused batch can retain opaque ref pairs. Never retain CDP handles or a DOM fingerprint.
    private readonly bindings = new Map<string, string>(),
  ) {
    this.view = tab.page.navigationToken
  }

  get count(): number { return this.bindings.size }

  async capture(targets: string[]): Promise<void> {
    const { session, snapshots, tabId } = this.tab
    for (const target of new Set(targets)) {
      const original = snapshots.getRef(tabId, target)
      if (!original || this.guards.has(original.ref)) continue
      const bound = this.bindings.get(original.ref)
      const source = bound ? snapshots.getRef(tabId, bound) : original
      if (!source || source.role !== original.role || source.name !== original.name ||
          source.sessionId !== original.sessionId || source.frameId !== original.frameId || !source.name.trim() ||
          !['textbox', 'searchbox', 'spinbutton', 'combobox', 'listbox'].includes(source.role) ||
          SENSITIVE_ASSERTION_LABEL.test(source.name.normalize('NFKC'))) continue
      if (this.view !== this.tab.page.navigationToken) break
      const { sessionId } = source
      this.sessions.add(sessionId)
      const node = await session.send<{ object?: { objectId?: string } }>('DOM.resolveNode', {
        backendNodeId: source.backendDOMNodeId, objectGroup: this.group,
      }, { sessionId }).catch(() => null)
      if (!node?.object?.objectId) continue
      const guard = await session.send<RemoteResult>('Runtime.callFunctionOn', {
        objectId: node.object.objectId, functionDeclaration: CAPTURE_FIELD, objectGroup: this.group,
      }, { sessionId }).catch(() => null)
      if (guard?.result?.type === 'function' && guard.result.objectId) {
        this.guards.set(original.ref, { source, objectId: guard.result.objectId })
      }
    }
  }

  /** Return undefined when a captured field no longer has a unique, verified identity. */
  async resolve(target: string): Promise<string | undefined> {
    const { session, snapshots, tabId, page } = this.tab
    const ref = snapshots.getRef(tabId, target)
    if (!ref) return target
    const guard = this.guards.get(ref.ref)
    if (!guard) return this.bindings.has(ref.ref) ? undefined : target
    const { source, objectId } = guard
    if (this.view !== page.navigationToken || snapshots.getRef(tabId, source.ref)?.backendDOMNodeId !== source.backendDOMNodeId) return
    const { sessionId, frameId, role, name } = source
    const hit = await session.send<RemoteResult>('Runtime.callFunctionOn', {
      objectId, functionDeclaration: 'function(verifyLive) { return this(verifyLive); }',
      arguments: [{ value: ref.ref !== source.ref }], objectGroup: this.group,
    }, { sessionId }).catch(() => null)
    if (hit?.result?.value === true && this.view === page.navigationToken) return target
    if (hit?.result?.subtype !== 'node' || !hit.result.objectId) return
    const ax = await session.send<{ nodes?: RawAXNode[] }>('Accessibility.getPartialAXTree', {
      objectId: hit.result.objectId, fetchRelatives: false,
    }, { sessionId }).catch(() => null)
    const node = ax?.nodes?.[0]
    if (!node?.backendDOMNodeId || node.ignored || node.role?.value !== role || node.name?.value !== name ||
        (node.frameId && frameId && node.frameId !== frameId) || this.view !== page.navigationToken) return
    const next = snapshots.registerRef(tabId, { backendDOMNodeId: node.backendDOMNodeId, role, name, sessionId, frameId })
    this.bindings.set(ref.ref, next)
    return next
  }

  async dispose(): Promise<void> {
    await Promise.all(Array.from(this.sessions, sessionId =>
      this.tab.session.send('Runtime.releaseObjectGroup', { objectGroup: this.group }, { sessionId }).catch(() => {})))
    this.guards.clear()
    this.sessions.clear()
  }
}
