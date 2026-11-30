/**
 * Runs the text tools for the chat. The reading is built once, on the first
 * call, on the main thread (it needs the HTML parser). A read is a slice and
 * runs here; a search goes to a worker with a wall-clock limit, because a
 * model-written regular expression can backtrack without end and JavaScript
 * cannot interrupt one — on timeout the worker is terminated and the model
 * gets a tool error it can recover from, as with jq.
 */
import { errorPayload } from '../toolPayload'
import type { TextReading } from './reading'
import { readText, searchText } from './tools'

export const SEARCH_TIMEOUT_MS = 20_000

export type TextWorkerRequest =
  | { type: 'load'; reading: TextReading }
  | { type: 'search'; id: number; pattern: string; window?: unknown; maxHits?: unknown }

export interface TextWorkerResponse {
  id: number
  payload: string
}

export interface TextTools {
  search(
    pattern: string,
    window: unknown,
    maxHits: unknown,
    onProgress?: (status: string) => void
  ): Promise<string>
  read(offset: unknown, length: unknown, onProgress?: (status: string) => void): Promise<string>
  dispose(): void
}

type Loader = (onProgress?: (status: string) => void) => Promise<TextReading>

/** The reading, loaded once; a failed load is not kept, so the next call retries. */
function once(load: Loader): Loader {
  let reading: Promise<TextReading> | null = null
  return (onProgress) => {
    reading ??= load(onProgress).catch((e: unknown) => {
      reading = null
      throw e
    })
    return reading
  }
}

const failed = (e: unknown): string =>
  errorPayload(`could not read the report's text: ${e instanceof Error ? e.message : String(e)}`)

/** The tools with the search on the calling thread — tests, and anywhere without workers. */
export function inlineTextTools(load: Loader): TextTools {
  const reading = once(load)
  return {
    search: (pattern, window, maxHits, onProgress) =>
      reading(onProgress).then((r) => searchText(r, pattern, window, maxHits), failed),
    read: (offset, length, onProgress) =>
      reading(onProgress).then((r) => readText(r, offset, length), failed),
    dispose: () => {},
  }
}

export function workerTextTools(load: Loader, timeoutMs = SEARCH_TIMEOUT_MS): TextTools {
  const reading = once(load)
  let worker: Worker | null = null
  let nextId = 1
  const pending = new Map<number, (payload: string) => void>()

  const stop = (payload: string) => {
    worker?.terminate()
    worker = null
    for (const resolve of pending.values()) resolve(payload)
    pending.clear()
  }

  const spawn = (r: TextReading): Worker => {
    const spawned = new Worker(new URL('./searchWorker.ts', import.meta.url), { type: 'module' })
    spawned.onmessage = (event: MessageEvent<TextWorkerResponse>) => {
      pending.get(event.data.id)?.(event.data.payload)
      pending.delete(event.data.id)
    }
    spawned.onerror = (event) =>
      stop(errorPayload(`text search error: ${event.message || 'the worker stopped'}`))
    spawned.postMessage({ type: 'load', reading: r } satisfies TextWorkerRequest)
    return spawned
  }

  return {
    async search(pattern, window, maxHits, onProgress) {
      let r: TextReading
      try {
        r = await reading(onProgress)
      } catch (e) {
        return failed(e)
      }
      const running = (worker ??= spawn(r))
      const id = nextId++
      return new Promise<string>((resolve) => {
        const timer = setTimeout(
          () =>
            stop(
              errorPayload(
                `the search timed out after ${Math.round(timeoutMs / 1000)}s — the pattern backtracks too much. Use a plainer pattern: a word or a short phrase, without nested quantifiers.`
              )
            ),
          timeoutMs
        )
        pending.set(id, (payload) => {
          clearTimeout(timer)
          resolve(payload)
        })
        running.postMessage({
          type: 'search',
          id,
          pattern,
          window,
          maxHits,
        } satisfies TextWorkerRequest)
      })
    },
    read: (offset, length, onProgress) =>
      reading(onProgress).then((r) => readText(r, offset, length), failed),
    dispose() {
      stop(errorPayload('the report was closed'))
    },
  }
}
