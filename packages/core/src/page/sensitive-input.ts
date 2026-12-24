import type { TabCDPSession } from '../cdp-client.js'
import type { PageActionReadyMeta } from './types.js'

const READ_SENSITIVE_INPUT = `function(focused) {
  let el = focused ? (this.ownerDocument || document).activeElement : this;
  while (el) {
    if (el.shadowRoot?.activeElement) {
      el = el.shadowRoot.activeElement;
      continue;
    }
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      try {
        const doc = el.contentDocument;
        if (!doc) return true;
        el = doc.activeElement;
        continue;
      } catch { return true; }
    }
    break;
  }
  if (!el || el.nodeType !== 1) return true;
  // Closed shadow hosts and labels can forward focus to inputs we cannot inspect.
  if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !el.isContentEditable) return true;
  const attributes = ['type', 'id', 'name', 'autocomplete', 'aria-label', 'placeholder'];
  return attributes.some(name => /password|passwd|pwd|secret|token|one-time-code|otp|api.?key|cc-number|cc-csc|cvv|cvc|验证码|密码|口令|银行卡|信用卡|密钥/i.test(el.getAttribute(name) || ''));
}`

/** Fail closed if a recording cannot determine whether the active input is sensitive. */
export async function isSensitiveInput(
  session: TabCDPSession,
  element?: PageActionReadyMeta['element'],
  focused = false,
): Promise<boolean> {
  const result = await session.send<{ result?: { value?: boolean } }>(
    element ? 'Runtime.callFunctionOn' : 'Runtime.evaluate',
    element
      ? { objectId: element.objectId, functionDeclaration: READ_SENSITIVE_INPUT, arguments: [{ value: focused }], returnByValue: true }
      : { expression: `(${READ_SENSITIVE_INPUT}).call(document.activeElement)`, returnByValue: true },
    { sessionId: element?.sessionId },
  ).catch(() => null)
  return result?.result?.value !== false
}
