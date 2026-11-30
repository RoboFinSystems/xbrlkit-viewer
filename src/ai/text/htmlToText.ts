/**
 * A filed document (or one tagged text block) as plain text — what the chat's
 * text tools search and page. The browser's own HTML parser does the reading,
 * so this needs the main thread, not a worker.
 *
 * Follows xbrlkit's reading of a filing: the hidden inline-XBRL header is
 * dropped (it would swamp the prose with context and unit declarations), a
 * data table becomes pipe rows so a figure keeps its row label, and a layout
 * table — one cell per row — reads as the paragraphs it was holding.
 */

const DROPPED = new Set(['script', 'style', 'head', 'noscript', 'template', 'ix:header'])

const BLOCK = new Set([
  'p',
  'div',
  'br',
  'hr',
  'li',
  'ul',
  'ol',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'table',
  'section',
  'article',
  'blockquote',
  'pre',
  'center',
  'title',
])

const HIDDEN = /display\s*:\s*none/i

export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const out: string[] = []
  walk(doc.body ?? doc.documentElement, out)
  return tidy(out.join(''))
}

function walk(node: Node, out: string[]): void {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) {
      out.push((child.nodeValue ?? '').replace(/[\s\u00a0]+/g, ' '))
      continue
    }
    if (child.nodeType !== 1) continue
    const el = child as Element
    const tag = el.tagName.toLowerCase()
    if (DROPPED.has(tag) || HIDDEN.test(el.getAttribute('style') ?? '')) continue
    if (tag === 'tr') {
      out.push(rowText(el), '\n')
      continue
    }
    const block = BLOCK.has(tag)
    if (block) out.push('\n')
    walk(el, out)
    if (block) out.push('\n')
  }
}

/** One table row: pipe-separated when it has columns, plain when it is layout. */
function rowText(row: Element): string {
  const cells: string[] = []
  for (const cell of Array.from(row.children)) {
    const tag = cell.tagName.toLowerCase()
    if (tag !== 'td' && tag !== 'th') continue
    const parts: string[] = []
    walk(cell, parts)
    const text = parts.join('').replace(/\s+/g, ' ').trim()
    if (!text) continue
    const last = cells.length - 1
    // Filings put the currency sign and the closing bracket or percent sign in
    // cells of their own; rejoin them to the figure they belong to.
    if (last >= 0 && /^[$€£¥(]+$/.test(cells[last])) cells[last] += text
    else if (last >= 0 && /^[)%]+$/.test(text)) cells[last] += text
    else cells.push(text)
  }
  if (cells.length === 0) return ''
  return cells.length === 1 ? cells[0] : `| ${cells.join(' | ')} |`
}

function tidy(text: string): string {
  return text
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/ {2,}/g, ' ')
    .trim()
}
