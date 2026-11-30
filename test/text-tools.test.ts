import type { NormalizedReport } from '@robosystems/report-components'
import { describe, expect, it } from 'vitest'
import { jqBackend } from '../src/ai/backends/jq'
import { withTextTools } from '../src/ai/backends/text'
import { htmlToText } from '../src/ai/text/htmlToText'
import { expectedScope, loadReading, reportTextBlocks } from '../src/ai/text/reading'
import { inlineTextTools } from '../src/ai/text/runner'
import { MAX_READ, readText, searchText } from '../src/ai/text/tools'

// The chat's text tools: xbrlkit's search_text / read_text, over the filing as
// filed when the report sits in a filing folder and over its own tagged text
// blocks otherwise.

const FILED = `<html><head><title>10-K</title><style>p { color: red }</style></head><body>
<div style="display:none"><ix:header><ix:hidden>0001045810 hiddenfact</ix:hidden></ix:header></div>
<p>Item 1A. Risk Factors</p>
<p>Our customer&nbsp;concentration is significant: two customers accounted for 39% of revenue.</p>
<table>
  <tr><td>Revenue</td><td>$</td><td>130,497</td><td></td><td>(</td><td>12</td><td>)</td></tr>
  <tr><td>Gross margin</td><td>75.0</td><td>%</td></tr>
  <tr><td>A paragraph laid out in a one-cell table row.</td></tr>
</table>
<script>alert(1)</script>
</body></html>`

const parse = (payload: string) => JSON.parse(payload) as Record<string, any>

describe('htmlToText', () => {
  const text = htmlToText(FILED)

  it('drops the hidden inline-XBRL header, scripts and styles', () => {
    expect(text).not.toContain('hiddenfact')
    expect(text).not.toContain('alert')
    expect(text).not.toContain('color: red')
  })

  it('keeps prose as paragraphs and a data table as pipe rows', () => {
    expect(text).toContain('Item 1A. Risk Factors\n')
    expect(text).toContain('Our customer concentration is significant')
    expect(text).toContain('| Revenue | $130,497 | (12) |')
    expect(text).toContain('| Gross margin | 75.0% |')
    expect(text).toContain('\nA paragraph laid out in a one-cell table row.')
  })
})

const reading = { text: htmlToText(FILED), sections: [], scope: 'document' as const }

describe('search_text', () => {
  it('returns hits with offsets that read_text pages from', () => {
    const found = parse(searchText(reading, 'customer concentration'))
    expect(found.total).toBe(1)
    expect(found.hits[0].text).toContain('two customers accounted for 39%')
    const read = parse(readText(reading, found.hits[0].offset, 22))
    expect(read.text).toBe('customer concentration')
    expect(read.next_offset).toBe(found.hits[0].offset + 22)
  })

  it('is case-insensitive and accepts a Python inline flag', () => {
    expect(parse(searchText(reading, '(?i)RISK factors')).total).toBe(1)
  })

  it("counts a missed phrase's words on their own", () => {
    const found = parse(searchText(reading, 'customer dependence'))
    expect(found.total).toBe(0)
    expect(found.terms).toEqual([
      { term: 'customer', matches: 2 },
      { term: 'dependence', matches: 0 },
    ])
  })

  it('answers a bad pattern with an error the model can fix', () => {
    expect(parse(searchText(reading, '(unclosed')).error).toMatch(/invalid regular expression/)
    expect(parse(searchText(reading, '  ')).error).toBe('pattern is required')
  })
})

describe('read_text', () => {
  it('caps a read and refuses an offset past the end', () => {
    const long = { ...reading, text: 'x'.repeat(MAX_READ * 2) }
    const read = parse(readText(long, 0, 1_000_000))
    expect(read.length).toBe(MAX_READ)
    expect(read.next_offset).toBe(MAX_READ)
    expect(parse(readText(reading, 10_000_000)).error).toMatch(/past the end/)
  })
})

// A report as the renderer holds it, cut down to what the text reading uses.
function report(facts: object[], elements: object): NormalizedReport {
  return { facts, elements } as unknown as NormalizedReport
}
const BLOCK_URL = 'https://public.example/2026/1/a/fact_0a1b2c.html'
const withBlocks = report(
  [
    { element: 'e:Revenue', value: 100, textValue: null },
    {
      element: 'e:Policy',
      value: null,
      textValue: '<p>Revenue is recognized <b>over time</b>.</p>',
    },
    { element: 'e:Debt', value: null, textValue: BLOCK_URL },
    { element: 'e:Debt', value: null, textValue: BLOCK_URL },
    { element: 'e:Name', value: null, textValue: 'Acme Corp' },
    {
      element: 'e:Note',
      value: null,
      textValue: '# Going concern\n\nNone.',
      contentType: 'text/markdown',
    },
  ],
  {
    'e:Revenue': { label: 'Revenue', itemType: 'monetary' },
    'e:Policy': { label: 'Revenue recognition policy', itemType: 'textBlock' },
    'e:Debt': { label: 'Debt', itemType: 'textBlock' },
    'e:Name': { label: 'Entity name', itemType: 'string' },
    'e:Note': { label: 'Going concern', itemType: 'textBlock' },
  }
)

const respond = (body: string, ok = true) =>
  Promise.resolve({
    ok,
    status: ok ? 200 : 403,
    text: async () => body,
    json: async () => JSON.parse(body),
  })

describe('the reading', () => {
  it('finds the tagged text blocks, each once, and nothing that is not one', () => {
    expect(reportTextBlocks(withBlocks).map((b) => b.label)).toEqual([
      'Revenue recognition policy',
      'Debt',
      'Going concern',
    ])
  })

  it('expects the filed document for a filing folder, the blocks otherwise, nothing for figures only', () => {
    expect(expectedScope(withBlocks, { documentUrl: 'https://x/a.htm' })).toBe('document')
    expect(expectedScope(withBlocks, { reportUrl: 'https://x/2026/1/a/holon.jsonld' })).toBe(
      'document'
    )
    expect(expectedScope(withBlocks, { reportUrl: 'https://x/report.json' })).toBe('blocks')
    expect(expectedScope(withBlocks, {})).toBe('blocks')
    expect(expectedScope(report([{ element: 'e:Revenue', value: 1 }], {}), {})).toBeNull()
  })

  it('reads the document the catalog named', async () => {
    const fetcher = ((url: string) => {
      expect(url).toBe('https://x/a.htm')
      return respond(FILED)
    }) as unknown as typeof fetch
    const read = await loadReading(
      withBlocks,
      { documentUrl: 'https://x/a.htm' },
      undefined,
      fetcher
    )
    expect(read.scope).toBe('document')
    expect(read.text).toContain('customer concentration')
  })

  it("finds the document through the folder's manifest for a linked report", async () => {
    const fetcher = ((url: string) =>
      url.endsWith('/manifest.json')
        ? respond(JSON.stringify({ primary_document: 'a-20260101.htm' }))
        : url === 'https://x/2026/1/a/a-20260101.htm'
          ? respond(FILED)
          : respond('', false)) as unknown as typeof fetch
    const read = await loadReading(
      withBlocks,
      { reportUrl: 'https://x/2026/1/a/tavi.json' },
      undefined,
      fetcher
    )
    expect(read.scope).toBe('document')
  })

  it('falls back to the blocks, under their labels, when there is no document', async () => {
    const fetcher = ((url: string) =>
      url === BLOCK_URL
        ? respond('<div>Senior notes due <i>2030</i>.</div>')
        : respond('', false)) as unknown as typeof fetch
    const read = await loadReading(
      withBlocks,
      { reportUrl: 'https://x/2026/1/a/holon.jsonld' },
      undefined,
      fetcher
    )
    expect(read.scope).toBe('blocks')
    expect(read.text).toBe(
      '## Revenue recognition policy\n\nRevenue is recognized over time.\n\n' +
        '## Debt\n\nSenior notes due 2030.\n\n' +
        '## Going concern\n\n# Going concern\n\nNone.\n\n'
    )
    const found = parse(searchText(read, 'senior notes'))
    expect(found.hits[0].section).toBe('Debt')
    expect(parse(readText(read, read.sections[1].start)).section).toBe('Debt')
  })

  it('says how many blocks it could not fetch, and that a report has no text at all', async () => {
    const down = (() => respond('', false)) as unknown as typeof fetch
    const read = await loadReading(withBlocks, {}, undefined, down)
    expect(read.missing).toBe(1)
    expect(parse(searchText(read, 'policy')).note).toContain(
      '1 tagged text blocks could not be fetched'
    )
    await expect(loadReading(report([], {}), {}, undefined, down)).rejects.toThrow(/no text/)
  })
})

describe('a backend with the text tools', () => {
  const base = jqBackend({} as never, {
    run: async () => '{"result_count":0,"results":[]}',
    dispose() {},
  })
  const tools = inlineTextTools(async () => reading)
  const backend = withTextTools(base, tools, 'document')

  it('offers the query tools and the text tools, and says when to use which', () => {
    expect(backend.tools.map((t) => t.name)).toEqual([
      'describe_model',
      'run_jq',
      'search_text',
      'read_text',
    ])
    expect(backend.system).toContain('not reachable through run_jq')
  })

  it('runs both, and reports a failed load as a tool error', async () => {
    const hit = await backend.runTool('search_text', { pattern: 'gross margin' })
    expect(hit.isError).toBe(false)
    expect(parse(hit.content).total).toBe(1)
    expect((await backend.runTool('run_jq', { program: '.' })).query).toBe('.')

    const broken = withTextTools(
      base,
      inlineTextTools(async () => {
        throw new Error('HTTP 403')
      }),
      'document'
    )
    const failed = await broken.runTool('read_text', {})
    expect(failed.isError).toBe(true)
    expect(parse(failed.content).error).toContain('HTTP 403')
  })
})
