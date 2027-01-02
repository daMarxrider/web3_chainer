import { networkFee } from './gasreserve.ts'
import { confirmedStops, estimateGasUsd, sizeGasTransfer, spentOnGas, stopOvers, stopOverUsd, type StopOver, type StopTopUp } from './gastopup.ts'
import type { PipelineLeg, Route } from './pipeline.ts'
import type { GasTopUpSetting } from './settings.ts'
import type { SweepItem } from './sweep.ts'
import { addressKey } from './tokenlist.ts'
import { isGasCoin } from './tokens.ts'
import type { Chain, ChainAdapter, FetchFn, Quote, QuoteRequest, Token } from './types.ts'

/** What planning the gas for stop-overs needs from the app. */
export interface StopGasInput {
  setting: GasTopUpSetting
  chains: Chain[]
  fetchFn: FetchFn
  /** The coin that pays for gas on a chain, with its price. */
  coinOf(chain: Chain): Promise<Token>
  balanceOf(chain: Chain, address: string, token: Token): Promise<bigint>
  /** Routes for a gas transfer, best first. */
  routes(request: Omit<QuoteRequest, 'slippage'>): Promise<Route[]>
  /** The user's limit per transfer; null when there is none. */
  limitUsd: number | null
  /** How the user turns the gas top-up off, e.g. "off in Settings". */
  off: string
}

/**
 * USD value of the gas on each stop-over while several transfers are planned: what is there or on its way,
 * less what the transfers planned so far use.
 */
export type GasLeft = Map<string, number>
const placeOf = (stop: StopOver) => `${stop.chainKey}:${stop.address}`

interface StopState {
  stop: StopOver
  chain: Chain
  coin: Token
  /** What should be sent there, or why that is not known. */
  wanted: { usd?: number; why?: string }
  /** What the legs leaving from there cost, when known. */
  costUsd?: number
  /** Value of the gas there, when known. */
  haveUsd?: number
  enough: boolean
}

/** Rounding in sums of USD values. */
const SLACK = 1e-9

async function stateOf(stop: StopOver, input: StopGasInput, left: GasLeft): Promise<StopState> {
  const chain = input.chains.find((c) => c.key === stop.chainKey)!
  const coin = await input.coinOf(chain)
  const have = await input.balanceOf(chain, stop.address, coin)
  const estimate = stop.nextCostUsd > 0 ? undefined : await estimateGasUsd(chain, input.fetchFn)
  const wanted = stopOverUsd(input.setting, stop, estimate)
  const costUsd = stop.nextCostUsd > 0 ? stop.nextCostUsd : estimate?.usd && estimate.usd * stop.legs
  const price = coin.priceUsd || chain.nativePriceUsd
  const haveUsd = left.get(placeOf(stop)) ?? (price ? (Number(have) / 10 ** coin.decimals) * price : undefined)
  // Without a price or a cost there is nothing to compare; then any gas counts. A multiplier below 1 asks for less than the cost.
  const enough = !costUsd || haveUsd === undefined ? have > 0n : haveUsd >= Math.min(costUsd, wanted.usd ?? costUsd) - SLACK
  return { stop, chain, coin, wanted, costUsd, haveUsd, enough }
}

/**
 * Gas for the chains a route stops on. A stop-over holding a token other than the chain's coin needs that
 * coin to pay for the next leg. Where there is less than the next leg costs, a small transfer from the
 * source wallet goes there first, sized as the setting says. `spendable` is what the wallet can use for the
 * route and its gas. Throws when the gas cannot be arranged: the route would be stuck on the way.
 */
export async function planStopGas(route: Route, spendable: bigint, input: StopGasInput, left: GasLeft = new Map()): Promise<StopTopUp[]> {
  if (input.setting.mode === 'off') return []
  const { from, fromAddress, amount: mainAmount } = route.legs[0]!.request
  const found: StopTopUp[] = []
  for (const stop of stopOvers(route, input.chains)) {
    const { chain, coin, wanted, costUsd, haveUsd, enough } = await stateOf(stop, input, left)
    let arrivesUsd = 0
    if (!enough) {
      const { usd, why } = wanted
      const refuse = (reason: string) => new Error(`Cannot send gas ahead to ${chain.name}: ${reason}`)
      if (!usd) throw refuse(why ?? 'no amount')
      if (!from.priceUsd) throw refuse(`the price of ${from.symbol} is unknown`)
      const over = spendable - mainAmount - spentOnGas(found)
      if (over < BigInt(Math.ceil((usd / from.priceUsd) * 10 ** from.decimals))) {
        throw new Error(`The wallet cannot pay the gas for ${chain.name} (about ${usd.toFixed(2)} USD) on top of the transfer; send a smaller amount, or turn the gas top-up ${input.off}`)
      }
      // The transfer there has to be one leg, or it would need stop-overs of its own.
      const quote = async (amount: bigint) => (await input.routes({ from, to: coin, amount, fromAddress, toAddress: stop.address })).filter((r) => r.legs.length === 1)
      const sized = await sizeGasTransfer({ source: from, native: coin, usd, spendable: over, limitUsd: input.limitUsd, quote }).catch((err: unknown) => ({ route: undefined, why: (err as Error).message }))
      if (sized.why) throw refuse(`${sized.why}. Turn the gas top-up ${input.off} or get some ${chain.nativeSymbol} there first.`)
      if (!sized.route) throw new Error(`No direct route to send gas ahead to ${chain.name}; turn the gas top-up ${input.off} or use a seed phrase wallet`)
      found.push({ stop, route: sized.route, usd: (Number(sized.route.legs[0]!.request.amount) / 10 ** from.decimals) * from.priceUsd })
      arrivesUsd = usd
    }
    if (costUsd && haveUsd !== undefined) left.set(placeOf(stop), haveUsd + arrivesUsd - costUsd)
  }
  return found
}

/**
 * The gas transfers to send now for a transfer that was confirmed earlier, out of those `confirmed` with it.
 * What the stop-overs hold is read again.
 */
export async function stopGasNow(route: Route, confirmed: StopTopUp[], input: StopGasInput): Promise<StopTopUp[]> {
  if (input.setting.mode === 'off' && confirmed.length === 0) return []
  const states = await Promise.all(stopOvers(route, input.chains).map((stop) => stateOf(stop, input, new Map())))
  return confirmedStops(confirmed, states.filter((s) => !s.enough).map((s) => s.stop))
}

/** Whether gas sent ahead to a stop-over already reaches the recipient, who then needs no top-up as well. */
export const reachesRecipient = (stops: StopTopUp[], chainKey: string, address: string): boolean => stops.some((t) => t.stop.chainKey === chainKey && addressKey(t.stop.address) === addressKey(address))

/** What the source chain takes for sending gas ahead, in units of `coin`. */
export async function stopGasFees(stops: StopTopUp[], adapter: ChainAdapter, coin: Token): Promise<bigint> {
  const fees = await Promise.all(stops.map((t) => networkFee(t.route.legs[0]!, adapter, coin)))
  return fees.reduce((sum, fee) => sum + fee, 0n)
}

/**
 * Throws unless the wallet can pay for the main transfer after the gas sent ahead for it: both amounts, and
 * the network fees of all of these transfers. To be asked before any gas goes out. `coin` pays for gas on the
 * source chain. Without gas to send ahead nothing is checked; the main transfer then stops by itself.
 */
export async function checkCanFollow(main: Pick<Quote, 'request' | 'costUsd'>, stops: StopTopUp[], adapter: ChainAdapter, coin: Token): Promise<void> {
  if (stops.length === 0) return
  const { from, fromAddress, amount } = main.request
  const paysGas = isGasCoin(from, adapter.chain)
  const gasCoin = paysGas ? from : coin
  const fees = (await stopGasFees(stops, adapter, gasCoin)) + (await networkFee(main, adapter, gasCoin))
  const [held, gasHeld] = await adapter.getBalances(fromAddress, [from, gasCoin])
  const sent = amount + spentOnGas(stops)
  if (held! < sent + (paysGas ? fees : 0n)) throw new Error(`The wallet does not hold enough ${from.symbol} for this transfer, the gas it sends ahead${paysGas ? ' and the network fees' : ''}; nothing was sent`)
  if (!paysGas && gasHeld! < fees) throw new Error(`The wallet does not hold enough ${gasCoin.symbol} on ${adapter.chain.name} for the network fees of this transfer and of the gas it sends ahead; nothing was sent`)
}

/**
 * Plans the gas one transfer of a sweep sends ahead. A sweep leaves nothing of the chain's gas coin but what
 * the fees need, so there the gas sent ahead and its own fees come out of the transfer, which is quoted again
 * for the rest. Throws when the gas cannot be arranged or the wallet could not pay for the transfer after it.
 */
export async function planItemGas(item: SweepItem, left: GasLeft, input: StopGasInput, adapter: ChainAdapter, findRoute: (amount: bigint) => Promise<Route | undefined>): Promise<SweepItem> {
  if (input.setting.mode === 'off' || stopOvers(item.route, input.chains).length === 0) return { ...item, gas: [] }
  const coin = await input.coinOf(adapter.chain)
  const { fromAddress } = item.route.legs[0]!.request
  let planned = item
  let spendable = item.amount
  if (isGasCoin(item.from, adapter.chain)) {
    // Sized once as if it could be paid on top, to know how much to leave for it.
    const sized = await planStopGas(item.route, item.amount * 2n, input, new Map(left))
    const less = sized.length === 0 ? 0n : spentOnGas(sized) + (await stopGasFees(sized, adapter, item.from))
    const amount = item.amount - less
    if (amount <= 0n) throw new Error(`The ${item.from.symbol} left is too little to pay the gas for the stop-overs and the transfer`)
    const route = less === 0n ? item.route : await findRoute(amount)
    if (!route) throw new Error(`no route for the ${item.from.symbol} that is left after the gas for the stop-overs`)
    planned = { ...item, amount, route }
  } else [spendable] = (await adapter.getBalances(fromAddress, [item.from])) as [bigint]
  const gas = await planStopGas(planned.route, spendable, input, left)
  await checkCanFollow(planned.route.legs[0]!, gas, adapter, coin)
  return { ...planned, gas }
}

/** A hand-written plan as a route, to plan its gas before the legs are quoted: their costs are 0, which stands for unknown. */
export const unquotedRoute = (legs: Omit<PipelineLeg, 'state'>[], fromAddress: string, slippage: number): Route => ({
  legs: legs.map((l) => ({
    provider: '',
    tool: '',
    request: { from: l.from, to: l.to, amount: l.amount === 'all' ? 0n : BigInt(l.amount), fromAddress: l.fromAddress ?? fromAddress, toAddress: l.toAddress, slippage },
    toAmount: 0n,
    toAmountMin: 0n,
    costUsd: 0,
    etaSeconds: 0,
    viaSymbols: [],
    raw: undefined,
    statusRef: {},
  })),
})
