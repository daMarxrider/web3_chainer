// Gas for stop-overs: when what is there counts as enough, what a sweep passes on, and that nothing goes
// ahead of a transfer that could not follow.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkCanFollow, defaultSettings, planItemGas, planStopGas, reachesRecipient, routeForAll, savedForAll, stopGasNow, type Chain, type ChainAdapter, type GasLeft, type GasTopUpSetting, type Quote, type Route, type StopGasInput, type SweepItem, type Token } from '../src/index.ts'
import { coin, jsonResponse, must, quoteOf, requestOf, token } from '../../../testing/kit.ts'

const ETH_ARB = coin('arb', 'ETH', 2000)
const ETH_BAS = coin('bas', 'ETH', 2000)
const USDC_ARB = token('arb', 'USDC', 6, 1)
const USDC_BAS = token('bas', 'USDC', 6, 1)
const DAI_BAS = token('bas', 'DAI', 6, 1)
const chain = (key: string): Chain => ({ family: 'evm', key, id: 1, name: key, nativeSymbol: 'ETH', nativePriceUsd: 2000, rpcUrls: [`https://${key}.node`], testnet: false })
const CHAINS = [chain('arb'), chain('bas')]
/** ETH for a USD value at $2000. */
const eth = (usd: number) => BigInt(Math.round(usd * 1e6)) * 500_000_000n

const leg = (from: Token, to: Token, amount: bigint, costUsd = 0.1): Quote => quoteOf({ ...requestOf(from, to, amount), fromAddress: 'me', toAddress: 'me' }, { costUsd })
/** 100 USDC over a stop-over in USDC on Base, whose next leg costs $0.10. */
const overBase = (nextCost = 0.1): Route => ({ legs: [leg(USDC_ARB, USDC_BAS, 100_000_000n), leg(USDC_BAS, DAI_BAS, 100_000_000n, nextCost)] })

interface World {
  setting?: Partial<GasTopUpSetting>
  /** ETH at the stop-over. */
  there?: bigint
  /** The price of ETH is not known. */
  unpriced?: boolean
  /** Base units of the source token each gas transfer loses to fees. */
  fee?: bigint
}
function input({ setting, there = 0n, unpriced, fee = 0n }: World = {}): StopGasInput {
  const gasCoin = unpriced ? { ...ETH_BAS, priceUsd: undefined } : ETH_BAS
  return {
    setting: { ...defaultSettings.gasTopUp, mode: 'multiplier', multiplier: 2, ...setting },
    chains: unpriced ? CHAINS.map((c) => ({ ...c, nativePriceUsd: undefined })) : CHAINS,
    // Every node says 1 gwei, so the estimate of one leg is 150 000 gas, $0.30.
    fetchFn: () => Promise.resolve(jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x3b9aca00' })),
    coinOf: () => Promise.resolve(gasCoin),
    balanceOf: () => Promise.resolve(there),
    routes: (request) => {
      const price = must(request.from.priceUsd, 'a price')
      const usd = (Number(request.amount - fee) / 10 ** request.from.decimals) * price
      return Promise.resolve(usd > 0 ? [{ legs: [quoteOf({ ...request, slippage: 0 }, { toAmount: eth(usd), toAmountMin: eth(usd), costUsd: 0.05 })] }] : [])
    },
    limitUsd: null,
    off: 'off',
  }
}
const sentBy = (stops: { route: Route }[]) => stops.map((s) => must(s.route.legs[0], 'a leg').request.amount)
const plan = (w: World, route = overBase(), left?: GasLeft) => planStopGas(route, 1_000_000_000n, input(w), left).then(sentBy)

// ---- what counts as enough ----

await test('a stop-over that holds less than its next leg costs gets gas', async () => {
  assert.deepEqual(await plan({ there: 1n }), [200_000n])
  assert.deepEqual(await plan({ there: eth(0.099) }), [200_000n])
})

await test('a stop-over that holds what its next leg costs gets none', async () => {
  assert.deepEqual(await plan({ there: eth(0.1) }), [])
})

await test('a next leg without a quoted cost is judged by the node’s estimate', async () => {
  assert.deepEqual(await plan({ there: eth(0.29) }, overBase(0)), [600_000n])
  assert.deepEqual(await plan({ there: eth(0.3) }, overBase(0)), [])
})

await test('with a multiplier below 1 the amount it asks for is enough', async () => {
  const half = { mode: 'multiplier', multiplier: 0.5 } as const
  assert.deepEqual(await plan({ setting: half, there: eth(0.05) }), [])
  assert.deepEqual(await plan({ setting: half, there: eth(0.04) }), [50_000n])
})

await test('without a price for the coin any gas counts, as nothing can be compared', async () => {
  assert.deepEqual(await plan({ there: 1n, unpriced: true }), [])
})

await test('with the gas top-up off nothing is planned', async () => {
  assert.deepEqual(await plan({ setting: { mode: 'off' } }), [])
})

// ---- several transfers ----

await test('gas that an earlier transfer leaves on the stop-over serves the next one, until it is used up', async () => {
  const left: GasLeft = new Map()
  // $0.20 arrives for the first and each uses $0.10.
  assert.deepEqual([await plan({}, overBase(), left), await plan({}, overBase(), left), await plan({}, overBase(), left)], [[200_000n], [], [200_000n]])
})

await test('before a confirmed transfer runs, its gas is left out only when enough is there by now', async () => {
  const confirmed = await planStopGas(overBase(), 1_000_000_000n, input())
  const now = (there: bigint, gas = confirmed) => stopGasNow(overBase(), gas, input({ there }))
  assert.deepEqual([(await now(0n)).length, (await now(1n)).length, (await now(eth(0.1))).length], [1, 1, 0])
  await assert.rejects(now(1n, []), /too little gas, and sending some there first was not part of what you confirmed; nothing was sent/)
})

await test('gas ahead reaches the recipient only at the same address on the same chain', async () => {
  const stops = await planStopGas(overBase(), 1_000_000_000n, input())
  assert.deepEqual([reachesRecipient(stops, 'bas', 'me'), reachesRecipient(stops, 'arb', 'me'), reachesRecipient(stops, 'bas', 'other')], [true, false, false])
})

// ---- the main transfer has to be able to follow ----

/** A source chain where one transfer costs `fee` wei and the wallet holds these balances. */
const source = (held: { eth?: bigint; usdc?: bigint }, fee = eth(0.05)): ChainAdapter =>
  ({ chain: CHAINS[0], sendCost: () => Promise.resolve(fee), getBalances: (_: string, tokens: Token[]) => Promise.resolve(tokens.map((t) => (t.symbol === 'ETH' ? held.eth : held.usdc) ?? 0n)) }) as unknown as ChainAdapter

await test('a token goes only when the coin covers the fees of it and of the gas sent ahead', async () => {
  const stops = await planStopGas(overBase(), 1_000_000_000n, input())
  const main = must(overBase().legs[0], 'a leg')
  // 100 USDC and 0.20 USDC; the main transfer is quoted at $0.10, the gas transfer at $0.05.
  const check = (usdc: bigint, ethUsd: number) => checkCanFollow(main, stops, source({ usdc, eth: eth(ethUsd) }), ETH_ARB)
  await check(100_200_000n, 0.15)
  await assert.rejects(check(100_200_000n, 0.14), /not hold enough ETH on arb for the network fees of this transfer and of the gas it sends ahead; nothing was sent/)
  await assert.rejects(check(100_199_999n, 1), /not hold enough USDC for this transfer, the gas it sends ahead; nothing was sent/)
})

await test('of the gas coin both amounts and all fees have to fit', async () => {
  const route: Route = { legs: [leg(ETH_ARB, USDC_BAS, eth(100)), leg(USDC_BAS, DAI_BAS, 100_000_000n)] }
  const stops = await planStopGas(route, eth(200), input())
  const check = (usd: number) => checkCanFollow(must(route.legs[0], 'a leg'), stops, source({ eth: eth(usd) }), ETH_ARB)
  await check(100.35)
  await assert.rejects(check(100.34), /and the network fees; nothing was sent/)
})

await test('a sweep of the gas coin takes the gas for the stop-over and its fees out of the transfer', async () => {
  const routeFor = (amount: bigint): Route => ({ legs: [leg(ETH_ARB, USDC_BAS, amount), leg(USDC_BAS, DAI_BAS, 100_000_000n)] })
  const item: SweepItem = { from: ETH_ARB, to: DAI_BAS, amount: eth(100), route: routeFor(eth(100)) }
  // A bridge that keeps $0.03 of the gas transfer, so $0.23 has to be sent for $0.20 (raised by a twentieth of what was missing).
  const planned = await planItemGas(item, new Map(), input({ fee: eth(0.03) }), source({ eth: eth(100.2) }), (amount) => Promise.resolve(routeFor(amount)))
  const [ahead] = sentBy(must(planned.gas, 'gas'))
  assert.equal(ahead, eth(0.2315))
  assert.deepEqual([planned.amount, planned.route.legs[0]?.request.amount], [eth(100 - 0.2315 - 0.05), planned.amount])
})

// ---- the whole balance ----

/** Routes over "dear" (keeps 60) and "cheap" (keeps 1), best first. */
const two = (amount: bigint): Route[] => ['cheap', 'dear'].map((tool) => ({ legs: [quoteOf(requestOf(ETH_ARB, ETH_BAS, amount), { tool })] }))
const keepBack = (q: Quote) => Promise.resolve(q.tool === 'dear' ? 60n : 1n)

await test('a saved route for a whole balance keeps back what its own path needs, not what the best one does', async () => {
  const asked: bigint[] = []
  const search = (amount: bigint) => {
    asked.push(amount)
    return Promise.resolve(two(amount))
  }
  const saved = { via: 'fake/dear', fallback: false, minReceive: '940' }
  assert.equal((await savedForAll(saved, 1000n, { search, keepBack })).amount, 940n)
  assert.deepEqual(asked, [1000n, 940n])
  await assert.rejects(savedForAll({ ...saved, minReceive: '941' }, 1000n, { search, keepBack }), /below the minimum you saved \(941\); nothing was sent/)
})

await test('the amount is worked out again when another route comes first for what is left', async () => {
  const search = (amount: bigint) => Promise.resolve(amount === 1000n ? two(amount) : two(amount).reverse())
  const { amount, route } = await routeForAll(1000n, { search, pick: (routes) => must(routes[0], 'a route'), keepBack })
  assert.deepEqual([amount, route.legs[0]?.tool], [940n, 'dear'])
})

await test('a balance that does not cover the gas is refused', async () => {
  await assert.rejects(savedForAll({ via: 'fake/dear', fallback: false }, 60n, { search: (a) => Promise.resolve(two(a)), keepBack }), /too small to cover gas/)
})
