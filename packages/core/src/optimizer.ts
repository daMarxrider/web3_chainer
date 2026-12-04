import { isAvoided, isSymbolAvoided, type Settings } from './settings.ts'
import type { BridgeProvider, Chain, Prefer, Quote, QuoteRequest } from './types.ts'

/** Enforces the permissionless rule: custodial sources are never used. */
export function usableProviders(providers: BridgeProvider[]): BridgeProvider[] {
  return providers.filter((p) => p.traits.nonCustodial)
}

/** What the user ends up with in USD after paying gas and extra fees, if prices are known. */
export function netUsd(q: Quote): number | undefined {
  const price = q.request.to.priceUsd
  const received = q.toAmountUsd ?? (price === undefined ? undefined : (Number(q.toAmount) / 10 ** q.request.to.decimals) * price)
  return received === undefined ? undefined : received - q.costUsd - (q.riskUsd ?? 0)
}

/**
 * USD per smallest unit of the destination token, as the quotes themselves value it: taken from
 * the largest quote that states a USD value. Lets quotes without one (a destination token with
 * no known price, a source that sends no USD value) be compared with those that have one.
 */
function unitUsd(quotes: Quote[]): number | undefined {
  let reference: { amount: bigint; usd: number } | undefined
  for (const q of quotes) {
    if (q.toAmountUsd === undefined || q.toAmount <= 0n) continue
    if (!reference || q.toAmount > reference.amount || (q.toAmount === reference.amount && q.toAmountUsd > reference.usd)) reference = { amount: q.toAmount, usd: q.toAmountUsd }
  }
  return reference && reference.usd / Number(reference.amount)
}

const byAmount = (a: Quote, b: Quote) => {
  if (a.toAmount === b.toAmount) return 0
  return a.toAmount > b.toAmount ? -1 : 1
}

/**
 * The order "most value first" for a list of quotes, or of routes ending in the quote `final`
 * gives (with `earlierCosts`: gas and fees of the legs before it). Decided once for the whole
 * list: by net USD when every item has one (its own, or worked out from the value the other
 * quotes put on the token), otherwise by the amount received for all of them, and at
 * equal amounts by the lower costs. Comparing some pairs by USD and others by amount would give
 * an order that depends on who answered first.
 */
export function mostValueFirst<T>(items: T[], final: (item: T) => Quote, earlierCosts: (item: T) => number = () => 0): (a: T, b: T) => number {
  const unit = unitUsd(items.map(final))
  const net = (item: T): number | undefined => {
    const q = final(item)
    const implied = unit === undefined ? undefined : Number(q.toAmount) * unit - q.costUsd - (q.riskUsd ?? 0)
    const own = netUsd(q) ?? implied
    return own === undefined ? undefined : own - earlierCosts(item)
  }
  const nets = items.map(net)
  const priced = nets.every((n) => n !== undefined)
  const value = new Map(items.map((item, i) => [item, nets[i] ?? 0]))
  const costs = (item: T) => final(item).costUsd + (final(item).riskUsd ?? 0) + earlierCosts(item)
  return (a, b) => {
    const difference = priced ? (value.get(b) ?? 0) - (value.get(a) ?? 0) : 0
    return difference || byAmount(final(a), final(b)) || costs(a) - costs(b)
  }
}

export function rankQuotes(quotes: Quote[], prefer: Prefer): Quote[] {
  const byValue = mostValueFirst(quotes, (q) => q)
  const bySpeed = (a: Quote, b: Quote) => a.etaSeconds - b.etaSeconds
  return [...quotes].sort(prefer === 'fastest' ? (a, b) => bySpeed(a, b) || byValue(a, b) : (a, b) => byValue(a, b) || bySpeed(a, b))
}

export interface RouteSearch {
  /** Best first. */
  quotes: Quote[]
  /** Providers that failed, so the user can see why a source is missing. */
  errors: string[]
}

/** Asks every provider for quotes in parallel, drops routes touching avoided tokens, ranks the rest. */
export async function findRoutes(request: QuoteRequest, providers: BridgeProvider[], settings: Settings, prefer: Prefer = settings.prefer): Promise<RouteSearch> {
  if (isAvoided(settings, request.to)) throw new Error(`${request.to.symbol} is on your list of tokens to avoid`)
  const active = usableProviders(providers)
  const results = await Promise.allSettled(active.map((p) => p.getQuotes(request, prefer)))
  const quotes: Quote[] = []
  const errors: string[] = []
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') quotes.push(...r.value)
    else errors.push(`${active[i]!.name}: ${(r.reason as Error).message}`)
  })
  const allowed = quotes.filter((q) => !q.viaSymbols.some((s) => isSymbolAvoided(settings, s)))
  return { quotes: rankQuotes(allowed, prefer), errors }
}

/** Finds a chain by key, id or name; a unique partial name also works ("arbitrum", "base"). */
export function findChain(chains: Chain[], query: string): Chain {
  const lower = query.toLowerCase()
  // Common names that differ from the official chain name.
  const q = ({ optimism: 'opt', bnb: 'bsc', matic: 'pol', xdai: 'dai' } as Record<string, string>)[lower] ?? lower
  const exact = chains.filter((c) => c.key === q || String(c.id) === q || c.name.toLowerCase() === q)
  if (exact.length === 1) return exact[0]!
  const mainnets = chains.filter((c) => !c.testnet && c.name.toLowerCase().includes(q))
  if (mainnets.length === 1) return mainnets[0]!
  const partial = chains.filter((c) => c.name.toLowerCase().includes(q))
  if (partial.length === 1) return partial[0]!
  if (partial.length > 1) throw new Error(`"${query}" matches several chains: ${partial.map((c) => `${c.name} (${c.key})`).join(', ')}`)
  throw new Error(`Unknown chain "${query}". Run "chainer chains" to list them.`)
}
