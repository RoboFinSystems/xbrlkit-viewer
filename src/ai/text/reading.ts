/**
 * The readable text of the report on screen — what `search_text` and
 * `read_text` work over. Two readings, as in xbrlkit:
 *
 * - **the document**: a filing's primary document as filed, whole — every
 *   Item, note and table, tagged or not. Available when the report came from a
 *   filing folder on the public CDN (the SEC lane, or a `?url=` link into one).
 * - **the blocks**: the report's own tagged text blocks, one after another
 *   under their labels. What a dropped file has, and all a ledger report has.
 *   A block the file carries inline is read from memory; one it carries as a
 *   link is fetched.
 *
 * Built on the first text-tool call, never when the report loads.
 */
import type { NormalizedReport } from '@robosystems/report-components'
import { isExternalFactUrl } from '@robosystems/report-components'
import { htmlToText } from './htmlToText'

/** A stretch of the text with a name: `[start, end)`. */
export interface TextSection {
  label: string
  start: number
  end: number
}

export interface TextReading {
  text: string
  /** Empty for a whole document: its Items are not located here. */
  sections: TextSection[]
  scope: 'document' | 'blocks'
  /** Tagged blocks whose link could not be fetched. */
  missing?: number
}

/** Where a report came from, as far as finding its text goes. */
export interface TextOrigin {
  /** The filing's primary document, when the catalog named it. */
  documentUrl?: string | null
  /** The URL the report file itself was opened from. */
  reportUrl?: string | null
}

export interface TextBlock {
  label: string
  value: string
  contentType: string | null
}

const REPORT_FILE = /\/(holon\.jsonld|tavi\.json)$/i
const FETCHES_AT_ONCE = 6

/** The report's tagged text blocks, in the order the file carries them, each once. */
export function reportTextBlocks(report: NormalizedReport): TextBlock[] {
  const seen = new Set<string>()
  const blocks: TextBlock[] = []
  for (const fact of report.facts) {
    const value = fact.textValue
    if (!value || fact.value !== null) continue
    const element = report.elements[fact.element]
    if (element?.itemType !== 'textBlock' && !isExternalFactUrl(value)) continue
    if (seen.has(value)) continue
    seen.add(value)
    blocks.push({
      label: element?.label ?? element?.qname ?? 'Text block',
      value,
      contentType: fact.contentType ?? null,
    })
  }
  return blocks
}

/**
 * Which reading the report is expected to give, or null when it has no text —
 * decided without a fetch, because the tools are described to the model before
 * any text is loaded.
 */
export function expectedScope(
  report: NormalizedReport,
  origin: TextOrigin
): TextReading['scope'] | null {
  if (origin.documentUrl) return 'document'
  if (origin.reportUrl && REPORT_FILE.test(new URL(origin.reportUrl).pathname)) return 'document'
  return reportTextBlocks(report).length > 0 ? 'blocks' : null
}

/**
 * The primary document beside a report file in a filing folder: the folder's
 * `manifest.json` names it. Null when the report is not in such a folder.
 */
async function siblingDocument(reportUrl: string, fetcher: typeof fetch): Promise<string | null> {
  if (!REPORT_FILE.test(new URL(reportUrl).pathname)) return null
  try {
    const res = await fetcher(new URL('manifest.json', reportUrl).href)
    if (!res.ok) return null
    const manifest = (await res.json()) as { primary_document?: unknown }
    const name = manifest.primary_document
    return typeof name === 'string' && /\.(htm|html|txt)$/i.test(name)
      ? new URL(name, reportUrl).href
      : null
  } catch {
    return null
  }
}

async function fetchText(url: string, fetcher: typeof fetch): Promise<string> {
  const res = await fetcher(url)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.text()
}

const isHtmlName = (url: string): boolean => !/\.txt$/i.test(new URL(url).pathname)

export async function loadReading(
  report: NormalizedReport,
  origin: TextOrigin,
  onProgress?: (status: string) => void,
  fetcher: typeof fetch = fetch
): Promise<TextReading> {
  const documentUrl =
    origin.documentUrl ??
    (origin.reportUrl ? await siblingDocument(origin.reportUrl, fetcher) : null)
  if (documentUrl) {
    try {
      onProgress?.('fetching the filed document')
      const raw = await fetchText(documentUrl, fetcher)
      onProgress?.('reading the filed document')
      const text = isHtmlName(documentUrl) ? htmlToText(raw) : raw
      if (text) return { text, sections: [], scope: 'document' }
    } catch {
      // Fall through to the tagged blocks: less text is better than none.
    }
  }
  return blocksReading(reportTextBlocks(report), onProgress, fetcher)
}

async function blocksReading(
  blocks: TextBlock[],
  onProgress: ((status: string) => void) | undefined,
  fetcher: typeof fetch
): Promise<TextReading> {
  if (blocks.length === 0) throw new Error('This report carries no text: it has figures only.')
  const bodies: (string | null)[] = new Array<string | null>(blocks.length).fill(null)
  let next = 0
  let done = 0
  const linked = blocks.filter((b) => isExternalFactUrl(b.value)).length
  const worker = async (): Promise<void> => {
    while (next < blocks.length) {
      const i = next++
      const block = blocks[i]
      if (!isExternalFactUrl(block.value)) {
        const markdown = (block.contentType ?? '').toLowerCase().startsWith('text/markdown')
        bodies[i] = markdown ? block.value.trim() : htmlToText(block.value)
        continue
      }
      try {
        const raw = await fetchText(block.value, fetcher)
        bodies[i] = isHtmlName(block.value) ? htmlToText(raw) : raw.trim()
      } catch {
        bodies[i] = null
      }
      onProgress?.(`fetching the notes (${++done} of ${linked})`)
    }
  }
  await Promise.all(Array.from({ length: FETCHES_AT_ONCE }, worker))

  let text = ''
  const sections: TextSection[] = []
  let missing = 0
  blocks.forEach((block, i) => {
    const body = bodies[i]
    if (body === null) {
      missing++
      return
    }
    if (!body) return
    const start = text.length
    text += `## ${block.label}\n\n${body}\n\n`
    sections.push({ label: block.label, start, end: text.length })
  })
  if (!text) throw new Error('None of this report’s text blocks could be read.')
  return { text, sections, scope: 'blocks', ...(missing ? { missing } : {}) }
}
