// Sending "all" of the coin that pays for gas: enough of it must stay behind for the transaction itself.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultSettings, gasReserve, isGasCoin, newPipeline, runPipeline, type BridgeProvider, type Chain, type ChainAdapter, type ChainFamily, type Token } from '../src/index.ts'
import { memoryStore, quoteOf, requestOf } from '../../../testing/kit.ts'

const chainOf = (family: ChainFamily, key: string, nativeSymbol: string): Chain => ({ family, key, id: 1, name: key, nativeSymbol, rpcUrls: [], testnet: false })
/** A chain that asks `cost` of its own units for one transaction. */
const adapterWith = (chain: Chain, cost: bigint, balance = 0n) =>
  ({ chain, sendCost: () => Promise.resolve(cost), getBalances: () => Promise.resolve([balance]), prepare: () => Promise.resolve(), send: () => Promise.resolve('0xtx'), waitForConfirmation: () => Promise.resolve(true) }) as unknown as ChainAdapter

const BTC: Token = { chainKey: 'btc', address: 'bitcoin', symbol: 'BTC', decimals: 8, priceUsd: 50_000 }
const SOL: Token = { chainKey: 'sol', address: '11111111111111111111111111111111', symbol: 'SOL', decimals: 9, priceUsd: 100 }
/** On Arc gas is counted with 18 decimals and paid in USDC, a token with 6. */
const ARC = chainOf('evm', 'arc', 'USDC')
const ARC_USDC: Token = { chainKey: 'arc', address: '0x3600000000000000000000000000000000000000', symbol: 'USDC', decimals: 6, priceUsd: 1 }
const reserve = (from: Token, costUsd: number, adapter: ChainAdapter) => gasReserve(quoteOf(requestOf(from, SOL, 1n), { costUsd }), adapter)

await test('a Bitcoin wallet with many coins keeps what combining them costs, not the fee of a single one', async () => {
  // Quoted for one coin: $0.50, twice that is 2_000 sats. The wallet's own coins cost 70_000 sats to send.
  assert.equal(await reserve(BTC, 0.5, adapterWith(chainOf('bitcoin', 'btc', 'BTC'), 70_000n)), 105_000n)
})

await test('a Solana wallet keeps more than the minimum an account must hold, whatever the tiny quoted fee', async () => {
  assert.equal(await reserve(SOL, 0.0005, adapterWith(chainOf('solana', 'sol', 'SOL'), 3_000_000n)), 4_500_000n)
})

await test('a quoted cost above the chain’s own estimate decides', async () => {
  assert.equal(await reserve(SOL, 1, adapterWith(chainOf('solana', 'sol', 'SOL'), 3_000_000n)), 20_000_000n)
})

await test('gas paid with a token is converted to the token’s own units, rounded up', async () => {
  // 0.0060000000000001 USDC in gas units, half again on top
  assert.equal(await reserve(ARC_USDC, 0.001, adapterWith(ARC, 6_000_000_000_000_100n)), 9_001n)
})

await test('the coin of a chain and the token that is its coin count as gas coins, other tokens do not', () => {
  const eth = chainOf('evm', 'eth', 'ETH')
  const usdc: Token = { ...ARC_USDC, chainKey: 'eth', address: '0xusdc' }
  assert.deepEqual([isGasCoin(ARC_USDC, ARC), isGasCoin(usdc, eth), isGasCoin(SOL, chainOf('solana', 'sol', 'SOL'))], [true, false, true])
})

await test('sending all USDC on Arc leaves enough of it to pay for the transfer', async () => {
  const sent: bigint[] = []
  const provider: BridgeProvider = {
    name: 'fake',
    traits: { nonCustodial: true, needsApiKey: false },
    getQuotes: (request) => Promise.resolve([quoteOf(request, { costUsd: 0.01 })]),
    buildActions: (q) => (sent.push(q.request.amount), Promise.resolve([{ kind: 'evm-tx', chainKey: 'arc', to: '0x1', data: '0x', value: 0n }])),
    getStatus: () => Promise.resolve({ state: 'done' }),
  }
  const plan = newPipeline('main', '0xme', [{ from: ARC_USDC, to: { ...ARC_USDC, chainKey: 'bas' }, amount: 'all', toAddress: '0xme' }])
  const adapter = adapterWith(ARC, 12_000_000_000_000_000n, 5_000_000n)
  const end = await runPipeline(plan, { store: memoryStore(), providers: [provider], settings: defaultSettings, signer: { evm: {} } as never, adapterFor: () => adapter, onEvent: () => undefined })
  // Twice the quoted cent: 0.02 USDC stay behind.
  assert.deepEqual([end.state, sent], ['done', [4_980_000n]])
})
