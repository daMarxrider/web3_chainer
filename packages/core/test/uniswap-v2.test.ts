import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeFunctionData, parseAbi, type Hex } from 'viem'
import { v2Provider, type Chain, type EvmTxAction, type Quote, type Token, type V2Chain } from '../src/index.ts'
import { dexNode, type FakeNode, type FakePool } from '../../../testing/dexnode.ts'
import { must, ZERO_ADDRESS } from '../../../testing/kit.ts'

const at = (digit: string) => `0x${digit.repeat(40)}`
const [FACTORY, ROUTER, WRAPPED, USDC, WBTC, ME, YOU] = ['1', '3', '4', '5', '6', '8', '9'].map(at)
const chain: Chain = { family: 'evm', key: 'ava', id: 43114, name: 'Avalanche', nativeSymbol: 'AVAX', nativePriceUsd: 2000, rpcUrls: ['https://node.test'], testnet: false }
const DEX: V2Chain = { id: 43114, factory: FACTORY, router: ROUTER, wrapped: { address: WRAPPED, symbol: 'WAVAX' }, coin: 'AVAX', via: [{ address: USDC, symbol: 'USDC' }] }
const token = (address: string, symbol: string, priceUsd: number): Token => ({ chainKey: 'ava', address, symbol, decimals: 18, priceUsd })
const AVAX = token(ZERO_ADDRESS, 'AVAX', 2000)
const usdc = token(USDC, 'USDC', 1)
const wbtc = token(WBTC, 'WBTC', 60_000)
const UNIT = 10n ** 18n

const pool = (a: string, b: string, rate: number): FakePool => ({ a, b, rate, fee: 3000, liquidity: 1n })
const POOLS = [pool(WBTC, WRAPPED, 30), pool(WBTC, USDC, 50_000), pool(WRAPPED, USDC, 2000)]
const provider = (over: Partial<FakeNode> = {}, avoidTokens: string[] = [], dex: Partial<V2Chain> = {}) => {
  const { fetchFn } = dexNode({ factory: FACTORY, wrapped: WRAPPED, router: ROUTER, quoter: ROUTER, pools: POOLS, ...over })
  return v2Provider({ name: 'lfj', tool: 'lfj-v1', chains: [{ ...DEX, ...dex }] }, fetchFn, [chain], { rpc: {}, avoidTokens })
}
const ask = (p: ReturnType<typeof provider>, from: Token, to: Token) => p.getQuotes({ from, to, amount: UNIT, fromAddress: ME, toAddress: YOU, slippage: 0.01 }, 'cheapest')
const one = async (quotes: Promise<Quote[]>) => must((await quotes)[0], 'a quote')

const routerAbi = parseAbi([
  'function swapExactTokensForTokens(uint256, uint256, address[], address, uint256)',
  'function swapExactAVAXForTokens(uint256, address[], address, uint256) payable',
  'function swapExactTokensForAVAX(uint256, uint256, address[], address, uint256)',
])
async function sent(q: Quote) {
  const [action] = (await provider().buildActions(q)) as EvmTxAction[]
  const { functionName, args } = decodeFunctionData({ abi: routerAbi, data: action.data as Hex })
  const minutesLeft = (Number(args.at(-1)) - Date.now() / 1000) / 60
  return { action, functionName, args: args.slice(0, -1), inTime: minutesLeft > 28 && minutesLeft <= 31 }
}

await test('the path that delivers most is chosen and names the token it goes through', async () => {
  const q = await one(ask(provider(), wbtc, usdc))
  assert.deepEqual([(q.raw as { path: string[] }).path, q.viaSymbols], [[WBTC, WRAPPED, USDC], ['WAVAX']])
  const direct = await one(ask(provider({}, ['WAVAX']), wbtc, usdc))
  assert.deepEqual([(direct.raw as { path: string[] }).path, direct.viaSymbols], [[WBTC, USDC], []])
})

await test('selling a token for the coin approves the exact amount and uses the router’s name for the coin', async () => {
  const q = await one(ask(provider(), wbtc, AVAX))
  const { action, functionName, args, inTime } = await sent(q)
  assert.deepEqual([functionName, args, inTime], ['swapExactTokensForAVAX', [UNIT, q.toAmountMin, [WBTC, WRAPPED], YOU], true])
  assert.deepEqual([action.to, action.value, action.approval], [ROUTER, 0n, { token: WBTC, spender: ROUTER, amount: UNIT }])
  assert.equal(q.toAmountMin, (q.toAmount * 99n) / 100n)
})

await test('buying with the coin sends it along and approves nothing', async () => {
  const q = await one(ask(provider(), AVAX, usdc))
  const { action, functionName, args } = await sent(q)
  assert.deepEqual([functionName, args, action.value, action.approval], ['swapExactAVAXForTokens', [q.toAmountMin, [WRAPPED, USDC], YOU], UNIT, undefined])
})

await test('token to token uses neither', async () => {
  const q = await one(ask(provider(), wbtc, usdc))
  const { functionName, args } = await sent(q)
  assert.deepEqual([functionName, args], ['swapExactTokensForTokens', [UNIT, q.toAmountMin, [WBTC, WRAPPED, USDC], YOU]])
})

await test('a router that is not the expected contract stops the quote; a pair without a pool gives none', async () => {
  for (const wrong of [{ router: at('b'), quoter: at('b') }, { factory: at('b') }, { wrapped: at('b') }]) await assert.rejects(ask(provider(wrong), wbtc, AVAX), /is not the expected one/)
  assert.deepEqual(await ask(provider({ pools: [] }), wbtc, AVAX), [])
})

await test('a node that does not answer is an error, not "no pool"', async () => {
  await assert.rejects(ask(provider({ down: 'over capacity' }), wbtc, AVAX), /over capacity/)
})
