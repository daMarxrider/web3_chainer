import type { StopTopUp } from './gastopup.ts'
import { routeNetUsd, type Route } from './pipeline.ts'
import type { GasLeft } from './stopgas.ts'
import { freezeNote, TRUST_RANK, trustNote, type TokenIndex } from './tokenlist.ts'
import { isNative } from './tokens.ts'
import type { Chain, Quote, Token } from './types.ts'

/** A token the wallet holds on the source chain. */
export interface Holding {
  token: Token
  balance: bigint
}

export interface SweepItem {
  from: Token
  to: Token
  amount: bigint
  route: Route
  /** Gas sent ahead to the chains the route stops on, before this transfer (see planSweepGas). */
  gas?: StopTopUp[]
}
export interface SweepSkip {
  token: Token
  reason: string
}
export interface SweepPlan {
  /** In the order they should run: tokens by value, the chain's own coin last. */
  items: SweepItem[]
  skipped: SweepSkip[]
}

export interface SweepInput {
  holdings: Holding[]
  /** The token to receive for a held token, why it is skipped instead, or undefined when the destination has none. See sweepTarget. */
  target(token: Token): Token | { skip: string } | undefined
  /**
   * Whether a token is the chain's gas coin. Defaults to the native coin; chains whose gas token also
   * exists as a token (USDC on Arc) must say so, or a sweep would send the gas away with everything else.
   */
  isGasCoin?(token: Token): boolean
  /** The least to hold back of the gas coin for its own transfer, whatever the quoted cost says (see gasReserve). */
  keepBack?(quote: Quote): Promise<bigint>
  /** Best route for one transfer, or undefined when there is none. */
  findRoute(from: Token, to: Token, amount: bigint): Promise<Route | undefined>
}

/** Whether `wanted` (symbols or addresses) names a token; everything is wanted when it is absent. */
export function isWanted(token: Token, wanted?: string[]): boolean {
  return !wanted || wanted.some((w) => sameText(w, token.address) || sameText(w, token.symbol))
}

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/**
 * The held tokens a sweep may move. One named by its address is always clear; a symbol that several held
 * tokens share is not, and none of those is moved: one of them may be a look-alike or was left out on purpose.
 */
export function pickHoldings(holdings: Holding[], wanted?: string[]): { holdings: Holding[]; skipped: SweepSkip[] } {
  const named = holdings.filter((h) => h.balance > 0n && isWanted(h.token, wanted))
  if (!wanted) return { holdings: named, skipped: [] }
  const byAddress = (h: Holding) => wanted.some((w) => sameText(w, h.token.address))
  const unclear = named.filter((h) => !byAddress(h) && named.some((o) => o !== h && sameText(o.token.symbol, h.token.symbol)))
  return {
    holdings: named.filter((h) => !unclear.includes(h)),
    skipped: unclear.map(({ token }) => ({ token, reason: `several tokens here are called ${token.symbol}, and this sweep names it by symbol only; name it by its address (${token.address})` })),
  }
}

/**
 * Where each held token lands: the token the user chose, or else the one with the same symbol on the
 * destination. Without a choice only a token that is listed or passed LI.FI's screening is used, the
 * best-trusted first; one that nobody checked is the user's to name. `tokens` are the destination's.
 */
export function sweepTarget(tokens: Token[], chain: Chain, index: TokenIndex, chosen?: Token): SweepInput['target'] {
  if (chosen?.screening === 'flagged') throw new Error(`${chosen.symbol} on ${chain.name} is flagged by LI.FI's token screening as a likely scam`)
  if (chosen) return () => chosen
  const rated = tokens
    .map((token) => ({ token, trust: index.trust(token, chain) }))
    .filter((r) => r.trust !== 'flagged')
    .sort((a, b) => TRUST_RANK[a.trust] - TRUST_RANK[b.trust])
  return (held) => {
    const best = rated.find(({ token }) => (isNative(held) ? isNative(token) : sameText(token.symbol, held.symbol)))
    if (best?.trust !== 'unknown') return best?.token
    const why = index.list ? 'it is neither on the token list nor checked by LI.FI' : 'no token list is available and LI.FI has not checked it'
    return { skip: `${best.token.symbol} on ${chain.name} could not be checked: ${why}; name the token to receive to use it` }
  }
}

/** What to tell the user about the tokens a plan receives, each once: unlisted ones, and those an issuer can freeze. */
export function sweepNotes(plan: SweepPlan, chain: Chain, index: TokenIndex): string[] {
  const notes = plan.items.flatMap(({ to }) => [trustNote({ token: to, trust: index.trust(to, chain) }, chain, index.covers(chain)), freezeNote(to, chain)])
  return [...new Set(notes.filter((n): n is string => !!n))]
}

/** A route search that failed is reported with its reason, never mistaken for "no route". */
type Search = { route?: Route; failed?: string }
const search = (find: SweepInput['findRoute'], from: Token, to: Token, amount: bigint): Promise<Search> =>
  find(from, to, amount).then(
    (route) => ({ route }),
    (err: Error) => ({ failed: `the route search failed: ${err.message}` }),
  )

const valueUsd = (token: Token, amount: bigint) => (token.priceUsd === undefined ? undefined : (Number(amount) / 10 ** token.decimals) * token.priceUsd)
const firstLegCost = (route: Route) => route.legs[0]!.costUsd
/** Gas can rise between quote and send, so the amount held back is three times the quoted cost. */
const GAS_MARGIN = 3
const NO_MATCH = 'no matching token on the destination'

/**
 * Plans a whole-wallet transfer: every held token becomes its own transfer. Tokens with no
 * matching token on the destination, no route, or fees above their value are skipped and
 * reported. The chain's own coin goes last with enough held back to pay for the other
 * transfers and for its own.
 */
export async function planSweep(input: SweepInput): Promise<SweepPlan> {
  const held = input.holdings.filter((h) => h.balance > 0n)
  const gas = input.isGasCoin ?? ((t: Token) => isNative(t))
  const tokens = held.filter((h) => !gas(h.token)).sort((a, b) => (valueUsd(b.token, b.balance) ?? 0) - (valueUsd(a.token, a.balance) ?? 0))
  const native = held.find((h) => gas(h.token))
  const items: SweepItem[] = []
  const skipped: SweepSkip[] = []

  /** Why a quoted route is not worth running, or undefined if it is. */
  const notWorth = (route: Route, from: Token, amount: bigint): string | undefined => {
    const value = valueUsd(from, amount)
    // Price lists write 0 for a price they do not know.
    if (value === 0) return 'its value is unknown, so it cannot be compared with the fees'
    const net = routeNetUsd(route)
    if (net !== undefined && net <= 0) return 'fees and gas are higher than the amount received'
    if (value !== undefined && route.legs.reduce((s, q) => s + q.costUsd, 0) >= value) return 'fees and gas are higher than its value'
    return undefined
  }

  for (const h of tokens) {
    const to = input.target(h.token)
    if (!to || 'skip' in to) {
      skipped.push({ token: h.token, reason: to?.skip ?? NO_MATCH })
      continue
    }
    const { route, failed } = await search(input.findRoute, h.token, to, h.balance)
    if (!route) {
      skipped.push({ token: h.token, reason: failed ?? 'no route' })
      continue
    }
    const why = notWorth(route, h.token, h.balance)
    if (why) skipped.push({ token: h.token, reason: why })
    else items.push({ from: h.token, to, amount: h.balance, route })
  }

  if (native) {
    const to = input.target(native.token)
    const price = native.token.priceUsd
    if (!to || 'skip' in to) skipped.push({ token: native.token, reason: to?.skip ?? NO_MATCH })
    else if (!price) skipped.push({ token: native.token, reason: 'its price is unknown, so the gas to hold back cannot be worked out' })
    else {
      const toNative = (usd: number) => BigInt(Math.ceil((usd / price) * 10 ** native.token.decimals))
      // Gas of the transfers above all comes out of this coin; so does the cost of its own transfer.
      const others = toNative(items.reduce((s, i) => s + firstLegCost(i.route), 0) * GAS_MARGIN)
      let amount = native.balance - others
      let why: string | undefined
      let route: Route | undefined
      if (amount <= 0n) why = 'the balance is too small to cover the gas of the other transfers'
      else {
        const first = await search(input.findRoute, native.token, to, amount)
        if (!first.route) why = first.failed ?? 'no route'
        else {
          const quoted = toNative(firstLegCost(first.route) * GAS_MARGIN)
          const least = (await input.keepBack?.(first.route.legs[0]!).catch((err: Error) => void (why = err.message))) ?? 0n
          amount -= quoted > least ? quoted : least
          if (why) route = undefined
          else if (amount <= 0n) why = 'the balance is too small to cover the gas of its own transfer'
          else {
            const second = await search(input.findRoute, native.token, to, amount)
            route = second.route
            why = route ? notWorth(route, native.token, amount) : (second.failed ?? 'no route')
          }
        }
      }
      if (route && !why) items.push({ from: native.token, to, amount, route })
      else skipped.push({ token: native.token, reason: why ?? 'no route' })
    }
  }
  return { items, skipped }
}

/**
 * Works out the gas every transfer of a sweep has to send ahead, so that it can be confirmed with the
 * sweep. `gasFor` plans it for one transfer, given the gas that the transfers before it leave on the
 * stop-overs (see planItemGas). A transfer whose gas cannot be arranged is skipped.
 */
export async function planSweepGas(plan: SweepPlan, gasFor: (item: SweepItem, left: GasLeft) => Promise<SweepItem>): Promise<SweepPlan> {
  const items: SweepItem[] = []
  const skipped = [...plan.skipped]
  let left: GasLeft = new Map()
  for (const item of plan.items) {
    try {
      // A transfer that is skipped uses no gas, so only the others change what is left.
      const after = new Map(left)
      items.push(await gasFor(item, after))
      left = after
    } catch (err) {
      skipped.push({ token: item.from, reason: (err as Error).message })
    }
  }
  return { items, skipped }
}
