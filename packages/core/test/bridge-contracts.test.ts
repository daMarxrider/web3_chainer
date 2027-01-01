/**
 * Do the requests the app builds still have the format the bridge services accept?
 *
 * The live check (`npm run test:live`) sends the app's requests to the real services and keeps
 * their answers in testing/bridges/snapshot.json. This file runs the same steps offline against
 * that snapshot and holds every request to the contracts in testing/bridges/contracts.ts: a
 * request that changed since the last live check, or one in a format no contract allows, fails
 * here without any network.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { answerProblems, endpointOf, ENDPOINTS, label, requestProblems, type Exchange } from '../../../testing/bridges/contracts.ts'
import { bridgeSteps, runStep } from '../../../testing/bridges/scenarios.ts'
import { recording, replaying, type Snapshot } from '../../../testing/bridges/wire.ts'
import { jsonResponse, must, ZERO_ADDRESS } from '../../../testing/kit.ts'
import { forAll, type Gen } from '../../../testing/prop.ts'
import { CCTP_CHAINS, cctpProvider, lifiProvider, MAYA, THORCHAIN, thorProvider, type BridgeProvider, type Chain, type QuoteRequest, type Token } from '../src/index.ts'

const snapshot = JSON.parse(readFileSync(new URL('../../../testing/bridges/snapshot.json', import.meta.url), 'utf8')) as Snapshot

// ---- the live check's steps, replayed ----------------------------------------

const replayed: Exchange[] = []
for (const step of bridgeSteps(replaying(snapshot, replayed))) {
  await test(`replayed, ${step.service}: ${step.name}`, async (t) => {
    assert.match(await runStep(step, t), /^(ok|halted)$/)
  })
}

await test('every request of the replayed steps has the agreed format', () => {
  assert.deepEqual(replayed.flatMap(requestProblems), [])
})

await test('every answer in the snapshot has the fields the app reads', () => {
  assert.deepEqual(snapshot.exchanges.flatMap(answerProblems), [])
})

/** A recorded list of vaults that shows a chain halted or trading paused. */
const showsHalt = (e: Exchange) => endpointOf(e)?.name === 'deposit addresses' && (e.answer as Record<string, unknown>[]).some((v) => v.halted === true || v.chain_trading_paused === true || v.global_trading_paused === true)
/** Services that had a chain halted, or refused the quote for a halt, when the snapshot was recorded: their later steps could not run. */
const haltedThen = new Set(snapshot.exchanges.filter((e) => e.status === 400 || showsHalt(e)).map((e) => endpointOf(e)?.service))

await test('the snapshot holds an answer for every endpoint the app uses, except behind a trading halt', () => {
  const answered = new Set(snapshot.exchanges.map((e) => endpointOf(e)))
  const missing = ENDPOINTS.filter((e) => !answered.has(e) && !haltedThen.has(e.service))
  assert.deepEqual(missing.map((e) => `${label(e)} (${e.host})`), [])
})

// ---- the contracts do catch a wrong format ------------------------------------

const recorded = (name: string) => must(snapshot.exchanges.find((e) => endpointOf(e)?.name === name), `a recorded "${name}" exchange`)
const withQuery = (exchange: Exchange, change: (query: URLSearchParams) => void) => {
  const url = new URL(exchange.url)
  change(url.searchParams)
  return { ...exchange, url: url.href }
}

await test('contracts: a token amount sent as a number instead of text is reported', () => {
  const search = recorded('route search')
  const wrong = { ...search, body: { ...(search.body as object), fromAmount: 25_000_000 } }
  assert.deepEqual(requestProblems(wrong), ['LI.FI route search: body.fromAmount should be a whole number as text, is number 25000000'])
})

await test('contracts: a field the service does not know in a request body is reported', () => {
  const search = recorded('route search')
  const wrong = { ...search, body: { ...(search.body as object), integrator: 'chainer' } }
  assert.deepEqual(requestProblems(wrong), ['LI.FI route search: body.integrator is not part of the format'])
})

await test('contracts: a missing query parameter is reported', () => {
  const wrong = withQuery(recorded('swap quote'), (query) => {
    query.delete('destination')
  })
  assert.deepEqual(requestProblems(wrong), [`${label(must(endpointOf(wrong), 'the endpoint'))}: query.destination should be an address without a prefix, is undefined undefined`])
})

await test('contracts: a query parameter the service does not know is reported', () => {
  const wrong = withQuery(recorded('burn fees'), (query) => {
    query.set('fast', 'true')
  })
  assert.deepEqual(requestProblems(wrong), ['Circle CCTP burn fees: query.fast is not part of the format'])
})

await test('contracts: a request to an address no contract covers is reported', () => {
  assert.deepEqual(requestProblems({ method: 'GET', url: 'https://li.quest/v2/quote' }), ['GET https://li.quest/v2/quote: no contract covers this request'])
})

await test('contracts: an answer that lost a field the app reads is reported', () => {
  const fees = recorded('burn fees')
  const wrong = { ...fees, answer: (fees.answer as object[]).map((level) => ({ ...level, forwardFee: undefined })) }
  assert.deepEqual(answerProblems(wrong).slice(0, 1), ['Circle CCTP burn fees: answer[0].forwardFee should be an object, is undefined undefined'])
})

await test('contracts: a status the service was not recorded to answer with is reported', () => {
  assert.match(answerProblems({ ...recorded('burn fees'), status: 500, answer: 'Internal Server Error' })[0] ?? '', /^Circle CCTP burn fees: answered 500/)
})

// ---- every request the providers can build, not only the replayed ones --------

/** Runs `use` against a service that answers everything with `answer`, and returns the requests made. */
async function requestsOf(answer: (url: URL) => unknown, use: (fetchFn: typeof fetch) => Promise<unknown>): Promise<Exchange[]> {
  const log: Exchange[] = []
  const service: typeof fetch = (input) => Promise.resolve(jsonResponse(answer(new URL(input instanceof Request ? input.url : input))))
  await use(recording(service, log))
  return log
}
const evm = (key: string, id: number): Chain => ({ family: 'evm', key, id, name: key, nativeSymbol: 'ETH', rpcUrls: [], testnet: false })
const address = (g: Gen) => `0x${g.hex(20)}`
const UNREFERENCED = { ref: 0 }

const LIFI_CHAINS = [evm('eth', 1), evm('arb', 42161), evm('bas', 8453)]
interface LifiCase {
  request: QuoteRequest
  prefer: 'cheapest' | 'fastest'
  allow: string[]
  deny: string[]
}
function lifiCase(g: Gen): LifiCase {
  const token = (chainKey: string): Token => ({ chainKey, address: g.bool(0.2) ? ZERO_ADDRESS : address(g), symbol: 'TKN', decimals: g.pick([6, 18]) })
  const request = { from: token(g.pick(['eth', 'arb'])), to: token('bas'), amount: g.bigint(1n, 2n ** 256n - 1n), fromAddress: address(g), toAddress: address(g), slippage: g.pick([0, 0.001, 0.005, 0.03]) }
  return { request, prefer: g.pick(['cheapest', 'fastest']), allow: g.subset(['across', 'stargateV2', 'cctp']), deny: g.subset(['paxos', 'unit']) }
}

await test('LI.FI: every route search the app can build has the agreed format, for any amount, token and bridge list', async () => {
  await forAll(lifiCase, async (c) => {
    const sent = await requestsOf(() => ({ routes: [] }), (f) => lifiProvider(f, LIFI_CHAINS, { lifi: { allowBridges: c.allow, denyBridges: c.deny } }).getQuotes(c.request, c.prefer))
    assert.deepEqual(sent.flatMap(requestProblems), [])
  })
})

await test('LI.FI: every status request the app can build has the agreed format, with and without a bridge', async () => {
  await forAll(
    (g) => ({ tx: `0x${g.hex(32)}`, fromChain: g.pick([1, 42161, 8453]), toChain: g.pick([1, 42161, 8453]), tool: g.pick(['across', 'stargateV2']) }),
    async ({ tx, ...ref }) => {
      const sent = await requestsOf(() => ({ status: 'PENDING' }), (f) => lifiProvider(f, LIFI_CHAINS, { lifi: { allowBridges: [], denyBridges: [] } }).getStatus(tx, ref))
      assert.deepEqual(sent.flatMap(requestProblems), [])
    },
  )
})

const cctpPairs = CCTP_CHAINS.flatMap((from) => CCTP_CHAINS.filter((to) => to.id !== from.id && to.testnet === from.testnet).map((to) => ({ from, to })))
const isSolana = (c: (typeof CCTP_CHAINS)[number]) => c.domain === 5
const SOLANA_NODE = 'https://sol.node/'
const cctpWorld = CCTP_CHAINS.map((c): Chain => ({ ...evm(`c${String(c.id)}`, c.id), testnet: c.testnet, ...(isSolana(c) ? { family: 'solana', rpcUrls: [SOLANA_NODE] } : {}) }))
const SOLANA_WALLET = 'D9RfyLUskEYjD3exfTFMV87pUzJfTbUuFdV8UnrUo3RL'
const usdcOn = (c: (typeof CCTP_CHAINS)[number]): Token => ({ chainKey: `c${String(c.id)}`, address: c.usdc, symbol: 'USDC', decimals: 6 })

await test('Circle: the fee request has the agreed format between every pair of chains the app offers', async () => {
  await forAll(
    (g) => ({ ...g.pick(cctpPairs), amount: g.bigint(1n, 10n ** 13n), wallet: address(g) }),
    async ({ from, to, amount, wallet }) => {
      const request = { from: usdcOn(from), to: usdcOn(to), amount, fromAddress: isSolana(from) ? SOLANA_WALLET : wallet, toAddress: isSolana(to) ? SOLANA_WALLET : wallet, slippage: 0 }
      // The node is asked about the recipient on Solana, who has no USDC account here; only Circle's requests are checked.
      const answer = (url: URL) => (url.href === SOLANA_NODE ? { result: { value: [null, null] } } : [])
      const all = await requestsOf(answer, (f) => cctpProvider(f, cctpWorld).getQuotes(request, 'cheapest'))
      const sent = all.filter((e) => e.url !== SOLANA_NODE)
      assert.deepEqual([sent.length, sent.flatMap(requestProblems)], [1, []])
    },
  )
})

const SOLANA_BURN = 'f3GhkAifq8GfBsrhfP1yUH7Xx7Mg1GSDaA2kbfJJYVg3s6cayJZTNdzXDoDa3DxyTQCUhMz5ketvJESFbvmUapY'

await test('Circle: the status request has the agreed format for any burn, on main and test networks', async () => {
  await forAll(
    (g) => ({ tx: g.pick([`0x${g.hex(32)}`, SOLANA_BURN]), srcDomain: g.pick(CCTP_CHAINS).domain, testnet: g.pick([0, 1]) }),
    async ({ tx, ...ref }) => {
      const sent = await requestsOf(() => ({ messages: [] }), (f) => cctpProvider(f, cctpWorld).getStatus(tx, ref))
      assert.deepEqual([sent.length, sent.flatMap(requestProblems)], [1, []])
    },
  )
})

// THORChain and Maya: coins and tokens of several chain families, as the node lists them.
const NODE_CHAINS: Chain[] = [evm('eth', 1), ...['btc', 'doge', 'bch'].map((key, i): Chain => ({ family: 'bitcoin', key, id: 20000000000001 + i, name: key, nativeSymbol: key.toUpperCase(), rpcUrls: [], testnet: false }))]
const USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7'
const POOLS = ['ETH.ETH', `ETH.USDT-${USDT.toUpperCase()}`, 'BTC.BTC', 'DOGE.DOGE', 'BCH.BCH'].map((asset) => ({ asset, status: 'Available', asset_tor_price: '100000000' }))
const NODE_QUOTE = { expiry: 4102444800, memo: '=:b:dest', expected_amount_out: '1000', recommended_gas_rate: '15', gas_rate_units: 'gwei', fees: { total: '1' } }
const NODE_TOKENS: Token[] = [
  { chainKey: 'eth', address: ZERO_ADDRESS, symbol: 'ETH', decimals: 18 },
  { chainKey: 'eth', address: USDT, symbol: 'USDT', decimals: 6 },
  { chainKey: 'btc', address: 'bitcoin', symbol: 'BTC', decimals: 8 },
  { chainKey: 'doge', address: 'dogecoin', symbol: 'DOGE', decimals: 8 },
  { chainKey: 'bch', address: 'bitcoincash', symbol: 'BCH', decimals: 8 },
]
/** A plausible recipient on a chain; Bitcoin Cash in the prefixed form wallets show. */
const RECIPIENT: Record<string, string> = { eth: '0x2222222222222222222222222222222222222222', btc: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', doge: 'DH5yaieqoZN36fDVciNyRueRGvGLR3mr7L', bch: 'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a' }
const nodes = (f: typeof fetch): BridgeProvider[] => [thorProvider(f, THORCHAIN, NODE_CHAINS), thorProvider(f, MAYA, NODE_CHAINS)]
const VAULTS = ['ETH', 'BTC', 'DOGE', 'BCH'].map((chain) => ({ chain, address: `${chain}-vault`, halted: false }))
const NODE_ANSWERS: Record<string, unknown> = { pools: POOLS, inbound_addresses: VAULTS, swap: NODE_QUOTE }
const nodeAnswer = (url: URL) => NODE_ANSWERS[url.pathname.split('/').pop() ?? '']

await test('THORChain and Maya: every quote request the app can build has the agreed format, for coins, tokens and each address form', async () => {
  let quoteRequests = 0
  await forAll(
    (g) => {
      const [from, to] = g.shuffle(NODE_TOKENS)
      return { from, to, amount: g.bigint(10n ** 8n, 10n ** 24n), fromAddress: RECIPIENT[from.chainKey], toAddress: RECIPIENT[to.chainKey], slippage: 0.01, node: g.int(0, 1) }
    },
    async ({ node, ...request }) => {
      const sent = await requestsOf(nodeAnswer, (f) => nodes(f)[node].getQuotes(request, 'cheapest'))
      assert.deepEqual(sent.flatMap(requestProblems), [])
      quoteRequests += sent.filter((e) => e.url.includes('/quote/swap')).length
    },
  )
  assert.ok(quoteRequests > 50, `only ${String(quoteRequests)} quote requests were built`)
})

await test('THORChain and Maya: the status request has the agreed format however the transaction id is written', async () => {
  await forAll(
    (g) => ({ id: g.hex(32), prefix: g.pick(['', '0x', '0X']), upper: g.bool(), node: g.int(0, 1) }),
    async ({ id, prefix, upper, node }) => {
      const sent = await requestsOf(() => ({ stages: {} }), (f) => nodes(f)[node].getStatus(prefix + (upper ? id.toUpperCase() : id), UNREFERENCED))
      assert.deepEqual([sent.length, sent.flatMap(requestProblems)], [1, []])
    },
  )
})
