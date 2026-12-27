export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** Process only escaped text. Generated attributes must never be reinterpreted as Markdown. */
function formatInlineMarkdown(escaped: string): string {
  return escaped.replace(/`([^`\n]+)`|\[([^\[\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*/g,
    (_match, code: string, label: string, url: string, bold: string) => {
      if (code) return `<code class="chat-inline-code">${code}</code>`
      if (url) return `<a class="chat-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
      return `<strong>${formatInlineMarkdown(bold)}</strong>`
    })
}

/** Keep escaped pipes and pipes inside inline code in their original cell. */
function rowCells(line: string): string[] | undefined {
  if (!line.includes('|')) return
  const row = line.trim()
  const cells: string[] = []
  let text = ''
  let code = false
  for (let i = 0; i < row.length; i++) {
    const char = row[i]
    if (char === '\\' && row[i + 1] === '|') {
      text += '|'
      i++
    } else if (char === '|' && !code) {
      if (i) cells.push(text.trim())
      text = ''
    } else {
      if (char === '`') code = !code
      text += char
    }
  }
  if (text) cells.push(text.trim())
  return cells.length && !code ? cells : undefined
}

function readTable(lines: string[], start: number) {
  const divider = lines[start + 1]
  if (!divider?.includes('|') || !/^[\s|:-]+$/.test(divider)) return
  const columns = rowCells(divider)
  if (!columns?.every(cell => /^:?-{3,}:?$/.test(cell))) return
  const headings = rowCells(lines[start])
  if (!headings || headings.length !== columns.length) return
  const alignment = columns.map(c => c.endsWith(':') ? c.startsWith(':') ? 'center' : 'right' : 'left')
  const renderRow = (cells: string[], tag: 'th' | 'td') => {
    const scope = tag === 'th' ? ' scope="col"' : ''
    const items = cells.map((cell, i) =>
      `<${tag}${scope} class="align-${alignment[i]}">${formatInlineMarkdown(escapeHtml(cell))}</${tag}>`)
    return `<tr>${items.join('')}</tr>`
  }
  const body: string[] = []
  let next = start + 2
  // If a streaming row is incomplete, leave it visible as ordinary text.
  while (next < lines.length) {
    const row = rowCells(lines[next])
    if (row?.length !== headings.length) break
    body.push(renderRow(row, 'td'))
    next++
  }
  return {
    html: `<div class="chat-table"><table><thead>${renderRow(headings, 'th')}</thead>` +
      `<tbody>${body.join('')}</tbody></table></div>`,
    next,
  }
}

/**
 * Compact, XSS-safe block + inline Markdown renderer for narrow Side Panel chat bubbles.
 * Handles fenced code blocks, headings, tables, horizontal rules, lists,
 * blockquotes, safe HTTP(S) links, bold text, and inline code without double-spaced breaks.
 */
export function renderMarkdownSafe(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n').replaceAll('\0', '\ufffd')
  const codeBlocks: string[] = []
  const withPlaceholders = normalized.replace(/```(?:[\w-]+)?\n?([\s\S]*?)```/g, (_m, code: string) => {
    const idx = codeBlocks.length
    codeBlocks.push(`<pre class="chat-code"><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`)
    return `\n\0${idx}\0\n`
  })

  const lines = withPlaceholders.split('\n')
  const htmlParts: string[] = []
  let paraBuf: string[] = []

  const flushParagraph = () => {
    if (!paraBuf.length) return
    htmlParts.push(`<p class="chat-p">${paraBuf.join('<br/>')}</p>`)
    paraBuf = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) {
      flushParagraph()
      continue
    }

    const codeMatch = /^\0(\d+)\0$/.exec(trimmed)
    if (codeMatch) {
      flushParagraph()
      htmlParts.push(codeBlocks[Number(codeMatch[1])] ?? '')
      continue
    }

    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      flushParagraph()
      htmlParts.push('<hr class="chat-hr" />')
      continue
    }

    const table = line.includes('|') && readTable(lines, i)
    if (table) {
      flushParagraph()
      htmlParts.push(table.html)
      i = table.next - 1
      continue
    }

    const headingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      flushParagraph()
      htmlParts.push(`<div class="chat-h">${formatInlineMarkdown(escapeHtml(headingMatch[1]))}</div>`)
      continue
    }

    const ulMatch = /^(?:[-*•·])\s+(.+)$/.exec(trimmed)
    if (ulMatch) {
      flushParagraph()
      htmlParts.push(
        `<div class="chat-li"><span class="chat-li-dot" aria-hidden="true">•</span><span class="chat-li-body">${formatInlineMarkdown(escapeHtml(ulMatch[1]))}</span></div>`,
      )
      continue
    }

    const olMatch = /^(\d+)\.\s+(.+)$/.exec(trimmed)
    if (olMatch) {
      flushParagraph()
      htmlParts.push(
        `<div class="chat-ol"><span class="chat-ol-num">${olMatch[1]}.</span><span class="chat-li-body">${formatInlineMarkdown(escapeHtml(olMatch[2]))}</span></div>`,
      )
      continue
    }

    const quoteMatch = /^>\s?(.*)$/.exec(trimmed)
    if (quoteMatch) {
      flushParagraph()
      htmlParts.push(`<div class="chat-quote">${formatInlineMarkdown(escapeHtml(quoteMatch[1]))}</div>`)
      continue
    }

    paraBuf.push(formatInlineMarkdown(escapeHtml(line)))
  }

  flushParagraph()
  return htmlParts.join('')
}
