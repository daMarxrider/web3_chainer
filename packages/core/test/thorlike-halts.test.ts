/**
 * THORChain and Maya publish, per chain, whether it is halted or its trading paused. A swap that
 * starts from or pays out on such a chain must not be quoted, so it can never be ranked, chosen
 * or saved as a route.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { jsonResponse, must, urlOf, ZERO_ADDRESS } from '../../../testing/kit.ts'
import { forAll, type Gen } from '../../../testing/prop.ts'
import { defaultSettings, findRoutes, MAYA, THORCHAIN, thorProvider, type Chain, type QuoteRequest, type ThorConfig, type Token } from '../src/index.ts'

const CHAINS: Chain[] = [
  { family: 'evm', key: 'eth', id: 1, name: 'Ethereum', nativeSymbol: 'ETH', rpcUrls: [], testnet: false, nativePriceUsd: 2000 },
  { family: 'bitcoin', key: 'btc', id: 20000000000001, name: 'Bitcoin', nativeSymbol: 'BTC', rpcUrls: [], testnet: false, nativePriceUsd: 60_000 },
]
const ETH: Token = { chainKey: 'eth', address: ZERO_ADDRESS, symbol: 'ETH', decimals: 18 }
const BTC: Token = { chainKey: 'btc', address: 'bitcoin', symbol: 'BTC', decimals: 8 }
const ETH_TO_BTC: QuoteRequest = { from: ETH, to: BTC, amount: 10n ** 18n, fromAddress: '0xme', toAddress: 'bc1qme', slippage: 0.01 }
const BTC_TO_ETH: QuoteRequest = { ...ETH_TO_BTC, from: BTC, to: ETH, amount: 10n ** 7n }

/** The halt flags of one chain, as the node lists them. */
interface Flags {
  halted?: boolean
  chain_trading_paused?: boolean
  global_trading_paused?: boolean
}
type State = Record<string, Flags | 'missing'>
const TRADING: State = { ETH: {}, BTC: {}, DOGE: {} }

/** A node with the given state per chain. `quoteRefusal` makes it answer every quote with 400 and that message. */
function node(state: State, quoteRefusal?: string) {
  const asked: string[] = []
  const vaults = Object.entries(state).flatMap(([chain, flags]) => (flags === 'missing' ? [] : [{ chain, address: `${chain}-vault`, halted: false, ...flags }]))
  const quote = { inbound_address: 'ETH-vault', expiry: 4102444800, memo: '=:b:bc1qme', expected_amount_out: '1000000', recommended_gas_rate: '15', gas_rate_units: 'gwei', fees: { total: '1' } }
  const answers: Record<string, () => Response> = {
    pools: () => jsonResponse(['ETH.ETH', 'BTC.BTC'].map((asset) => ({ asset, status: 'Available' }))),
    inbound_addresses: () => jsonResponse(vaults),
    swap: () => (quoteRefusal === undefined ? jsonResponse(quote) : jsonResponse({ message: quoteRefusal }, 400)),
  }
  const fetchFn: typeof fetch = (input) => {
    const name = must(urlOf(input).pathname.split('/').pop(), 'a path')
    asked.push(name)
    return Promise.resolve(answers[name]())
  }
  return { fetchFn, asked }
}
const quotesFrom = (state: State, request = ETH_TO_BTC, config: ThorConfig = THORCHAIN) => thorProvider(node(state).fetchFn, config, CHAINS).getQuotes(request, 'cheapest')

await test('while every chain trades, the swap is quoted', async () => {
  assert.equal((await quotesFrom(TRADING)).length, 1)
})

await test('a swap from a halted chain is not quoted, and the reason names the chain', async () => {
  await assert.rejects(quotesFrom({ ...TRADING, ETH: { halted: true } }), /^Error: thorchain has paused ETH right now; no swap through it is offered until it resumes$/)
})

await test('a swap that pays out on a halted chain is not quoted either: the payout would wait until the chain resumes', async () => {
  await assert.rejects(quotesFrom({ ...TRADING, BTC: { halted: true } }), /^Error: thorchain has paused BTC right now; no swap through it is offered until it resumes$/)
})

await test('a chain whose trading is paused counts like a halted one', async () => {
  await assert.rejects(quotesFrom({ ...TRADING, BTC: { chain_trading_paused: true } }, BTC_TO_ETH), /thorchain has paused BTC right now/)
})

await test('trading paused on the whole network is said as that', async () => {
  await assert.rejects(quotesFrom({ ETH: { global_trading_paused: true }, BTC: { global_trading_paused: true } }), /^Error: thorchain has paused all trading right now; no swap through it is offered until it resumes$/)
})

await test('a chain the network lists no vault for is not quoted', async () => {
  await assert.rejects(quotesFrom({ ...TRADING, BTC: 'missing' }), /thorchain lists no vault for BTC right now/)
})

await test('a halt on a chain the swap does not touch changes nothing', async () => {
  assert.equal((await quotesFrom({ ...TRADING, DOGE: { halted: true, chain_trading_paused: true } })).length, 1)
})

await test('Maya’s halts are read the same way, under its own name', async () => {
  await assert.rejects(quotesFrom({ ...TRADING, ETH: { halted: true } }, ETH_TO_BTC, MAYA), /^Error: maya has paused ETH right now/)
})

await test('for a halted chain the node is not even asked for a quote', async () => {
  const n = node({ ...TRADING, BTC: { halted: true } })
  await Promise.allSettled([thorProvider(n.fetchFn, THORCHAIN, CHAINS).getQuotes(ETH_TO_BTC, 'cheapest')])
  assert.deepEqual(n.asked, ['pools', 'inbound_addresses'])
})

await test('a quote the node refuses for a halt its list did not show is reported in plain words, not as its raw answer', async () => {
  const n = node(TRADING, 'failed to simulate swap: failed to simulate handler: trading is halted, can’t process swap: invalid request')
  await assert.rejects(thorProvider(n.fetchFn, THORCHAIN, CHAINS).getQuotes(ETH_TO_BTC, 'cheapest'), /^Error: thorchain has paused trading for this swap right now; it is not offered until trading resumes$/)
})

await test('in a route search a halted network offers nothing and is named with the reason, while other sources still answer', async () => {
  const halted = thorProvider(node({ ...TRADING, BTC: { halted: true } }).fetchFn, THORCHAIN, CHAINS)
  const trading = thorProvider(node(TRADING).fetchFn, MAYA, CHAINS)
  const found = await findRoutes(ETH_TO_BTC, [halted, trading], defaultSettings)
  assert.deepEqual([found.quotes.map((q) => q.provider), found.errors], [['maya'], ['thorchain: thorchain has paused BTC right now; no swap through it is offered until it resumes']])
})

// ---- whatever the flags are ----

const flags = (g: Gen): Flags | 'missing' => g.pick<Flags | 'missing'>([{}, {}, {}, { halted: true }, { chain_trading_paused: true }, { global_trading_paused: true }, { halted: true, chain_trading_paused: true }, 'missing'])
const anyState = (g: Gen) => ({ state: { ETH: flags(g), BTC: flags(g), DOGE: flags(g) }, request: g.pick([ETH_TO_BTC, BTC_TO_ETH]) })
const trades = (f: Flags | 'missing') => f !== 'missing' && !f.halted && !f.chain_trading_paused && !f.global_trading_paused

await test('a swap is quoted exactly when both its chains trade, whatever the state of the others', async () => {
  let quoted = 0
  await forAll(anyState, async ({ state, request }) => {
    const [result] = await Promise.allSettled([quotesFrom(state, request)])
    assert.equal(result.status === 'fulfilled', trades(state.ETH) && trades(state.BTC))
    quoted += result.status === 'fulfilled' ? 1 : 0
  })
  assert.ok(quoted > 10 && quoted < 190, `${String(quoted)} of 200 were quoted`)
})
