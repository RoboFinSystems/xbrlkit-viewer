/**
 * Adds the two text tools to a query backend. The holon's SPARQL and the Tavi
 * model's jq reach the figures; neither reaches the prose — on a filing a text
 * block is a link, and the Items (MD&A, risk factors) were never tagged at
 * all. `search_text` and `read_text` are xbrlkit's, over the filed document
 * when the report has one and over its tagged text blocks otherwise.
 *
 * The Filing Ladder's document-carrying rows are this pairing: a query tool
 * for what is tagged, the text for everything else.
 */
import type { ChatBackend } from '../loop'
import type { ToolDef } from '../provider'
import type { TextTools } from '../text/runner'
import { MAX_HITS, MAX_READ, MAX_WINDOW } from '../text/tools'
import { isErrorPayload } from '../toolPayload'

const SCOPE = {
  document:
    "the filing's primary document as plain text — every Item, note, table, the cover and the signatures, tagged or not",
  blocks:
    "the report's tagged text blocks as plain text — the notes and policies, one after another under their labels",
} as const

function tools(scope: keyof typeof SCOPE): ToolDef[] {
  return [
    {
      name: 'search_text',
      description: `Case-insensitive regular-expression search over ${SCOPE[scope]}. Returns up to max_hits matches (max ${MAX_HITS}), each with its character offset and a window of text centred on it (default 300 characters, max ${MAX_WINDOW}), plus the total match count. Follow up with read_text at an offset. When more matched than came back, \`sections\` counts where the matches fall. When nothing matched, \`terms\` counts the pattern's own words separately, so a phrase the report words differently says which word to try.`,
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'A regular expression.' },
          window: {
            type: 'integer',
            description: 'Characters of context around each match.',
            minimum: 40,
            maximum: MAX_WINDOW,
          },
          max_hits: {
            type: 'integer',
            description: 'Matches to return.',
            minimum: 1,
            maximum: MAX_HITS,
          },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
    },
    {
      name: 'read_text',
      description: `Read up to ${MAX_READ} characters of ${SCOPE[scope]}, from a character offset (from search_text). Returns the text and the next offset when more follows.`,
      inputSchema: {
        type: 'object',
        properties: {
          offset: { type: 'integer', description: 'Character offset to read from.', minimum: 0 },
          length: {
            type: 'integer',
            description: 'Characters to read.',
            minimum: 1,
            maximum: MAX_READ,
          },
        },
        additionalProperties: false,
      },
    },
  ]
}

const system = (scope: keyof typeof SCOPE, queryTool: string): string => `

TEXT:
- The report's prose is not reachable through ${queryTool}. For anything about wording, explanation, policy, risk, strategy, or a figure that is not tagged, use search_text (a regular expression; returns windows with offsets), then read_text from an offset to read on.
- The text is ${SCOPE[scope]}.
- For a tagged figure prefer ${queryTool}: it returns the exact value with its period and unit. Use the text to explain a figure, or to find one the query does not return.
- Search for the report's own wording, one or two words at a time; a long phrase rarely matches as written. Quote or closely paraphrase what you read, and say when the text does not address the question.`

export function withTextTools(
  base: ChatBackend,
  text: TextTools,
  scope: keyof typeof SCOPE
): ChatBackend {
  const queryTool = base.tools.find((t) => t.name.startsWith('run_'))?.name ?? 'the query tool'
  return {
    ...base,
    system: base.system + system(scope, queryTool),
    tools: [...base.tools, ...tools(scope)],
    runTool: async (name, input, onProgress) => {
      if (name === 'search_text') {
        const content = await text.search(
          String(input.pattern ?? ''),
          input.window,
          input.max_hits,
          onProgress
        )
        return { content, isError: isErrorPayload(content) }
      }
      if (name === 'read_text') {
        const content = await text.read(input.offset, input.length, onProgress)
        return { content, isError: isErrorPayload(content) }
      }
      return base.runTool(name, input, onProgress)
    },
    dispose: () => {
      text.dispose()
      base.dispose?.()
    },
  }
}
