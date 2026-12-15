import { canPreviewAssertionText, SENSITIVE_ASSERTION_LABEL, type AssertionDiagnostic } from '@browserpilot/protocol'

// Check the same node as the text read. A second query could inspect a replacement
// element and accidentally disclose the first field's contents.
export const READ_ASSERTION_TEXT = `function() {
  const text = this.innerText ?? this.textContent ?? ''
  const hidden = { text, preview: false }
  if (typeof this.innerText !== 'string' || text.length > 192) return hidden
  const privateNodes = 'input, textarea, select, [contenteditable], [role="textbox"], [role="searchbox"], [data-private], [data-sensitive], [data-token], [autocomplete]'
  const sensitive = node => node.isContentEditable || node.matches(privateNodes) ||
    ['id', 'class', 'name', 'aria-label', 'aria-labelledby', 'data-testid', 'title'].some(key =>
      ${SENSITIVE_ASSERTION_LABEL}.test((node.getAttribute(key) || '').normalize('NFKC')))
  for (let node = this; node; node = node.parentElement || node.getRootNode()?.host) {
    if (sensitive(node)) return hidden
  }
  // Limit previews to small labels. A container can include private descendants.
  const children = this.getElementsByTagName('*')
  if (children.length > 32) return hidden
  for (const child of children) if (sensitive(child)) return hidden
  return { text, preview: true }
}`

export function textMismatch(selector: string, expected: string, actual: string, preview: boolean): AssertionDiagnostic {
  const diagnostic: AssertionDiagnostic = { kind: 'text', problem: 'mismatch' }
  if (!preview || SENSITIVE_ASSERTION_LABEL.test(selector.normalize('NFKC'))) return diagnostic
  if (!canPreviewAssertionText(expected) || !canPreviewAssertionText(actual)) return diagnostic
  return { ...diagnostic, expected, actual }
}
