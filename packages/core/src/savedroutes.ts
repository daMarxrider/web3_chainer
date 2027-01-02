import type { Route } from './pipeline.ts'
import type { Quote, Store, Token } from './types.ts'

/**
 * A route kept under a name instead of being run. It stores what the user meant (wallet,
 * tokens, chains, amount rule, recipient) and, for a single transfer, the path that was chosen.
 * Prices and fees are not stored: they are quoted again along the path when it runs.
 */
export interface SavedTransfer {
  kind: 'transfer'
  name: string
  createdAt: string
  /** Wallet name; the run falls back to the default wallet when absent. */
  wallet?: string
  /** "SYMBOL@chainKey", for showing and for test mode, which looks the symbol up on the test network. */
  from: string
  to: string
  /** The tokens' addresses, which decide what is sent and received. Absent in routes saved before they were kept (see savedToken). */
  fromAddress?: string
  toAddress?: string
  /** Smallest units of `from`, or "all": whatever the wallet holds when it runs. */
  amount: string
  /** Address book label or address as typed; absent means the wallet's own address. */
  recipient?: string
  /** The chosen path, "provider/tool > provider/tool", as shown by `chainer quote`. */
  via: string
  /** Stop when the worst-case result is below this (smallest units of the destination token). */
  minReceive?: string
  /** If the stored path is no longer offered, use the best route at that moment instead of stopping. */
  fallback: boolean
}

export interface SavedSweep {
  kind: 'sweep'
  name: string
  createdAt: string
  wallet?: string
  fromChain: string
  toChain: string
  /** Symbols, for showing and for test mode. */
  tokens?: string[]
  target?: string
  /** The addresses of `tokens` and `target`, which decide. Absent in sweeps saved before they were kept. */
  tokenAddresses?: string[]
  targetAddress?: string
  recipient?: string
}

export type SavedRoute = SavedTransfer | SavedSweep

/** How a saved token is looked up on its chain. */
export interface TokenLookup {
  /** One token, by symbol or address. */
  find(symbolOrAddress: string): Promise<Token>
  /** Every token of the chain. */
  all(): Promise<Token[]>
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/**
 * The token a saved route means. Its address decides. With only a symbol (a route saved by an earlier
 * version, or test mode) the symbol must belong to one token: several tokens can share one, for
 * example native and bridged USDC, and guessing could move the wrong one.
 */
export async function savedToken(symbol: string, address: string | undefined, lookup: TokenLookup): Promise<Token> {
  const token = await lookup.find(address ?? symbol)
  if (address !== undefined) {
    if (same(token.address, address)) return token
    throw new Error(`The saved token ${symbol} (${address}) was not found; nothing was sent`)
  }
  const namesakes = (await lookup.all()).filter((t) => t.screening !== 'flagged' && same(t.symbol, symbol) && !same(t.address, token.address))
  if (namesakes.length === 0) return token
  throw new Error(`This route was saved with the symbol ${symbol} only, and several tokens on that chain are called that, so nothing was sent. Remove it and save it again.`)
}

const PREFIX = 'routes/'
const valid = (name: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)
const file = (name: string) => `${PREFIX}${name.toLowerCase()}.json`

export async function saveRoute(store: Store, route: SavedRoute): Promise<void> {
  if (!valid(route.name)) throw new Error(`"${route.name}" is not a usable name: use letters, digits, dots, dashes or underscores`)
  if (await store.get(file(route.name))) throw new Error(`A saved route named "${route.name}" exists; remove it first or pick another name`)
  await store.set(file(route.name), JSON.stringify(route, null, 2))
}

export async function loadRoute(store: Store, name: string): Promise<SavedRoute> {
  // A name that could never have been saved (../x) is not looked up: it could reach other files.
  const raw = valid(name) ? await store.get(file(name)) : null
  if (!raw) throw new Error(`No saved route "${name}". List them with "chainer route list".`)
  return JSON.parse(raw) as SavedRoute
}

export async function listRoutes(store: Store): Promise<SavedRoute[]> {
  const keys = await store.keys(PREFIX)
  const raws = await Promise.all(keys.map((k) => store.get(k)))
  const routes = raws.filter((r): r is string => !!r).map((r) => JSON.parse(r) as SavedRoute)
  return routes.sort((a, b) => a.name.localeCompare(b.name))
}

export async function removeRoute(store: Store, name: string): Promise<void> {
  // Checked first: removing writes an empty value, which must never land on another file (../keystore).
  if (!valid(name)) throw new Error(`No saved route "${name}"`)
  const key = file(name)
  if (!(await store.get(key))) throw new Error(`No saved route "${name}"`)
  // The Store has no delete; an empty value is read back as "gone".
  await store.set(key, '')
}

/** The text that identifies a route's path, the same one `chainer quote` prints. */
export const routePath = (route: Route) => route.legs.map((q) => `${q.provider}/${q.tool}`).join(' > ')

export type SavedChoice = { route: Route; usedFallback: boolean }

/** The freshly searched route a saved transfer means, before its minimum is looked at. */
function savedPath(saved: Pick<SavedTransfer, 'via' | 'fallback'>, fresh: Route[]): SavedChoice {
  const same = fresh.find((r) => routePath(r) === saved.via)
  if (!same && !saved.fallback) throw new Error(`The saved path "${saved.via}" is no longer offered. Run it again with the fallback allowed, or save a new route.`)
  const route = same ?? fresh[0]
  if (!route) throw new Error('No route found at the moment')
  return { route, usedFallback: !same }
}

/** Searches made at most to find the amount for a whole balance; two are normal. */
const MAX_WHOLE_SEARCHES = 5

/**
 * The route and the amount when the whole `balance` of a token goes. Of the coin that pays for gas, `keepBack`
 * stays: what the route that runs needs, not any other. `pick` says which of the routes that is, and as each
 * amount is searched again it may change; the amount is then worked out again for the new one.
 */
export async function routeForAll(balance: bigint, deps: { search(amount: bigint): Promise<Route[]>; pick(routes: Route[]): Route; keepBack(quote: Quote): Promise<bigint> }): Promise<{ amount: bigint; route: Route; routes: Route[] }> {
  let amount = balance
  let routes = await deps.search(amount)
  let route = deps.pick(routes)
  for (let n = 1; n < MAX_WHOLE_SEARCHES; n++) {
    const first = route.legs[0]!
    const keep = await deps.keepBack(first)
    const most = balance - keep
    if (keep > 0n && most <= 0n) throw new Error(`The ${first.request.from.symbol} balance is too small to cover gas for this leg`)
    if (amount <= most) return { amount, route, routes }
    amount = most
    routes = await deps.search(amount)
    const before = routePath(route)
    route = deps.pick(routes)
    // The amount was worked out for this path; what it keeps back has a margin for a gas price that moved since.
    if (routePath(route) === before) return { amount, route, routes }
  }
  throw new Error('The gas to keep back changed with every quote, so the amount could not be worked out. Nothing was sent; try again')
}

/** routeForAll for a saved transfer: its saved path, or the best route when that is allowed, checked against its minimum. */
export async function savedForAll(saved: Pick<SavedTransfer, 'via' | 'fallback' | 'minReceive'>, balance: bigint, deps: { search(amount: bigint): Promise<Route[]>; keepBack(quote: Quote): Promise<bigint> }): Promise<SavedChoice & { amount: bigint }> {
  const { amount, routes } = await routeForAll(balance, { ...deps, pick: (routes) => savedPath(saved, routes).route })
  return { ...chooseSaved(saved, routes), amount }
}

/**
 * Picks the route to run for a saved transfer from freshly searched ones: the stored path if it
 * is still offered, else the best route when the user allowed the fallback, else a refusal
 * that says so. A result below the saved minimum always stops the run.
 */
export function chooseSaved(saved: Pick<SavedTransfer, 'via' | 'fallback' | 'minReceive'>, fresh: Route[]): SavedChoice {
  const choice = savedPath(saved, fresh)
  const { route } = choice
  if (saved.minReceive !== undefined && route.legs.at(-1)!.toAmountMin < BigInt(saved.minReceive)) {
    throw new Error(`The result (${route.legs.at(-1)!.toAmountMin} at worst) is below the minimum you saved (${saved.minReceive}); nothing was sent`)
  }
  return choice
}
