import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planSweep, planSweepGas, sweepNotes, sweepTarget, TokenIndex, type Chain, type Quote, type Route, type StopOver, type StopTopUp, type SweepItem, type Token } from '../src/index.ts'

const tok = (symbol: string, chainKey: string, price: number, decimals = 6, address = symbol): Token => ({ chainKey, address, symbol, decimals, priceUsd: price })
const ETH = tok('ETH', 'arb', 2000, 18, '0x0000000000000000000000000000000000000000')
const USDC = tok('USDC', 'arb', 1)
const DAI = tok('DAI', 'arb', 1, 18)
const SHIT = tok('SHIT', 'arb', 0.001, 18)
const dest = (t: Token): Token => ({ ...t, chainKey: 'bas', address: t.address.startsWith('0x0000') ? t.address : `b-${t.symbol}` })

const route = (from: Token, to: Token, amount: bigint, costUsd: number): Route => {
  const q: Quote = { provider: 'x', tool: 'x', request: { from, to, amount, fromAddress: 'a', toAddress: 'b', slippage: 0 }, toAmount: amount, toAmountMin: amount, toAmountUsd: (Number(amount) / 10 ** from.decimals) * (from.priceUsd ?? 0), costUsd, etaSeconds: 1, viaSymbols: [], raw: {}, statusRef: {} }
  return { legs: [q] }
}
const eth = (n: number) => BigInt(Math.round(n * 1e6)) * 10n ** 12n
const dai = (n: number) => BigInt(n) * 10n ** 18n

test('tokens go by value, the chain coin goes last with gas held back for the rest', async () => {
  const plan = await planSweep({
    holdings: [
      { token: ETH, balance: eth(1) },
      { token: DAI, balance: dai(50) },
      { token: USDC, balance: 200_000_000n },
    ],
    target: dest,
    findRoute: async (from, to, amount) => route(from, to, amount, from.symbol === 'ETH' ? 1 : 0.5),
  })
  assert.deepEqual(plan.items.map((i) => i.from.symbol), ['USDC', 'DAI', 'ETH'])
  // two token transfers cost 0.5 each, margin x3 = $3 -> 0.0015 ETH; its own cost $1 x3 = $3 -> 0.0015 ETH
  assert.equal(plan.items[2]!.amount, eth(1) - eth(0.003))
  assert.deepEqual(plan.skipped, [])
})

test('tokens without a match, without a route or not worth their fees are skipped with a reason', async () => {
  const plan = await planSweep({
    holdings: [
      { token: USDC, balance: 100_000_000n },
      { token: DAI, balance: dai(1) },
      { token: SHIT, balance: dai(1) },
      { token: tok('ODD', 'arb', 1), balance: 5_000_000n },
    ],
    target: (t) => (t.symbol === 'ODD' ? undefined : dest(t)),
    findRoute: async (from, to, amount) => (from.symbol === 'SHIT' ? undefined : route(from, to, amount, from.symbol === 'DAI' ? 5 : 0.5)),
  })
  assert.deepEqual(plan.items.map((i) => i.from.symbol), ['USDC'])
  const reasons = Object.fromEntries(plan.skipped.map((s) => [s.token.symbol, s.reason]))
  assert.match(reasons.ODD!, /no matching token/)
  assert.match(reasons.SHIT!, /no route/)
  assert.match(reasons.DAI!, /higher than/)
})

test('a coin balance too small for the gas of the other transfers is skipped', async () => {
  const plan = await planSweep({
    holdings: [
      { token: ETH, balance: eth(0.001) },
      { token: USDC, balance: 100_000_000n },
    ],
    target: dest,
    findRoute: async (from, to, amount) => route(from, to, amount, 5),
  })
  assert.deepEqual(plan.items.map((i) => i.from.symbol), ['USDC'])
  assert.match(plan.skipped[0]!.reason, /too small/)
})

test('a token that is also the chain gas coin goes last with gas held back', async () => {
  const ARC_USDC = tok('USDC', 'arc', 1)
  const plan = await planSweep({
    holdings: [{ token: ARC_USDC, balance: 20_000_000n }],
    target: (t) => ({ ...t, chainKey: 'bas', address: 'b-USDC' }),
    isGasCoin: (t) => t.symbol === 'USDC',
    findRoute: async (from, to, amount) => route(from, to, amount, 0.5),
  })
  // own transfer cost $0.5 x 3 held back
  assert.equal(plan.items[0]!.amount, 20_000_000n - 1_500_000n)
})

test('at least what the chain itself asks for is held back of the gas coin, also when the quote names a tiny cost', async () => {
  const sweep = (keepBack: () => Promise<bigint>) => planSweep({ holdings: [{ token: ETH, balance: eth(1) }], target: dest, findRoute: async (f, t, a) => route(f, t, a, 0.001), keepBack })
  assert.deepEqual((await sweep(() => Promise.resolve(eth(0.25)))).items.map((i) => i.amount), [eth(0.75)])
  // $0.001 x 3 at $2000 is more than this estimate, so the quote decides.
  assert.deepEqual((await sweep(() => Promise.resolve(1n))).items.map((i) => i.amount), [eth(1) - 1_500_000_000_000n])
})

test('the gas coin is skipped with the reason when what it must keep cannot be worked out', async () => {
  const plan = await planSweep({ holdings: [{ token: ETH, balance: eth(1) }], target: dest, findRoute: async (f, t, a) => route(f, t, a, 1), keepBack: () => Promise.reject(new Error('the node is down')) })
  assert.deepEqual([plan.items, plan.skipped.map((s) => s.reason)], [[], ['the node is down']])
})

test('empty balances are ignored', async () => {
  const plan = await planSweep({ holdings: [{ token: USDC, balance: 0n }], target: dest, findRoute: async () => undefined })
  assert.deepEqual(plan, { items: [], skipped: [] })
})

// ---- more edges ----

const noRoute = async () => undefined
/** A $0.10 route whose received value is known only when the token has a price. */
const valuedWhenPriced = (f: Token, t: Token, a: bigint): Promise<Route> => (f.priceUsd === undefined ? unknownValueRoute(f, t, a) : Promise.resolve(route(f, t, a, 0.1)))
/** A route whose received value is unknown, as for a token without a price. */
const unknownValueRoute = async (f: Token, t: Token, a: bigint): Promise<Route> => ({ legs: [{ ...route(f, t, a, 0.1).legs[0]!, toAmountUsd: undefined }] })
const searchFails = async (): Promise<Route> => {
  throw new Error('li.quest is rate-limiting this connection; try again in 2 minutes')
}

test('a token whose route search fails is skipped with the reason the search gave, not as "no route"', async () => {
  const plan = await planSweep({ holdings: [{ token: USDC, balance: 200_000_000n }], target: dest, findRoute: searchFails })
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['the route search failed: li.quest is rate-limiting this connection; try again in 2 minutes'])
})

test('the chain’s coin whose route search fails is skipped with the reason the search gave', async () => {
  const plan = await planSweep({ holdings: [{ token: ETH, balance: eth(1) }], target: dest, findRoute: searchFails })
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['the route search failed: li.quest is rate-limiting this connection; try again in 2 minutes'])
})

test('a token with no route is skipped as having no route', async () => {
  const plan = await planSweep({ holdings: [{ token: USDC, balance: 200_000_000n }], target: dest, findRoute: noRoute })
  assert.deepEqual(plan.skipped.map((s) => [s.token.symbol, s.reason]), [['USDC', 'no route']])
})

test('the chain’s coin without a matching token on the destination is skipped', async () => {
  const plan = await planSweep({ holdings: [{ token: ETH, balance: eth(1) }], target: () => undefined, findRoute: async (f, t, a) => route(f, t, a, 1) })
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['no matching token on the destination'])
})

test('the chain’s coin without a price is skipped, as the gas to keep cannot be sized', async () => {
  const plan = await planSweep({ holdings: [{ token: { ...ETH, priceUsd: undefined }, balance: eth(1) }], target: dest, findRoute: async (f, t, a) => route(f, t, a, 1) })
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['its price is unknown, so the gas to hold back cannot be worked out'])
})

test('the chain’s coin is skipped when its own gas reserve would use up what is left', async () => {
  // 0.001 ETH at $2000 = $2; its own transfer costs $1, times 3 = $3 = 0.0015 ETH, more than it has.
  const plan = await planSweep({ holdings: [{ token: ETH, balance: eth(0.001) }], target: dest, findRoute: async (f, t, a) => route(f, t, a, 1) })
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['the balance is too small to cover the gas of its own transfer'])
})

test('a route whose net value is below zero is skipped as costing more than it delivers', async () => {
  // 1 USDC arriving, $1.50 cost: net value -$0.50.
  const plan = await planSweep({ holdings: [{ token: USDC, balance: 1_000_000n }], target: dest, findRoute: async (f, t, a) => route(f, t, a, 1.5) })
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['fees and gas are higher than the amount received'])
})

test('a token without a price is still sent when a route is found', async () => {
  const unpriced = { ...USDC, symbol: 'NEW', address: 'NEW', priceUsd: undefined }
  const plan = await planSweep({ holdings: [{ token: unpriced, balance: 5_000_000n }], target: dest, findRoute: unknownValueRoute })
  assert.deepEqual(plan.items.map((i) => [i.from.symbol, i.amount]), [['NEW', 5_000_000n]])
})

test('tokens without a price go after the priced ones', async () => {
  const unpriced = { ...USDC, symbol: 'NEW', address: 'NEW', priceUsd: undefined }
  const plan = await planSweep({ holdings: [{ token: unpriced, balance: 5_000_000n }, { token: USDC, balance: 1_000_000n }], target: dest, findRoute: valuedWhenPriced })
  assert.deepEqual(plan.items.map((i) => i.from.symbol), ['USDC', 'NEW'])
})

test('a wallet with nothing in it plans nothing and skips nothing', async () => {
  assert.deepEqual(await planSweep({ holdings: [], target: dest, findRoute: noRoute }), { items: [], skipped: [] })
})

// ---- a whole wallet into one token on another chain family ----

/** Bitcoin on its own chain, as LI.FI names it. */
const BTC = tok('BTC', 'btc', 60000, 8, 'bitcoin')
const LINK = tok('LINK', 'arb', 15, 18)
const intoBtc = () => BTC
const toAnything = async (from: Token, to: Token, amount: bigint) => route(from, to, amount, 0.5)

test('with one target token, every held token, the coin included, is sent to it', async () => {
  const plan = await planSweep({ holdings: [{ token: ETH, balance: eth(1) }, { token: USDC, balance: 200_000_000n }, { token: LINK, balance: dai(10) }], target: intoBtc, findRoute: toAnything })
  assert.deepEqual(plan.items.map((i) => `${i.from.symbol}->${i.to.chainKey}:${i.to.symbol}`), ['USDC->btc:BTC', 'LINK->btc:BTC', 'ETH->btc:BTC'])
})

test('with one target token, tokens still go by value and the coin last with the others’ gas held back', async () => {
  // Two token transfers at $0.50 each, times 3 = $3 = 0.0015 ETH; the coin's own $0.50 times 3 = another 0.00075 ETH.
  const plan = await planSweep({ holdings: [{ token: ETH, balance: eth(1) }, { token: USDC, balance: 200_000_000n }, { token: LINK, balance: dai(10) }], target: intoBtc, findRoute: toAnything })
  assert.equal(plan.items.at(-1)!.amount, eth(1) - eth(0.00225))
})

test('with one target token, a token without a route to it is skipped and the rest still go', async () => {
  const onlyStables = async (from: Token, to: Token, amount: bigint) => (from.symbol === 'LINK' ? undefined : route(from, to, amount, 0.5))
  const plan = await planSweep({ holdings: [{ token: USDC, balance: 200_000_000n }, { token: LINK, balance: dai(10) }], target: intoBtc, findRoute: onlyStables })
  assert.deepEqual([plan.items.map((i) => i.from.symbol), plan.skipped.map((s) => `${s.token.symbol}: ${s.reason}`)], [['USDC'], ['LINK: no route']])
})

test('with one target token, each route is searched for exactly that token', async () => {
  const asked: string[] = []
  const recording = async (from: Token, to: Token, amount: bigint) => (asked.push(`${from.symbol}->${to.chainKey}:${to.address}`), route(from, to, amount, 0.5))
  await planSweep({ holdings: [{ token: USDC, balance: 200_000_000n }, { token: LINK, balance: dai(10) }], target: intoBtc, findRoute: recording })
  assert.deepEqual(asked, ['USDC->btc:bitcoin', 'LINK->btc:bitcoin'])
})

// ---- remaining branches ----

test('two tokens without prices keep their order among themselves', async () => {
  const first = { ...USDC, symbol: 'ONE', address: 'ONE', priceUsd: undefined }
  const second = { ...USDC, symbol: 'TWO', address: 'TWO', priceUsd: undefined }
  const plan = await planSweep({ holdings: [{ token: first, balance: 1n }, { token: second, balance: 1n }], target: dest, findRoute: unknownValueRoute })
  assert.deepEqual(plan.items.map((i) => i.from.symbol), ['ONE', 'TWO'])
})

test('a token whose fees reach its own value is skipped when what arrives has no known value', async () => {
  // 0.5 USDC worth $0.50; the route costs $0.50 and its received value is unknown.
  const unpricedDest = (t: Token): Token => ({ ...dest(t), priceUsd: undefined })
  const plan = await planSweep({ holdings: [{ token: USDC, balance: 500_000n }], target: unpricedDest, findRoute: async (f, t, a) => ({ legs: [{ ...route(f, t, a, 0.5).legs[0]!, toAmountUsd: undefined }] }) })
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['fees and gas are higher than its value'])
})

test('the chain’s coin with no route at all is skipped as having no route', async () => {
  const plan = await planSweep({ holdings: [{ token: ETH, balance: eth(1) }], target: dest, findRoute: noRoute })
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['no route'])
})

test('the chain’s coin whose route disappears once its gas is held back is skipped as having no route', async () => {
  let asked = 0
  const onlyOnce = async (f: Token, t: Token, a: bigint) => (++asked === 1 ? route(f, t, a, 1) : undefined)
  const plan = await planSweep({ holdings: [{ token: ETH, balance: eth(1) }], target: dest, findRoute: onlyOnce })
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['no route'])
})

test('the chain’s coin whose second search fails is skipped with the search’s reason', async () => {
  let asked = 0
  const failsSecond = async (f: Token, t: Token, a: bigint) => {
    if (++asked === 1) return route(f, t, a, 1)
    throw new Error('timeout')
  }
  const plan = await planSweep({ holdings: [{ token: ETH, balance: eth(1) }], target: dest, findRoute: failsSecond })
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['the route search failed: timeout'])
})

// ---- where a token lands ----

const BASE: Chain = { family: 'evm', key: 'bas', id: 8453, name: 'Base', nativeSymbol: 'ETH', rpcUrls: [], testnet: false }
const on = (symbol: string, digit: string, screening?: Token['screening']): Token => ({ chainKey: 'bas', address: `0x${digit.repeat(40)}`, symbol, decimals: 6, screening })
const coin = on('ETH', '0')
const noList = new TokenIndex(undefined)
const listing = (...tokens: Token[]) => new TokenIndex({ name: 't', fetchedAt: '2026-11-26T00:00:00.000Z', tokens: tokens.map((t) => ({ chainId: BASE.id, address: t.address, symbol: t.symbol, name: t.symbol })) })

test('a listed destination token comes before a screened one, whatever the order', () => {
  const [screened, listed] = [on('USDC', '1', 'verified'), on('usdc', '2', 'unverified')]
  assert.equal(sweepTarget([screened, listed], BASE, listing(listed))(USDC), listed)
})

test('without a token list a screened destination token is used, before one nobody checked', () => {
  const [unknown, screened] = [on('USDC', '1', 'unverified'), on('USDC', '2', 'verified')]
  assert.equal(sweepTarget([unknown, screened], BASE, noList)(USDC), screened)
})

test('a destination token nobody checked is not used, and the reason says why', () => {
  for (const screening of ['unverified', undefined] as const) {
    assert.deepEqual(sweepTarget([on('USDC', '1', screening)], BASE, noList)(USDC), { skip: 'USDC on Base could not be checked: no token list is available and LI.FI has not checked it; name the token to receive to use it' })
    assert.deepEqual(sweepTarget([on('USDC', '1', screening)], BASE, listing(on('DAI', '3')))(USDC), { skip: 'USDC on Base could not be checked: it is neither on the token list nor checked by LI.FI; name the token to receive to use it' })
  }
})

test('a flagged or absent destination token is no match', () => {
  assert.equal(sweepTarget([on('USDC', '1', 'flagged')], BASE, noList)(USDC), undefined)
  assert.equal(sweepTarget([coin], BASE, noList)(USDC), undefined)
})

test('the coin goes to the coin, never to a token with its symbol', () => {
  assert.equal(sweepTarget([on('ETH', '1', 'verified'), coin], BASE, noList)(ETH), coin)
})

test('on a test network every token that is not flagged can be picked', () => {
  const usdc = on('USDC', '1')
  assert.equal(sweepTarget([usdc], { ...BASE, testnet: true }, noList)(USDC), usdc)
})

test('a chosen destination token takes everything, also unchecked, but never flagged', () => {
  const chosen = on('USDC', '1', 'unverified')
  const target = sweepTarget([], BASE, noList, chosen)
  assert.deepEqual([target(USDC), target(ETH)], [chosen, chosen])
  assert.throws(() => sweepTarget([], BASE, noList, on('USDC', '1', 'flagged')), /USDC on Base is flagged by LI\.FI's token screening as a likely scam/)
})

test('a skipped destination is reported with its reason, for tokens and for the coin', async () => {
  const plan = await planSweep({ holdings: [{ token: ETH, balance: eth(1) }, { token: USDC, balance: 1_000_000n }], target: () => ({ skip: 'why' }), findRoute: () => Promise.reject(new Error('not asked')) })
  assert.deepEqual([plan.items, plan.skipped.map((s) => `${s.token.symbol}: ${s.reason}`)], [[], ['USDC: why', 'ETH: why']])
})

test('a plan notes each received token once: its address when nobody checked it, and that it can be frozen', () => {
  const to = on('USDC', '1', 'unverified')
  const item = { from: USDC, to, amount: 1n, route: route(USDC, to, 1n, 0) }
  const notes = sweepNotes({ items: [item, { ...item, from: DAI }], skipped: [] }, BASE, noList)
  assert.equal(notes.length, 2)
  assert.ok(notes[0]!.startsWith(`USDC on Base (${to.address}) is neither on the token list nor checked by LI.FI.`))
  assert.match(notes[1]!, /can freeze/)
})

test('a token whose price is listed as 0 is skipped because its value is unknown', async () => {
  const plan = await planSweep({ holdings: [{ token: { ...DAI, priceUsd: 0 }, balance: dai(5) }], target: dest, findRoute: (from, to, amount) => Promise.resolve(route(from, to, amount, 0.5)) })
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['its value is unknown, so it cannot be compared with the fees'])
})

// ---- gas sent ahead ----

const stopOn = (chainKey: string): StopOver => ({ chainKey, address: '0xme', arriving: USDC, nextCostUsd: 1, legs: 1 })
const gasFor = (stop: StopOver): StopTopUp => ({ stop, route: route(USDC, ETH, 2_000_000n, 0.1), usd: 2 })
const itemOf = (token: Token): SweepItem => ({ from: token, to: token, amount: 1n, route: route(token, token, 1n, 0.1) })

test('what a transfer leaves on a stop-over is passed on to the next one, but not that of a skipped one', async () => {
  const seen: (number | undefined)[] = []
  const plan = await planSweepGas({ items: [itemOf(USDC), itemOf(ETH), itemOf(DAI)], skipped: [] }, (item, left) => {
    seen.push(left.get('eth'))
    left.set('eth', item.from === USDC ? 1 : 5)
    return item.from === ETH ? Promise.reject(new Error('no')) : Promise.resolve({ ...item, gas: [gasFor(stopOn('eth'))] })
  })
  assert.deepEqual([seen, plan.items.map((i) => i.gas?.length)], [[undefined, 1, 1], [1, 1]])
})

test('a transfer whose gas cannot be arranged is skipped with the reason, and the others stay', async () => {
  const plan = await planSweepGas({ items: [itemOf(USDC), itemOf(DAI)], skipped: [{ token: ETH, reason: 'no route' }] }, async (item) => {
    if (item.from === USDC) throw new Error('The wallet cannot pay the gas')
    return item
  })
  assert.deepEqual([plan.items.map((i) => i.from.symbol), plan.skipped.map((s) => s.reason)], [['DAI'], ['no route', 'The wallet cannot pay the gas']])
})
