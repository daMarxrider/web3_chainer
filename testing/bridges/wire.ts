/** Fetch functions for the bridge checks: one that records what passes through, one that replays a recording. */
import type { FetchFn } from '../../packages/core/src/index.ts'
import { bodyText, urlOf } from '../kit.ts'
import { endpointOf, type Exchange } from './contracts.ts'

/** A set of real exchanges kept in the repository (snapshot.json). */
export interface Snapshot {
  /** When the live check recorded it. */
  recordedAt: string
  exchanges: Exchange[]
}

function parsed(body: string): unknown {
  try {
    return JSON.parse(body) as unknown
  } catch {
    // Not JSON (an error page, plain text): kept as the text it is.
    return body
  }
}
const sentBody = (init: RequestInit | undefined) => (bodyText(init) === '' ? undefined : parsed(bodyText(init)))

/** What tells one request from another: method, address and the body sent. */
const idOf = (e: Pick<Exchange, 'method' | 'url' | 'body'>) => `${e.method} ${e.url} ${JSON.stringify(e.body ?? null)}`

/** Passes every call on to `inner` and adds the request and its answer to `log`. */
export function recording(inner: FetchFn, log: Exchange[]): FetchFn {
  return async (input, init) => {
    const res = await inner(input, init)
    log.push({ method: init?.method ?? 'GET', url: urlOf(input).href, body: sentBody(init), status: res.status, answer: parsed(await res.clone().text()) })
    return res
  }
}

/**
 * Answers from a snapshot, without any network. A request the snapshot does not hold is one no
 * live check has confirmed: it is logged (with status 0) and fails, naming the request.
 */
export function replaying(snapshot: Snapshot, log: Exchange[]): FetchFn {
  return (input, init) => {
    const sent = { method: init?.method ?? 'GET', url: urlOf(input).href, body: sentBody(init) }
    const known = snapshot.exchanges.find((e) => idOf(e) === idOf(sent))
    log.push({ ...sent, status: known?.status ?? 0, answer: known?.answer })
    if (!known) return Promise.reject(new Error(`The app sent a request that the last live check did not: ${idOf(sent).slice(0, 600)}`))
    return Promise.resolve(new Response(JSON.stringify(known.answer), { status: known.status }))
  }
}

/** The exchanges as they are kept in the snapshot: each answer cut down to what its contract says to keep. */
export function forSnapshot(log: Exchange[]): Exchange[] {
  const seen = new Set<string>()
  return log.flatMap((exchange) => {
    const id = idOf(exchange)
    if (seen.has(id)) return []
    seen.add(id)
    const keep = exchange.status === 200 ? endpointOf(exchange)?.keep : undefined
    return [{ ...exchange, answer: keep ? keep(exchange.answer) : exchange.answer }]
  })
}
