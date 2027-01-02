// "At worst": whatever moves between the confirmation and the signature, no transaction is sent that promises less.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bodyText, jsonResponse, memoryStore, must, quoteOf, token, urlOf } from '../../../testing/kit.ts'
import { defaultSettings, lifiProvider, newPipeline, runPipeline, type Action, type BridgeProvider, type Chain, type ChainAdapter, type FetchFn, type LifiStep, type PipelineLeg, type Quote, type Signer } from '../src/index.ts'
import { lifiData } from '../../../testing/lifidata.ts'

// ---- fixtures ----

const ME = '0x1111111111111111111111111111111111111111'
const A = { ...token('a', 'USDC'), address: `0x${'aa'.repeat(20)}` }
const B = { ...token('b', 'ETH'), address: `0x${'bb'.repeat(20)}` }
const chain = (key: string, id: number): Chain => ({ family: 'evm', key, id, name: key, nativeSymbol: 'ETH', rpcUrls: [], testnet: false })
const CONFIRMED: PipelineLeg['planned'] = { amountIn: '1000000', minOut: '995000' }

/** Runs one leg of 1 000 000 through a provider and counts what is sent. */
async function runLeg(provider: BridgeProvider, planned?: PipelineLeg['planned'], amount = '1000000') {
  const sent: Action[] = []
  const adapter: ChainAdapter = {
    chain: chain('a', 1),
    validateAddress: () => true,
    getBalances: (_, tokens) => Promise.resolve(tokens.map(() => 9_000_000n)),
    prepare: () => Promise.resolve(),
    sendCost: () => Promise.resolve(1n),
    send: (action) => {
      sent.push(action)
      return Promise.resolve('0xtx')
    },
    waitForConfirmation: () => Promise.resolve(true),
  }
  const record = newPipeline('main', ME, [{ from: A, to: B, amount, toAddress: ME, planned }])
  await runPipeline(record, { store: memoryStore(), providers: [provider], settings: defaultSettings, signer: {} as Signer, adapterFor: () => adapter, onEvent: () => undefined, pollMs: 0 })
  return { sent, state: record.state, error: must(record.legs[0], 'a leg').error }
}

interface Prices {
  /** What the route search answers when the leg starts. */
  quoted: number
  /** What LI.FI expects each time it builds the transaction; the last one repeats. */
  built: number[]
  /** A bridge with a fixed output: the worst case is the expected amount. */
  fixed?: boolean
}
/** LI.FI as it behaves live: the worst case is the expected amount less the slippage of the included steps. */
function lifi({ quoted, built, fixed }: Prices) {
  const slippages: (number | undefined)[] = []
  const step = (toAmount: number, slippage: number): LifiStep => {
    const action = { fromToken: { address: A.address, chainId: 1, symbol: 'USDC', decimals: 6 }, toToken: { address: B.address, chainId: 2, symbol: 'ETH', decimals: 6 }, fromChainId: 1, toChainId: 2, fromAmount: '1000000', fromAddress: ME, toAddress: ME, slippage }
    const toAmountMin = String(Math.floor(fixed ? toAmount : toAmount * (1 - slippage)))
    const estimate = { approvalAddress: ME, toAmount: String(toAmount), toAmountMin, executionDuration: 1 }
    return { tool: 'swap', action, includedSteps: [{ action }], estimate, transactionRequest: { to: ME, data: lifiData({ action, estimate }), value: '0x0' } }
  }
  const fetchFn: FetchFn = (input, init) => {
    const path = urlOf(input).pathname
    if (path.endsWith('/advanced/routes')) return Promise.resolve(jsonResponse({ routes: [{ steps: [step(quoted, 0.005)] }] }))
    if (!path.endsWith('/stepTransaction')) return Promise.resolve(jsonResponse({ status: 'DONE' }))
    const slippage = (JSON.parse(bodyText(init)) as LifiStep).includedSteps?.[0]?.action.slippage
    slippages.push(slippage)
    return Promise.resolve(jsonResponse(step(must(built[Math.min(slippages.length, built.length) - 1], 'a price'), slippage ?? 0)))
  }
  return { provider: lifiProvider(fetchFn, [chain('a', 1), chain('b', 2)], defaultSettings), slippages }
}

// ---- LI.FI ----

await test('a transaction that promises far less than was confirmed is not sent', async () => {
  const { sent, state, error } = await runLeg(lifi({ quoted: 1_000_000, built: [400_000] }).provider, CONFIRMED)
  assert.deepEqual([state, sent.length, error], ['failed', 0, 'The rate moved below the minimum since the quote; nothing was sent'])
})

await test('a transaction that holds the confirmed worst case is taken as LI.FI builds it', async () => {
  const { provider, slippages } = lifi({ quoted: 1_000_000, built: [1_000_000] })
  const { state } = await runLeg(provider, CONFIRMED)
  assert.deepEqual([state, slippages], ['done', [0.005]])
})

await test('after a small move of the price, the transaction is built with less slippage so that it still holds the confirmed worst case', async () => {
  // 0.2 % down: at 0.5 % slippage 998 000 promises only 993 010, below the confirmed 995 000.
  const { provider, slippages } = lifi({ quoted: 998_000, built: [998_000] })
  const { state } = await runLeg(provider, CONFIRMED)
  assert.equal(state, 'done')
  assert.equal(slippages.length, 2)
  assert.ok(998_000 * (1 - must(slippages[1], 'a slippage')) >= 995_000)
})

await test('a price that keeps falling while the transaction is built is followed', async () => {
  const { provider, slippages } = lifi({ quoted: 999_000, built: [999_000, 997_500, 997_400] })
  const { state } = await runLeg(provider, CONFIRMED)
  assert.deepEqual([state, slippages.length], ['done', 3])
})

await test('a price just above the confirmed worst case leaves too little slippage to go through, so nothing is sent', async () => {
  const { sent, state } = await runLeg(lifi({ quoted: 995_100, built: [995_100] }).provider, CONFIRMED)
  assert.deepEqual([state, sent.length], ['failed', 0])
})

await test('a bridge with a fixed output may give a little less than its last quote, as long as the confirmed worst case holds', async () => {
  const { state } = await runLeg(lifi({ quoted: 997_000, built: [996_900], fixed: true }).provider, CONFIRMED)
  assert.equal(state, 'done')
})

await test('a leg without a confirmed worst case is held to its quote less the slippage', async () => {
  assert.equal((await runLeg(lifi({ quoted: 1_000_000, built: [996_000], fixed: true }).provider)).state, 'done')
  assert.equal((await runLeg(lifi({ quoted: 1_000_000, built: [994_000], fixed: true }).provider)).state, 'failed')
})

// ---- what the run asks of every provider ----

/** The quote a provider is asked to build from, when it offered this one. */
async function builtFrom(offer: Partial<Quote>, planned: PipelineLeg['planned'], amount?: string): Promise<Quote> {
  let seen: Quote | undefined
  const provider: BridgeProvider = {
    name: 'fake',
    traits: { nonCustodial: true, needsApiKey: false },
    getQuotes: (request) => Promise.resolve([quoteOf(request, offer)]),
    buildActions: (quote) => {
      seen = quote
      return Promise.resolve([])
    },
    getStatus: () => Promise.resolve({ state: 'done' }),
  }
  await runLeg(provider, planned, amount)
  return must(seen, 'a quote to build from')
}

await test('a fresh worst case below the confirmed one is raised to it', async () => {
  const quote = await builtFrom({ toAmount: 998_000n, toAmountMin: 993_010n }, CONFIRMED)
  assert.deepEqual([quote.toAmountMin, quote.confirmedMin], [995_000n, 995_000n])
})

await test('a fresh worst case above the confirmed one is kept', async () => {
  const quote = await builtFrom({ toAmount: 1_010_000n, toAmountMin: 1_004_950n }, CONFIRMED)
  assert.deepEqual([quote.toAmountMin, quote.confirmedMin], [1_004_950n, 995_000n])
})

await test('for more than planned, the confirmed rate counts, rounded up', async () => {
  // 995 000 x 1 000 333 / 1 000 000 = 995 331.335
  const quote = await builtFrom({ toAmount: 1_000_333n, toAmountMin: 990_000n }, CONFIRMED, '1000333')
  assert.equal(quote.confirmedMin, 995_332n)
})

await test('sending less than planned does not lower the confirmed worst case', async () => {
  assert.equal((await builtFrom({ toAmount: 995_000n, toAmountMin: 990_000n }, CONFIRMED, '999000')).confirmedMin, 995_000n)
  const short = await runLeg(lifi({ quoted: 994_999, built: [994_999] }).provider, CONFIRMED, '995000')
  assert.deepEqual([short.state, short.error], ['failed', 'The rate for this leg fell below the minimum of the planned route; nothing was sent'])
})
