/** Small building blocks shared by the invariant and contract tests. */
import type { FetchFn, Quote, QuoteRequest, Store, Token } from '../packages/core/src/index.ts'

/** A Store kept in memory; `data` shows exactly what was written. */
export interface MemoryStore extends Store {
  data: Map<string, string>
}
export function memoryStore(initial: Record<string, string> = {}): MemoryStore {
  const data = new Map(Object.entries(initial))
  return {
    data,
    get: (key) => Promise.resolve(data.get(key) ?? null),
    set: (key, value) => {
      data.set(key, value)
      return Promise.resolve()
    },
    keys: (prefix) => Promise.resolve([...data.keys()].filter((k) => k.startsWith(prefix))),
  }
}

export const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

/** The address a fetch call was made to, whichever of fetch's argument forms was used. */
export const urlOf = (input: RequestInfo | URL): URL => new URL(input instanceof Request ? input.url : input)

/** The text a fetch call sent as its body; empty when it sent none. */
export const bodyText = (init: RequestInit | undefined): string => (typeof init?.body === 'string' ? init.body : '')

/** Chain fields for a chain whose gas can be priced: a node that `withGasNode` answers for, and a coin price. */
export const PRICED_GAS = { rpcUrls: ['https://gas.node'], nativePriceUsd: 2000 }

/** Answers gas price questions to `PRICED_GAS` nodes with 0.01 gwei; every other request goes to `fetchFn`. */
export const withGasNode = (fetchFn: FetchFn): FetchFn => (input, init) =>
  urlOf(input).host === 'gas.node' ? Promise.resolve(jsonResponse({ jsonrpc: '2.0', id: (JSON.parse(bodyText(init)) as { id: number }).id, result: '0x989680' })) : fetchFn(input, init)

/** The value, or a failure that says what was expected to be there. */
export function must<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`Expected ${what}, found none`)
  return value
}

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

export const token = (chainKey: string, symbol: string, decimals = 6, priceUsd?: number): Token => ({ chainKey, address: `0x${chainKey}${symbol}`, symbol, decimals, priceUsd })
export const coin = (chainKey: string, symbol: string, priceUsd?: number): Token => ({ chainKey, address: ZERO_ADDRESS, symbol, decimals: 18, priceUsd })

export const requestOf = (from: Token, to: Token, amount: bigint): QuoteRequest => ({ from, to, amount, fromAddress: '0xsender', toAddress: '0xrecipient', slippage: 0.005 })

/** A quote that delivers the whole amount for free in a minute; each test overrides the part it is about. */
export function quoteOf(request: QuoteRequest, over: Partial<Quote> = {}): Quote {
  return { provider: 'fake', tool: 'bridge', request, toAmount: request.amount, toAmountMin: request.amount, costUsd: 0, etaSeconds: 60, viaSymbols: [], raw: null, statusRef: {}, ...over }
}
