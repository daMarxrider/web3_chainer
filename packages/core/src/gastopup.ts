import { createPublicClient, http } from 'viem'
import type { Route } from './pipeline.ts'
import type { GasTopUpSetting } from './settings.ts'
import { isGasCoin } from './tokens.ts'
import type { Chain, FetchFn, Token } from './types.ts'

export interface GasTopUp {
  /** What is sent: the same token as the main transfer. */
  from: Token
  /** The destination chain's own coin. */
  to: Token
  amount: bigint
  usd: number
}

/** Sanity limit on what can ever be routed as gas, whatever the setting says. */
export const MAX_GAS_TOP_UP_USD = 50

/** Gas units of one onward transaction on the destination (a bridge deposit or a swap): the work the extra gas is for. */
export const ONWARD_GAS_UNITS = 150_000n

/** A gas cost in USD, or why it is not known. */
export type GasEstimate = { usd: number; why?: undefined } | { usd?: undefined; why: string }

/** What went wrong with a node, by host only: a node's full address can hold the user's API key. */
function nodeProblem(url: string, err: unknown): string {
  const { status, details, shortMessage, message } = err as { status?: number; details?: string; shortMessage?: string; message: string }
  const { host } = new URL(url)
  if (status) return `${host} responded ${String(status)}`
  const problem = (details ?? shortMessage ?? message).replaceAll(url, 'the node').slice(0, 120)
  return `${host} failed: ${problem}`
}

/**
 * USD cost of `gasUnits` of gas on an EVM chain at its current gas price (the node's own
 * average estimate), or the reason when it cannot be worked out.
 */
export async function estimateGasUsd(chain: Chain, fetchFn: FetchFn, gasUnits: bigint = ONWARD_GAS_UNITS): Promise<GasEstimate> {
  if (chain.family !== 'evm') return { why: `gas can only be estimated on EVM chains, and ${chain.name} is not one` }
  if (!chain.nativePriceUsd) return { why: `the price of ${chain.nativeSymbol} is unknown` }
  if (chain.rpcUrls.length === 0) return { why: `no RPC endpoint is known for ${chain.name}` }
  const problems: string[] = []
  for (const url of chain.rpcUrls) {
    try {
      const price = await createPublicClient({ transport: http(url, { fetchFn }) }).getGasPrice()
      return { usd: (Number(price * gasUnits) / 1e18) * chain.nativePriceUsd }
    } catch (err) {
      problems.push(nodeProblem(url, err))
    }
  }
  return { why: `no ${chain.name} node gave a gas price (${problems.join('; ')})` }
}

/** Overrides from a command line or plan file: "off", "3x" (multiplier) or "$5" (fixed USD). */
export function parseGasTopUp(text: string, base: GasTopUpSetting): GasTopUpSetting {
  const t = text.trim().toLowerCase()
  if (t === 'off') return { ...base, mode: 'off' }
  const mult = /^(\d+(?:\.\d+)?)x$/.exec(t)
  if (mult) {
    const n = Number(mult[1])
    if (!(n >= 0.5 && n <= 20)) throw new Error('The gas multiplier must be between 0.5 and 20')
    return { ...base, mode: 'multiplier', multiplier: n }
  }
  const fixed = /^\$(\d+(?:\.\d+)?)$/.exec(t)
  if (fixed) {
    const n = Number(fixed[1])
    if (!(n >= 0.1 && n <= MAX_GAS_TOP_UP_USD)) throw new Error(`The fixed gas amount must be between $0.10 and $${MAX_GAS_TOP_UP_USD}`)
    return { ...base, mode: 'fixed', fixedUsd: n }
  }
  throw new Error(`"${text}" is not a gas top-up setting; use off, a multiplier like 2x, or a fixed value like $3`)
}

export interface GasTopUpInput {
  /** The token the main transfer sends, with its price. */
  source: Token
  /** What the main transfer receives. */
  destination: Token
  /** The destination chain's own coin. */
  destNative: Token
  /** Balance of that coin at the recipient. */
  destNativeBalance: bigint
  /** Amount of `source` the main transfer sends. */
  mainAmount: bigint
  /** Amount of `source` the wallet holds. */
  sourceBalance: bigint
  /** Estimated gas cost of what has to be done on the destination chain; needed for the multiplier mode. */
  estimatedGas?: GasEstimate
}

/**
 * The value of the extra transfer: the multiplier times the estimated gas cost, or the fixed
 * value. Undefined (with a reason) when it cannot be worked out.
 */
export function gasTopUpUsd(setting: GasTopUpSetting, estimate: GasEstimate | undefined): { usd?: number; why?: string } {
  if (setting.mode === 'off') return {}
  if (setting.mode === 'fixed') return { usd: Math.min(setting.fixedUsd, MAX_GAS_TOP_UP_USD) }
  if (!estimate?.usd) {
    const why = estimate?.why ?? 'no gas cost was given for it'
    return { why: `the gas price of the destination chain is unknown, so the amount cannot be estimated: ${why} (set a fixed value with "chainer config set gasTopUpMode fixed")` }
  }
  return { usd: Math.min(estimate.usd * setting.multiplier, MAX_GAS_TOP_UP_USD) }
}

/**
 * A small extra transfer into the destination's own coin, for a recipient that has none there
 * and so could not move what arrives. Returns no top-up (with the reason in `why`) whenever it
 * is off, not needed, or cannot be paid for on top of the main transfer.
 *
 * `amount` is worth `usd` before the bridge's fees: sizeGasTransfer then makes it large enough for `usd` to arrive.
 */
export function planGasTopUp(setting: GasTopUpSetting, input: GasTopUpInput): { topUp?: GasTopUp; why?: string } {
  if (setting.mode === 'off') return {}
  // Also on chains like Arc, whose coin is a token (USDC): the coin was looked up by the symbol the chain gives it.
  if (isGasCoin(input.destination, { nativeSymbol: input.destNative.symbol })) return { why: 'the transfer already delivers the destination coin' }
  if (input.destNativeBalance > 0n) return { why: 'the recipient already has gas on the destination' }
  const { usd, why } = gasTopUpUsd(setting, input.estimatedGas)
  if (!usd) return { why }
  const price = input.source.priceUsd
  if (!price) return { why: 'the price of the token is unknown, so the extra amount cannot be worked out' }
  const amount = BigInt(Math.ceil((usd / price) * 10 ** input.source.decimals))
  if (amount * 2n > input.mainAmount) return { why: 'the transfer is too small to add the extra amount' }
  if (input.mainAmount + amount > input.sourceBalance) return { why: 'the wallet cannot pay the extra amount on top of the transfer' }
  return { topUp: { from: input.source, to: input.destNative, amount, usd } }
}

// ---- the fees of the extra transfer --------------------------------------------

/**
 * The most the extra transfer may send, as a multiple of the gas that has to arrive. At 3, the fees taken out
 * of it may be up to twice the gas itself. Above that they are out of proportion and nothing extra is sent: the
 * user is told, and can ask for more gas at once, which the same fee then delivers. Gas paid on the source chain
 * is not part of this; it is quoted on top of the amount.
 */
export const MAX_SENT_PER_GAS = 3

/** Amounts quoted at most while looking for the right one; one to three are normal. */
const MAX_GAS_QUOTES = 5

/** What is missing is raised by this much more, because part of the fees grows with the amount. */
const RAISE_MARGIN = 1.05

export interface GasTransferInput {
  /** What is sent, with its price. */
  source: Token
  /** The coin that has to arrive. */
  native: Token
  /** The value of the gas that has to arrive. */
  usd: number
  /** The most of `source` the wallet can send on top of the main transfer. */
  spendable: bigint
  /** Amount of the main transfer, for an extra that may be at most half of it (the recipient's top-up). */
  mainAmount?: bigint
  /** The user's limit per transfer; null when there is none. */
  limitUsd: number | null
  /** Routes for an amount, best first. Throws or returns none when there is no route. */
  quote(amount: bigint): Promise<Route[]>
}

const dollars = (n: number) => (n < 0.01 ? 'less than $0.01' : `$${n.toFixed(2)}`)

/** USD value of the least a route delivers, or undefined when nobody knows a price for it. */
function worstUsd(route: Route, native: Token): number | undefined {
  const last = route.legs[route.legs.length - 1]!
  if (native.priceUsd) return (Number(last.toAmountMin) / 10 ** native.decimals) * native.priceUsd
  return last.toAmountUsd && last.toAmount > 0n ? (last.toAmountUsd * Number(last.toAmountMin)) / Number(last.toAmount) : undefined
}

/**
 * Finds the route for an extra gas transfer of which at least `usd` arrives after the fees, going by the
 * guaranteed minimum of the quote and not by the expected amount. Returns the reason instead when more would
 * have to be sent than is allowed, and neither when there is no route.
 */
export async function sizeGasTransfer(input: GasTransferInput): Promise<{ route?: Route; why?: string }> {
  const { source, native, usd } = input
  const price = source.priceUsd
  if (!price) return { why: `the price of ${source.symbol} is unknown, so the extra amount cannot be worked out` }
  const worth = (value: number) => BigInt(Math.ceil((value / price) * 10 ** source.decimals))
  const goal = `for ${dollars(usd)} of gas to arrive after the fees`
  const caps = [
    { most: worth(usd * MAX_SENT_PER_GAS), why: `the fees are out of proportion, more than ${MAX_SENT_PER_GAS} times as much would have to be sent ${goal}; a higher gas top-up setting makes up for them` },
    { most: worth(MAX_GAS_TOP_UP_USD), why: `more than the $${MAX_GAS_TOP_UP_USD} allowed for gas would have to be sent ${goal}` },
    { most: input.spendable, why: `the wallet cannot pay what would have to be sent on top of the transfer ${goal}` },
  ]
  if (input.mainAmount !== undefined) caps.push({ most: input.mainAmount / 2n, why: `the transfer is too small to add what would have to be sent ${goal}` })
  if (input.limitUsd !== null) caps.push({ most: worth(input.limitUsd), why: `more than your limit of $${input.limitUsd.toFixed(2)} per transfer would have to be sent ${goal}` })
  const cap = caps.reduce((a, b) => (b.most < a.most ? b : a))

  let amount = worth(usd)
  // Set while asking for the most that may be sent, because the first amount had no quote.
  let atMost = false
  /** The last quote that was too small, in USD. */
  let short: { sent: number; arrived: number } | undefined
  for (let n = 1; n <= MAX_GAS_QUOTES; n++) {
    if (amount > cap.most) return { why: cap.why }
    const retry = n === 1 && amount < cap.most
    let routes: Route[] = []
    try {
      routes = await input.quote(amount)
    } catch (err) {
      if (!retry) throw err
    }
    if (routes.length === 0) {
      if (!retry) return {}
      // A bridge quotes nothing below its own fee. The largest allowed amount shows the fee; then it comes down.
      amount = cap.most
      atMost = true
      continue
    }
    const arrivals = routes.flatMap((route) => {
      const arrives = worstUsd(route, native)
      return arrives === undefined ? [] : [{ route, arrives }]
    })
    if (arrivals.length === 0) return { why: `the price of ${native.symbol} is unknown, so it cannot be checked how much gas would arrive` }
    const enough = arrivals.find((a) => a.arrives >= usd)
    if (enough && !atMost) return { route: enough.route }
    if (enough) amount -= BigInt(Math.floor(((enough.arrives - usd) / price) * 10 ** source.decimals))
    else {
      const now = { sent: (Number(amount) / 10 ** source.decimals) * price, arrived: Math.max(...arrivals.map((a) => a.arrives)) }
      // Two quotes show which share of what is added arrives; until then all of it is assumed to.
      const share = short && now.sent > short.sent ? (now.arrived - short.arrived) / (now.sent - short.sent) : 1
      amount += worth(((usd - now.arrived) / (share > 0 && share < 1 ? share : 1)) * RAISE_MARGIN)
      short = now
    }
    atMost = false
  }
  return { why: 'the quotes changed too much to work out the amount' }
}

// ---- stop-over chains --------------------------------------------------------

/** A chain where a route stops and the next leg starts, and so needs gas at that address. */
export interface StopOver {
  chainKey: string
  /** The address that holds the funds there and pays for the next leg. */
  address: string
  /** What arrives there. */
  arriving: Token
  /** Quoted gas and fees of the legs that leave from there: what the extra gas has to cover. 0 when they are not all known. */
  nextCostUsd: number
  /** How many legs leave from there. */
  legs: number
}

/**
 * The stop-over chains of a route that need gas sent ahead: every chain between two legs where
 * the arriving token is not what gas is paid with there (that one pays for the next leg by itself).
 * A place where several legs start is listed once, with the cost of all of them.
 */
export function stopOvers(route: { legs: { request: { from: Token; to: Token; toAddress: string }; costUsd: number }[] }, chains: Pick<Chain, 'key' | 'nativeSymbol'>[]): StopOver[] {
  const found: StopOver[] = []
  route.legs.slice(0, -1).forEach((q, i) => {
    if (isGasCoin(q.request.to, chains.find((c) => c.key === q.request.to.chainKey)!)) return
    const stop: StopOver = { chainKey: q.request.to.chainKey, address: q.request.toAddress, arriving: q.request.to, nextCostUsd: route.legs[i + 1]!.costUsd, legs: 1 }
    const same = found.find((s) => sameStop(s, stop))
    if (!same) return void found.push(stop)
    same.nextCostUsd = same.nextCostUsd > 0 && stop.nextCostUsd > 0 ? same.nextCostUsd + stop.nextCostUsd : 0
    same.legs++
  })
  return found
}

/**
 * The value of the gas to send ahead for one stop-over: the multiplier (or fixed value) of the
 * next legs' own quoted cost, falling back to the node estimate (for each leg) when a quote carries none.
 */
export function stopOverUsd(setting: GasTopUpSetting, stop: StopOver, estimate: GasEstimate | undefined): { usd?: number; why?: string } {
  return gasTopUpUsd(setting, stop.nextCostUsd > 0 ? { usd: stop.nextCostUsd } : estimate?.usd ? { usd: estimate.usd * stop.legs } : estimate)
}

/** A small transfer that puts gas on a chain the main route stops on, sent before the route starts. */
export interface StopTopUp {
  stop: StopOver
  route: Route
  /** Value of what is sent, which covers the fees too. */
  usd: number
}

/** What a list of gas transfers takes out of the wallet, in the token the main transfer sends. */
export const spentOnGas = (stops: StopTopUp[]): bigint => stops.reduce((sum, t) => sum + t.route.legs[0]!.request.amount, 0n)

/** Whether two stop-overs are paid for by the same coins: the same address on the same chain. */
export const sameStop = (a: StopOver, b: StopOver): boolean => a.chainKey === b.chainKey && a.address === b.address

/**
 * The gas transfers to send now, out of those the user `confirmed`, for a transfer confirmed earlier (a sweep
 * runs its transfers one after the other). `lacking` are its stop-overs that hold too little gas at this moment. One
 * that got some meanwhile is left out; one whose gas was never confirmed stops the transfer.
 */
export function confirmedStops(confirmed: StopTopUp[], lacking: StopOver[]): StopTopUp[] {
  return lacking.map((stop) => {
    const found = confirmed.find((t) => sameStop(t.stop, stop))
    if (!found) throw new Error(`The stop-over on ${stop.chainKey} has too little gas, and sending some there first was not part of what you confirmed; nothing was sent`)
    return found
  })
}
