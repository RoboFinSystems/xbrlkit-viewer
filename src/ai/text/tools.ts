/**
 * `search_text` and `read_text` over a report's readable text — the browser
 * port of xbrlkit's two text tools (`xbrlkit/serve/tools.py`), with the same
 * payloads and the same limits, so a question asked here and one asked through
 * `xbrlkit serve` are answered from the same kind of evidence.
 *
 * Pure: a reading in, a JSON payload out. The search runs in a worker in the
 * browser (`runner.ts`) because a model-written regular expression can
 * backtrack for a very long time.
 */
import { errorPayload } from '../toolPayload'
import type { TextReading, TextSection } from './reading'

export const DEFAULT_HITS = 10
export const MAX_HITS = 25
export const DEFAULT_WINDOW = 300
export const MAX_WINDOW = 1500
export const DEFAULT_READ = 4000
export const MAX_READ = 8000
const SECTION_ROWS = 10
const TERM_ROWS = 8
/** Past this many matches the pattern is too broad for a section count to say anything. */
const SECTION_SCAN = 20_000

const clamp = (value: unknown, fallback: number, low: number, high: number): number => {
  const n = Math.trunc(Number(value))
  return Math.max(low, Math.min(Number.isFinite(n) && n !== 0 ? n : fallback, high))
}

/** The innermost section covering `offset`. */
function sectionAt(sections: TextSection[], offset: number): string | null {
  let best: TextSection | null = null
  for (const s of sections) {
    if (s.start > offset || offset >= s.end) continue
    if (!best || s.start >= best.start) best = s
  }
  return best?.label ?? null
}

/**
 * A model writes Python regular expressions. JavaScript's differ in one way
 * that comes up: a leading inline flag group (`(?i)`, `(?is)`).
 */
function compile(pattern: string): RegExp {
  let flags = 'gi'
  const body = pattern.replace(/^\(\?([a-z]+)\)/, (_all, inline: string) => {
    if (inline.includes('s')) flags += 's'
    if (inline.includes('m')) flags += 'm'
    return ''
  })
  return new RegExp(body, flags)
}

function termRows(text: string, pattern: string): { term: string; matches: number }[] {
  const terms = [
    ...new Set((pattern.match(/[A-Za-z][A-Za-z0-9]{2,}/g) ?? []).map((t) => t.toLowerCase())),
  ]
  if (terms.length < 2) return []
  const lowered = text.toLowerCase()
  return terms
    .slice(0, TERM_ROWS)
    .map((term) => ({ term, matches: [...lowered.matchAll(new RegExp(`\\b${term}`, 'g'))].length }))
    .sort((a, b) => b.matches - a.matches)
}

export function searchText(
  reading: TextReading,
  pattern: string,
  window?: unknown,
  maxHits?: unknown
): string {
  if (!pattern.trim()) return errorPayload('pattern is required')
  let rx: RegExp
  try {
    rx = compile(pattern)
  } catch (e) {
    return errorPayload(`invalid regular expression: ${e instanceof Error ? e.message : String(e)}`)
  }
  const { text, sections } = reading
  const half = Math.floor(clamp(window, DEFAULT_WINDOW, 40, MAX_WINDOW) / 2)
  const limit = clamp(maxHits, DEFAULT_HITS, 1, MAX_HITS)
  const hits: Record<string, unknown>[] = []
  const bySection = new Map<string, number>()
  let total = 0
  for (const m of text.matchAll(rx)) {
    total++
    const offset = m.index
    const section = sectionAt(sections, offset)
    if (section && total <= SECTION_SCAN) bySection.set(section, (bySection.get(section) ?? 0) + 1)
    if (hits.length >= limit) continue
    hits.push({
      offset,
      match: m[0].slice(0, 200),
      text: text.slice(
        Math.max(0, offset - half),
        Math.min(text.length, offset + m[0].length + half)
      ),
      ...(section ? { section } : {}),
    })
  }

  const out: Record<string, unknown> = { pattern, total, hits, text_chars: text.length }
  let note = 'offsets index the plain text; read_text pages from one'
  if (hits.length < total && total <= SECTION_SCAN && bySection.size > 0) {
    const rows = [...bySection.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, SECTION_ROWS)
      .map(([section, n]) => ({ section, hits: n }))
    out.sections = rows
    if (bySection.size > rows.length) out.sections_omitted = bySection.size - rows.length
    const where =
      bySection.size > rows.length
        ? `\`sections\` counts the ${rows.length} busiest of ${bySection.size} sections they fall in`
        : '`sections` counts where all of them fall'
    note = `${total} matches, ${hits.length} returned; ${where}. ${note}`
  } else if (total === 0) {
    const rows = termRows(text, pattern)
    if (rows.length) {
      out.terms = rows
      note =
        'nothing matched the pattern as written; `terms` counts its words on their own — search again for the wording the report uses'
    }
  }
  if (reading.missing) {
    note += `; ${reading.missing} tagged text blocks could not be fetched and are not in this text`
  }
  out.note = note
  return JSON.stringify(out)
}

export function readText(reading: TextReading, offset?: unknown, length?: unknown): string {
  const { text, sections } = reading
  const start = Math.max(0, Math.trunc(Number(offset)) || 0)
  const want = clamp(length, DEFAULT_READ, 1, MAX_READ)
  if (start >= text.length) {
    return errorPayload(`offset ${start} is past the end of the text (${text.length} chars)`)
  }
  const end = Math.min(text.length, start + want)
  const section = sectionAt(sections, start)
  return JSON.stringify({
    offset: start,
    length: end - start,
    text: text.slice(start, end),
    text_chars: text.length,
    ...(end < text.length ? { next_offset: end } : {}),
    ...(section ? { section } : {}),
  })
}
