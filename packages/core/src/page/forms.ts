import path from 'node:path'
import type { TabCDPSession } from '../cdp-client.js'
import { sleep, waitForCondition } from '../wait.js'
import { ActionabilityError, releaseResolvedElement } from './actionability.js'
import type {
  ClickOptions,
  FileChooserHandle,
  FillOptions,
  FormFieldInput,
  FormFillResult,
  PageActionReadyMeta,
  ResolvedElement,
  WaitForFileChooserOptions,
} from './types.js'

export interface PageFormsDeps {
  session: TabCDPSession
  evaluate: <T = unknown>(expression: string) => Promise<T>
  resolveElement: (
    target: string,
    timeoutMs?: number,
    options?: { allowHidden?: boolean; strict?: boolean; needBackendNodeId?: boolean },
  ) => Promise<ResolvedElement>
  resolveActionableForClick: (
    target: string,
    options?: { timeoutMs?: number; force?: boolean; strict?: boolean },
  ) => Promise<{ el: ResolvedElement; underOwnPill: boolean }>
  resolveActionableForFill: (
    target: string,
    options?: { timeoutMs?: number; force?: boolean; strict?: boolean },
  ) => Promise<{ el: ResolvedElement; underOwnPill: boolean; isContentEditable: boolean }>
  mouseClick: (x: number, y: number, underOwnPill?: boolean) => Promise<void>
  pressKey: (combo: string) => Promise<void>
  click: (target: string, options?: ClickOptions) => Promise<void>
}

export async function fillElement(
  deps: PageFormsDeps,
  target: string,
  value: string,
  options: FillOptions,
  markReady: (meta?: PageActionReadyMeta) => Promise<void>,
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 8_000)
  // Replacement fills are idempotent; an append may already have reached a
  // remounted control, so replaying it could duplicate user data.
  for (let attempt = 0; attempt < 2; attempt++) {
    const complete = await fillElementAttempt(deps, target, value, {
      ...options,
      timeoutMs: Math.max(0, deadline - Date.now()),
    }, markReady)
    if (complete) return
    if (options.clear === false) {
      throw new Error(`Input "${target}" changed while appending. The text may already be present; inspect the field before retrying.`)
    }
    if (Date.now() >= deadline) break
  }
  throw new Error(`Input "${target}" changed while filling and could not be verified after a bounded retry.`)
}

async function fillElementAttempt(
  deps: PageFormsDeps,
  target: string,
  value: string,
  options: FillOptions,
  markReady: (meta?: PageActionReadyMeta) => Promise<void>,
): Promise<boolean> {
  const deadline = Date.now() + (options.timeoutMs ?? 8_000)
  const checked = await deps.resolveActionableForFill(target, {
    timeoutMs: options.timeoutMs,
    force: options.force,
    strict: options.strict,
  })
  let el = checked.el
  const underOwnPill = checked.underOwnPill

  try {
  await markReady({ box: el.box, point: el.center, element: el })
  deps.session.showActivity('fill', { point: el.center, box: el.box })

  if (underOwnPill) {
    await deps
      .evaluate(`(() => { const h = document.getElementById('__browserpilot_ui_host'); if (h) h.style.display = 'none'; })()`)
      .catch(() => {})
  }
  try {
    await deps.mouseClick(el.center.x, el.center.y)
  } finally {
    if (underOwnPill) {
      await deps
        .evaluate(`(() => { const h = document.getElementById('__browserpilot_ui_host'); if (h) h.style.display = ''; })()`)
        .catch(() => {})
    }
  }

  const shouldClear = options.clear !== false
  const selectAllFn = `function() {
    if (!this.isConnected) return { hadContent: false, isContentEditable: false, connected: false, isFocused: false, beforeValue: '' };
    const doc = this.ownerDocument || document;
    const win = doc.defaultView || window;
    if (typeof this.focus === 'function') this.focus();
    let act = doc.activeElement;
    while (act && act.shadowRoot && act.shadowRoot.activeElement) act = act.shadowRoot.activeElement;
    const isFocused = Boolean(act && (act === this || this.contains(act)));
    const isCE = Boolean(this.isContentEditable);
    const beforeValue = isCE ? (this.innerText ?? this.textContent ?? '').replace(/\\u200B/g, '') : typeof this.value === 'string' ? this.value : '';
    // A native date editor has independently editable parts. Backspace on one
    // of them emits an empty value before the actual date reaches the page.
    if (this instanceof win.HTMLInputElement && this.type === 'date') {
      return { isDate: true, connected: this.isConnected, beforeValue, isFocused, hadContent: !!beforeValue, isContentEditable: false };
    }
    let hadContent = false;
    if (${shouldClear}) {
      if (!isCE && typeof this.value === 'string') {
        hadContent = this.value.length > 0;
        if (hadContent) {
          try {
            if (typeof this.select === 'function') this.select();
            if (typeof this.setSelectionRange === 'function') {
              this.setSelectionRange(0, this.value.length);
            }
          } catch {}
        }
      } else if (isCE) {
        const rawText = (this.innerText ?? this.textContent ?? '').replace(/\\u200B/g, '');
        hadContent = rawText.replace(/\\n+$/, '').length > 0;
        if (hadContent) {
          const range = doc.createRange();
          range.selectNodeContents(this);
          const sel = win.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
      }
    } else {
      // Append mode (clear: false): move caret deterministically to the end of existing text
      if (!isCE && typeof this.value === 'string') {
        try {
          if (typeof this.setSelectionRange === 'function') {
            const len = this.value.length;
            this.setSelectionRange(len, len);
          }
        } catch {}
      } else if (isCE) {
        try {
          const range = doc.createRange();
          range.selectNodeContents(this);
          range.collapse(false);
          const sel = win.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        } catch {}
      }
    }
    return { hadContent, isContentEditable: isCE, connected: this.isConnected, isFocused, beforeValue };
  }`

  type SelState = {
    isDate?: boolean
    hadContent: boolean
    isContentEditable: boolean
    connected: boolean
    isFocused: boolean
    beforeValue: string
  }

  const selectRes = await deps.session
    .send<{ result?: { value?: SelState } }>(
      'Runtime.callFunctionOn',
      { objectId: el.objectId, returnByValue: true, functionDeclaration: selectAllFn },
      { sessionId: el.sessionId },
    )
    .catch(() => null)

  let selState = selectRes?.result?.value
  if (!selState || !selState.connected) {
    releaseResolvedElement(deps.session, el)
    el = (await deps.resolveActionableForFill(target, {
      timeoutMs: Math.max(0, Math.min(deadline - Date.now(), 2_000)),
      strict: options.strict,
      force: options.force,
    })).el
    await markReady({ box: el.box, point: el.center, element: el })
    const retrySel = await deps.session
      .send<{ result?: { value?: SelState } }>(
        'Runtime.callFunctionOn',
        { objectId: el.objectId, returnByValue: true, functionDeclaration: selectAllFn },
        { sessionId: el.sessionId },
      )
      .catch(() => null)
    selState = retrySel?.result?.value
    if (!selState?.connected) return false
  }

  if (!selState.isDate && shouldClear && selState.hadContent && selState.isFocused) {
    if (selState.isContentEditable) {
      // Rich-text editors (ProseMirror, Slate, TipTap, Draft.js, Quill) track internal state
      // through native editing commands rather than raw DOM mutations.
      await deps.pressKey(process.platform === 'darwin' ? 'Cmd+a' : 'Ctrl+a')
    }
    await deps.pressKey('Backspace')
    // Clearing can itself remount the control or transfer focus. Never send
    // insertText to a different field merely because the old field was focused.
    const afterClear = await deps.session.send<{ result?: { value?: { connected: boolean; focused: boolean } } }>(
      'Runtime.callFunctionOn',
      {
        objectId: el.objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          let active = this.ownerDocument.activeElement;
          while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
          return { connected: this.isConnected, focused: active === this || this.contains(active) };
        }`,
      },
      { sessionId: el.sessionId },
    )
    if (!afterClear.result?.value?.connected) return false
    selState.isFocused = afterClear.result.value.focused
  }

  if (!selState.isDate && value.length > 0 && selState.isFocused) {
    await deps.session.send('Input.insertText', { text: value })
  }

  const fallback = await deps.session
    .send<{ result?: { value?: string }; exceptionDetails?: unknown }>(
      'Runtime.callFunctionOn',
      {
        objectId: el.objectId,
        returnByValue: true,
        arguments: [{ value }, { value: selState.beforeValue }, { value: shouldClear }],
        functionDeclaration: `function(expected, beforeVal, clearMode) {
          if (!this.isConnected) return;
          const tag = this.tagName?.toLowerCase();
          if (tag === 'input' || tag === 'textarea') {
            const applyNativeValue = (nextVal) => {
              const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (setter) setter.call(this, nextVal);
              else this.value = nextVal;
              this.dispatchEvent(new Event('input', { bubbles: true }));
              this.dispatchEvent(new Event('change', { bubbles: true }));
            };
            if (tag === 'input' && this.type === 'date') {
              const next = clearMode ? expected : beforeVal + expected;
              const probe = this.ownerDocument.createElement('input');
              probe.type = 'date';
              probe.min = this.min;
              probe.max = this.max;
              probe.value = next;
              if (probe.value !== next || probe.validity.rangeOverflow || probe.validity.rangeUnderflow) return 'invalid-date';
              if (this.value !== next) applyNativeValue(next);
              return;
            }
            if (!clearMode) {
              // Append mode: only fall back if insertText had no effect at all
              if (expected.length > 0 && this.value === beforeVal) {
                applyNativeValue(beforeVal + expected);
              }
              return;
            }
            if (this.value !== expected) {
              // Respect controlled mask/formatters (e.g. phone spaces or thousand commas) when insertText already succeeded
              const stripMask = (s) => String(s).replace(/[\\s,_-]/g, '').toLowerCase();
              if (this.type !== 'password' && stripMask(expected).length > 0 && this.value !== beforeVal && stripMask(this.value) === stripMask(expected)) {
                return;
              }
              applyNativeValue(expected);
            }
            return;
          }
          if (this.isContentEditable && expected.length > 0) {
            const current = (this.innerText ?? this.textContent ?? '').replace(/\\u200B/g, '').trim();
            if (!current.includes(expected.trim())) {
              try {
                const doc = this.ownerDocument || document;
                if (typeof this.focus === 'function') this.focus();
                doc.execCommand('insertText', false, expected);
              } catch {}
            }
          }
        }`,
      },
      { sessionId: el.sessionId },
    )
  if (fallback.result?.value === 'invalid-date') {
    throw new Error(`Input "${target}" requires a valid date (YYYY-MM-DD) within its allowed range.`)
  }
  if (fallback.exceptionDetails) {
    throw new Error(`Unable to verify the value of input "${target}" after filling.`)
  }

  // Read after the editing handlers and their microtasks. A retained remote
  // object can refer to a detached input even though the CDP command succeeded.
  const readValue = () => deps.session.send<{
    result?: { value?: { connected: boolean; matches: boolean } }
    exceptionDetails?: unknown
  }>('Runtime.callFunctionOn', {
    objectId: el.objectId,
    arguments: [{ value }, { value: selState.beforeValue }, { value: shouldClear }],
    returnByValue: true,
    functionDeclaration: `function(expected, beforeVal, clearMode) {
      if (!this.isConnected) return { connected: false, matches: false };
      const desired = clearMode ? expected : beforeVal + expected;
      let matches = false;
      if (this.isContentEditable) {
        const text = (s) => String(s).replace(/\\u200B/g, '').replace(/\\u00A0/g, ' ').replace(/\\r\\n?/g, '\\n');
        const current = text(this.innerText ?? this.textContent ?? '');
        // A trailing line break may be the editable block's layout terminator.
        matches = current === text(desired) || current === text(desired) + '\\n';
      } else if (typeof this.value === 'string') {
        const unmask = (s) => String(s).replace(/[\\s,_-]/g, '').toLowerCase();
        const formatted = this.type !== 'password' && unmask(desired).length > 0
          && (clearMode || this.value !== beforeVal) && unmask(this.value) === unmask(desired);
        matches = this.value === desired || formatted;
      }
      return { connected: true, matches };
    }`,
  }, { sessionId: el.sessionId })
  let verified = await readValue()
  if (verified.result?.value?.connected === false) {
    // A framework may preserve the completed edit in a replacement node. Check
    // that postcondition before replaying even an otherwise idempotent fill.
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    releaseResolvedElement(deps.session, el)
    el = await deps.resolveElement(target, Math.min(remaining, 1_000), {
      allowHidden: true,
      strict: options.strict,
    })
    await markReady({ box: el.box, point: el.center, element: el })
    verified = await readValue()
    if (!verified.result?.value?.connected || !verified.result.value.matches) return false
  }
  if (!verified.result?.value?.matches || verified.exceptionDetails) {
    throw new Error(`Input "${target}" did not accept the requested value; fill could not be verified.`)
  }
  return true
  } finally {
    try {
      // Focus/input handlers can change the field type or replace the focused control.
      await markReady({ box: el.box, point: el.center, element: el, inspectFocused: true })
    } finally {
      releaseResolvedElement(deps.session, el)
    }
  }
}

export async function typeIntoElement(
  deps: PageFormsDeps,
  target: string | null,
  text: string,
  options: { delayMs?: number },
  markReady: (meta?: PageActionReadyMeta) => Promise<void>,
): Promise<void> {
  let targetElement: ResolvedElement | undefined
  try {
    if (target) {
      const { el, underOwnPill } = await deps.resolveActionableForClick(target)
      targetElement = el
      await markReady({ box: el.box, point: el.center, element: el })
      deps.session.showActivity('type', { point: el.center, box: el.box })
      if (underOwnPill) {
        await deps
          .evaluate(`(() => { const h = document.getElementById('__browserpilot_ui_host'); if (h) h.style.display = 'none'; })()`)
          .catch(() => {})
      }
      try {
        await deps.mouseClick(el.center.x, el.center.y)
      } finally {
        if (underOwnPill) {
          await deps
            .evaluate(`(() => { const h = document.getElementById('__browserpilot_ui_host'); if (h) h.style.display = ''; })()`)
            .catch(() => {})
        }
      }
    } else {
      await markReady()
      deps.session.showActivity('type')
    }
    await markReady({ element: targetElement, inspectFocused: true })
    const delayMs = options.delayMs ?? 0
    if (delayMs <= 0) {
      await deps.session.send('Input.insertText', { text })
      return
    }
    for (const ch of text) {
      await deps.session.send('Input.insertText', { text: ch })
      await sleep(delayMs)
    }
  } finally {
    try {
      if (!target || targetElement) {
        await markReady({ element: targetElement, inspectFocused: true })
      }
    } finally {
      if (targetElement) releaseResolvedElement(deps.session, targetElement)
    }
  }
}

export async function setCheckboxState(
  deps: PageFormsDeps,
  target: string,
  desiredChecked: boolean,
  options: Pick<ClickOptions, 'timeoutMs' | 'strict' | 'force'>,
  markReady: (meta?: PageActionReadyMeta) => Promise<void>,
): Promise<boolean> {
  const readState = async (el: ResolvedElement): Promise<boolean> => {
    const result = await deps.session.send<{ result?: { value?: boolean | null } }>(
      'Runtime.callFunctionOn',
      {
        objectId: el.objectId,
        arguments: [{ value: desiredChecked }],
        functionDeclaration: `function(desired) {
          const control = this.control || this;
          if (!control.isConnected) return null;
          if (control.matches('input[type="checkbox"],input[type="radio"]')) {
            if (control.type === 'radio' && control.checked && !desired) return null;
            return control.checked;
          }
          const role = control.getAttribute('role');
          if (!['checkbox','switch','radio','menuitemcheckbox','menuitemradio'].includes(role)) return null;
          const checked = control.getAttribute('aria-checked');
          return checked === 'true' || checked === 'false' ? checked === 'true' : null;
        }`,
        returnByValue: true,
      },
      { sessionId: el.sessionId },
    )
    if (typeof result.result?.value !== 'boolean') {
      throw new ActionabilityError('not_checkable', `Cannot set "${target}" to the requested checked state. Observe the checkbox, switch or radio before continuing.`)
    }
    return result.result.value
  }
  const current = async (timeoutMs?: number) => {
    const el = await deps.resolveElement(target, timeoutMs, { strict: options.strict })
    try {
      return await readState(el)
    } finally {
      releaseResolvedElement(deps.session, el)
    }
  }
  // Preserve an idempotent no-op on an already checked, disabled field.
  if (await current(options.timeoutMs) === desiredChecked) return false
  const { el, underOwnPill } = await deps.resolveActionableForClick(target, options)
  try {
    await markReady({ box: el.box, point: el.center })
    // A remount while waiting can change both the type and the state of this target.
    if (await readState(el) === desiredChecked) return false
    deps.session.showActivity(desiredChecked ? 'check' : 'uncheck', { point: el.center, box: el.box })
    await deps.mouseClick(el.center.x, el.center.y, underOwnPill)
  } finally {
    releaseResolvedElement(deps.session, el)
  }
  try {
    await waitForCondition(async () => (await current(0)) === desiredChecked, {
      timeoutMs: options.timeoutMs ?? 1_500, description: 'checked state',
    })
  } catch (cause) {
    throw new Error('The click was dispatched once but the checked state could not be confirmed. Inspect the page.', { cause })
  }
  return true
}

export async function setRangeInputValue(
  deps: PageFormsDeps,
  target: string,
  value: number | string,
  timeoutMs?: number,
): Promise<string> {
  const el = await deps.resolveElement(target, timeoutMs)
  const strVal = String(value)
  try {
    const res = await deps.session.send<{ result?: { value?: string } }>(
      'Runtime.callFunctionOn',
      {
        objectId: el.objectId,
        arguments: [{ value: strVal }],
        returnByValue: true,
        functionDeclaration: `function(val) {
          const tag = (this.tagName || '').toLowerCase();
          if (tag === 'input') {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(this, val);
            else this.value = val;
            this.dispatchEvent(new Event('input', { bubbles: true }));
            this.dispatchEvent(new Event('change', { bubbles: true }));
            return this.value;
          }
          this.setAttribute('aria-valuenow', val);
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
          return val;
        }`,
      },
      { sessionId: el.sessionId },
    )
    return res.result?.value ?? strVal
  } finally {
    releaseResolvedElement(deps.session, el)
  }
}

export async function selectDropdownOption(
  deps: PageFormsDeps,
  target: string,
  wanted: string[],
  markReady: (meta?: PageActionReadyMeta) => Promise<void>,
  options: Pick<ClickOptions, 'strict' | 'timeoutMs'> = {},
): Promise<string[]> {
  const el = await deps.resolveElement(target, options.timeoutMs, { strict: options.strict })
  try {
    await markReady({ box: el.box, point: el.center })
    deps.session.showActivity('select', { point: el.center, box: el.box })
    type Selection = { values: string[] } | { reason: 'not_found' | 'disabled' | 'ambiguous' | 'not_selectable' }
    const res = await deps.session.send<{ result?: { value?: Selection } }>(
      'Runtime.callFunctionOn',
      {
        objectId: el.objectId,
        arguments: [{ value: wanted }, { value: Boolean(options.strict) }],
        returnByValue: true,
        functionDeclaration: `function(vals, strict) {
          if (!this.isConnected || !this.matches('select') || (!this.multiple && vals.length !== 1)) {
            return { reason: 'not_selectable' };
          }
          if (this.matches(':disabled')) return { reason: 'disabled' };
          const opts = Array.from(this.options);
          const chosen = new Set();
          for (const val of vals) {
            const matches = opts.filter(o => o.value === val || o.label.trim() === val || o.text.trim() === val);
            if (matches.length === 0) return { reason: 'not_found' };
            if (strict && matches.length > 1) return { reason: 'ambiguous' };
            if (matches[0].matches(':disabled')) return { reason: 'disabled' };
            chosen.add(matches[0]);
          }
          // Commit only after every option has passed validation.
          if (this.multiple) {
            for (const option of opts) option.selected = chosen.has(option);
          } else {
            this.selectedIndex = chosen.values().next().value.index;
          }
          const values = Array.from(chosen, option => option.value);
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
          return { values };
        }`,
      },
      { sessionId: el.sessionId },
    )
    const result = res.result?.value
    if (!result) throw new Error('Cannot confirm option selection. Inspect the page before retrying.')
    if ('reason' in result) {
      const messages = {
        disabled: 'The select control or an option is disabled.',
        not_found: 'Option not found. Check available values or labels.',
        ambiguous: 'Multiple options matched. Choose a unique value or label.',
        not_selectable: 'Expected a select control and a valid number of choices.',
      }
      throw new ActionabilityError(result.reason, messages[result.reason])
    }
    return result.values
  } finally {
    releaseResolvedElement(deps.session, el)
  }
}

export async function waitForPageFileChooser(
  session: TabCDPSession,
  options: WaitForFileChooserOptions = {},
): Promise<FileChooserHandle> {
  await session.ensureBaseDomains()
  const timeoutMs = options.timeoutMs ?? 15_000

  await session.send('Page.setInterceptFileChooserDialog', { enabled: true })

  let cleanedUp = false
  const disableIntercept = async () => {
    if (cleanedUp) return
    cleanedUp = true
    await session.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {})
  }

  const chooserPromise = session.once('Page.fileChooserOpened', undefined, timeoutMs)

  try {
    if (options.action) await options.action()
    const ev = await chooserPromise
    const frameId = String(ev.params.frameId ?? '')
    const mode = String(ev.params.mode ?? 'selectSingle')
    const backendNodeId = Number(ev.params.backendNodeId ?? 0)
    if (!backendNodeId) {
      await disableIntercept()
      throw new Error('File chooser opened without a valid backendNodeId')
    }

    const childSessionId =
      ev.sessionId ?? session.getChildSessions().find((c) => c.targetId === frameId)?.sessionId

    const handle: FileChooserHandle = {
      isMultiple: mode === 'selectMultiple',
      frameId,
      backendNodeId,
      setFiles: async (filePaths: string[]) => {
        const absolutePaths = filePaths.map((p) => path.resolve(p))
        try {
          await session.send(
            'DOM.setFileInputFiles',
            { backendNodeId, files: absolutePaths },
            { sessionId: childSessionId },
          )
        } finally {
          await disableIntercept()
        }
      },
      cancel: async () => {
        await disableIntercept()
      },
    }

    if (options.files) {
      await handle.setFiles(options.files)
    }
    return handle
  } catch (err) {
    await disableIntercept()
    throw err
  }
}

export async function uploadElementFiles(
  deps: PageFormsDeps,
  target: string,
  filePaths: string[],
): Promise<void> {
  const el = await deps.resolveElement(target, undefined, { allowHidden: true, needBackendNodeId: true })
  let isFileInput = false
  try {
    const meta = await deps.session
      .send<{ result?: { value?: { isFileInput: boolean } } }>(
        'Runtime.callFunctionOn',
        {
          objectId: el.objectId,
          returnByValue: true,
          functionDeclaration: `function() {
            const tag = (this.tagName || '').toLowerCase();
            return { isFileInput: tag === 'input' && (this.type || '').toLowerCase() === 'file' };
          }`,
        },
        { sessionId: el.sessionId },
      )
      .catch(() => null)
    isFileInput = Boolean(meta?.result?.value?.isFileInput)
  } finally {
    releaseResolvedElement(deps.session, el)
  }

  if (isFileInput) {
    if (!el.backendNodeId) {
      throw new Error(`Cannot upload files: unable to resolve backendNodeId for ${target}`)
    }
    const absolutePaths = filePaths.map((p) => path.resolve(p))
    await deps.session.send(
      'DOM.setFileInputFiles',
      { backendNodeId: el.backendNodeId, files: absolutePaths },
      { sessionId: el.sessionId },
    )
    return
  }

  await waitForPageFileChooser(deps.session, {
    action: () => deps.click(target),
    files: filePaths,
  })
}

export async function fillFormFields(
  deps: PageFormsDeps & {
    fill: (target: string, value: string) => Promise<void>
    check: (target: string) => Promise<boolean>
    uncheck: (target: string) => Promise<boolean>
    selectOption: (target: string, valueOrLabels: string | string[]) => Promise<string[]>
    setRangeValue: (target: string, value: number | string) => Promise<string>
    uploadFiles: (target: string, filePaths: string[]) => Promise<void>
  },
  fields: FormFieldInput[],
): Promise<FormFillResult> {
  const filled: FormFillResult['filled'] = []
  for (const field of fields) {
    const kind = field.type ?? 'auto'
    let detectedType = kind
    if (kind === 'auto') {
      const el = await deps.resolveElement(field.target, undefined, { allowHidden: true })
      let metaVal: { tag: string; inputType: string; role: string } | undefined
      try {
        const meta = await deps.session
          .send<{ result?: { value?: { tag: string; inputType: string; role: string } } }>(
            'Runtime.callFunctionOn',
            {
              objectId: el.objectId,
              functionDeclaration: `function() { return { tag: (this.tagName || '').toLowerCase(), inputType: (this.type || '').toLowerCase(), role: (this.getAttribute?.('role') || '').toLowerCase() }; }`,
              returnByValue: true,
            },
            { sessionId: el.sessionId },
          )
          .catch(() => null)
        metaVal = meta?.result?.value
      } finally {
        releaseResolvedElement(deps.session, el)
      }
      const tag = metaVal?.tag ?? ''
      const inputType = metaVal?.inputType ?? ''
      const role = metaVal?.role ?? ''
      if (tag === 'select') detectedType = 'select'
      else if (inputType === 'checkbox' || role === 'checkbox' || role === 'switch') detectedType = 'checkbox'
      else if (inputType === 'radio' || role === 'radio') detectedType = 'radio'
      else if (inputType === 'range' || role === 'slider') detectedType = 'range'
      else if (inputType === 'file') detectedType = 'file'
      else detectedType = 'text'
    }

    if (detectedType === 'select') {
      const vals = Array.isArray(field.value) ? field.value.map(String) : String(field.value)
      const selected = await deps.selectOption(field.target, vals)
      filled.push({ target: field.target, type: 'select', value: selected.length === 1 ? selected[0] : selected })
    } else if (detectedType === 'checkbox') {
      const desired = field.value === true || String(field.value).toLowerCase() === 'true'
      if (desired) await deps.check(field.target)
      else await deps.uncheck(field.target)
      filled.push({ target: field.target, type: 'checkbox', value: desired })
    } else if (detectedType === 'radio') {
      await deps.check(field.target)
      filled.push({ target: field.target, type: 'radio', value: field.value })
    } else if (detectedType === 'range') {
      const applied = await deps.setRangeValue(
        field.target,
        typeof field.value === 'number' ? field.value : String(field.value),
      )
      filled.push({ target: field.target, type: 'range', value: applied })
    } else if (detectedType === 'file') {
      const paths = Array.isArray(field.value) ? field.value.map(String) : [String(field.value)]
      await deps.uploadFiles(field.target, paths)
      filled.push({ target: field.target, type: 'file', value: paths })
    } else {
      await deps.fill(field.target, String(field.value))
      filled.push({ target: field.target, type: 'text', value: String(field.value) })
    }
  }
  return { filled }
}
