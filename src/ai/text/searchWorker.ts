/**
 * The text-search worker: holds the report's readable text and runs one
 * regular-expression search per message. Off the main thread so a pattern that
 * backtracks never freezes the page, and killable — `runner.ts` terminates it
 * on timeout.
 */
import type { TextReading } from './reading'
import type { TextWorkerRequest, TextWorkerResponse } from './runner'
import { searchText } from './tools'

interface WorkerScope {
  onmessage: ((event: MessageEvent<TextWorkerRequest>) => void) | null
  postMessage(message: TextWorkerResponse): void
}

// The DOM lib types `self` as a Window; this is a dedicated worker.
const scope = self as unknown as WorkerScope

let reading: TextReading | null = null

scope.onmessage = (event) => {
  const message = event.data
  if (message.type === 'load') {
    reading = message.reading
    return
  }
  if (!reading) return
  scope.postMessage({
    id: message.id,
    payload: searchText(reading, message.pattern, message.window, message.maxHits),
  })
}
