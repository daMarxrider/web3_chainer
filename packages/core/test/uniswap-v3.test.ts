import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, erc20Abi, getAddress, parseAbi, type Address, type Hex } from 'viem'
import { DIRECT_V2, DIRECT_V3, geoNotices, v3Provider, type Chain, type EvmTxAction, type Quote, type Token } from '../src/index.ts'
import { dexNode, hopsOf, type FakeNode, type FakePool } from '../../../testing/dexnode.ts'
import { must, ZERO_ADDRESS } from '../../../testing/kit.ts'

const at = (digit: string) => `0x${digit.repeat(40)}`
const [FACTORY, QUOTER, ROUTER, WETH, USDC, WBTC, DAI, ME, YOU] = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(at)
const chain: Chain = { family: 'evm', key: 'eth', id: 1, name: 'Ethereum', nativeSymbol: 'ETH', nativePriceUsd: 2000, rpcUrls: ['https://node.test'], testnet: false }
const EXCHANGE = {
  name: 'uniswap',
  tool: 'uniswap-v3',
  chains: [{ id: 1, factory: FACTORY, quoter: QUOTER, router: ROUTER, wrapped: { address: WETH, symbol: 'WETH' }, fees: [500, 3000], via: [{ address: USDC, symbol: 'USDC' }, { address: DAI, symbol: 'DAI' }] }],
}
const token = (address: string, symbol: string, priceUsd?: number): Token => ({ chainKey: 'eth', address, symbol, decimals: 18, priceUsd })
const ETH = token(ZERO_ADDRESS, 'ETH', 2000)
const weth = token(WETH, 'WETH', 2000)
const wbtc = token(WBTC, 'WBTC', 60_000)
const UNIT = 10n ** 18n

const pool = (a: string, b: string, rate: number, over: Partial<FakePool> = {}): FakePool => ({ a, b, rate, fee: 500, liquidity: 100n, ...over })
const node = (pools: FakePool[], over: Partial<FakeNode> = {}) => dexNode({ factory: FACTORY, wrapped: WETH, router: ROUTER, quoter: QUOTER, pools, ...over })
const provider = (n: ReturnType<typeof node>, avoidTokens: string[] = [], chains = [chain]) => v3Provider(EXCHANGE, n.fetchFn, chains, { rpc: {}, avoidTokens })
const ask = (n: ReturnType<typeof node>, from: Token, to: Token, avoid?: string[]) => provider(n, avoid).getQuotes({ from, to, amount: UNIT, fromAddress: ME, toAddress: YOU, slippage: 0.01 }, 'cheapest')
const one = async (quotes: Promise<Quote[]>) => must((await quotes)[0], 'a quote')
const pathOf = (q: Quote) => hopsOf((q.raw as { path: Hex }).path).map((h) => `${h.from}/${String(h.fee)}/${h.to}`)
const actionOf = async (q: Quote) => (await provider(node([])).buildActions(q))[0] as EvmTxAction

const routerAbi = parseAbi([
  'struct ExactInputParams { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }',
  'function exactInput(ExactInputParams params) payable returns (uint256)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])',
])
function callsOf(action: EvmTxAction) {
  const [deadline, calls] = decodeFunctionData({ abi: routerAbi, data: action.data as Hex }).args as unknown as [bigint, Hex[]]
  return { deadline, calls: calls.map((data) => decodeFunctionData({ abi: routerAbi, data })) }
}

await test('the pool that delivers most is chosen, not the cheapest fee tier', async () => {
  const q = await one(ask(node([pool(WBTC, WETH, 29), pool(WBTC, WETH, 30, { fee: 3000 })]), wbtc, weth))
  assert.deepEqual(pathOf(q), [`${WBTC}/3000/${WETH}`])
  assert.ok(q.toAmount > 29n * UNIT && q.toAmount < 30n * UNIT)
  assert.deepEqual([q.provider, q.tool, q.viaSymbols], ['uniswap', 'uniswap-v3', []])
})

await test('a path through another token is used when it delivers more, and names that token', async () => {
  const q = await one(ask(node([pool(WBTC, WETH, 25), pool(WBTC, USDC, 60_000), pool(WETH, USDC, 2000)]), wbtc, weth))
  assert.deepEqual(pathOf(q), [`${WBTC}/500/${USDC}`, `${USDC}/500/${WETH}`])
  assert.deepEqual(q.viaSymbols, ['USDC'])
})

await test('a token to avoid is not gone through, and the next best path is offered instead', async () => {
  const pools = [pool(WBTC, WETH, 28), pool(WBTC, USDC, 60_000), pool(WETH, USDC, 2000)]
  for (const avoid of ['usdc', `eth:${USDC}`]) assert.deepEqual(pathOf(await one(ask(node(pools), wbtc, weth, [avoid]))), [`${WBTC}/500/${WETH}`])
})

await test('pools without liquidity are not asked for a price', async () => {
  const n = node([pool(WBTC, WETH, 30, { liquidity: 0n })])
  assert.deepEqual([await ask(n, wbtc, weth), n.quoted], [[], []])
})

await test('the worst case is the slippage below the quote, and the gas of the approval counts for tokens only', async () => {
  const n = node([pool(WBTC, WETH, 30)])
  const sell = await one(ask(n, wbtc, ETH))
  assert.equal(sell.toAmountMin, (sell.toAmount * 99n) / 100n)
  const buy = await one(ask(n, ETH, wbtc))
  // 100 000 for the pools, 80 000 for the transaction, 55 000 for an approval; 1 gwei, $2000 per ETH.
  assert.deepEqual([sell.costUsd.toFixed(3), buy.costUsd.toFixed(3)], ['0.470', '0.360'])
})

await test('a swap to the chain\'s own coin unwraps it for the recipient, both steps with the minimum', async () => {
  const q = await one(ask(node([pool(WBTC, WETH, 30)]), wbtc, ETH))
  const action = await actionOf(q)
  const { calls, deadline } = callsOf(action)
  const [swap, unwrap] = calls
  assert.deepEqual([swap.functionName, unwrap.functionName, calls.length], ['exactInput', 'unwrapWETH9', 2])
  assert.deepEqual(swap.args, [{ path: (q.raw as { path: Hex }).path, recipient: '0x0000000000000000000000000000000000000002', amountIn: UNIT, amountOutMinimum: q.toAmountMin }])
  assert.deepEqual(unwrap.args, [q.toAmountMin, YOU])
  assert.deepEqual([action.to, action.value, action.approval], [ROUTER, 0n, { token: WBTC, spender: ROUTER, amount: UNIT }])
  const left = Number(deadline) - Date.now() / 1000
  assert.ok(left > 1700 && left <= 1801, `valid for ${String(left)} s`)
})

await test('a swap from the chain\'s own coin sends it along and approves nothing', async () => {
  const q = await one(ask(node([pool(WBTC, WETH, 30)]), ETH, wbtc))
  const action = await actionOf(q)
  const { calls } = callsOf(action)
  assert.deepEqual([action.value, action.approval, calls.length], [UNIT, undefined, 1])
  assert.equal((calls[0].args[0] as { recipient: string }).recipient, YOU)
})

await test('a recipient the router would read as itself or the sender is refused', async () => {
  const q = await one(ask(node([pool(WBTC, WETH, 30)]), wbtc, weth))
  for (const toAddress of [ZERO_ADDRESS, `0x${'0'.repeat(39)}1`, `0x${'0'.repeat(39)}2`, 'bc1qxyz']) {
    await assert.rejects(async () => provider(node([])).buildActions({ ...q, request: { ...q.request, toAddress } }), /recipient of the swap/)
  }
})

await test('nothing is offered for another chain, the coin into its own wrapped form, or a chain without the exchange', async () => {
  const n = node([pool(WBTC, WETH, 30)])
  assert.deepEqual(await ask(n, wbtc, { ...weth, chainKey: 'bas' }), [])
  assert.deepEqual(await ask(n, ETH, weth), [])
  const other = provider(n, [], [{ ...chain, id: 5 }])
  assert.deepEqual(await other.getQuotes({ from: wbtc, to: weth, amount: UNIT, fromAddress: ME, toAddress: ME, slippage: 0.01 }, 'cheapest'), [])
})

await test('a router or quoter that is not the expected contract stops the quote', async () => {
  const pools = [pool(WBTC, WETH, 30)]
  for (const wrong of [{ router: at('b') }, { quoter: at('b') }, { factory: at('b') }, { wrapped: at('b') }]) await assert.rejects(ask(node(pools, wrong), wbtc, weth), /is not the expected one/)
})

await test('a node that does not answer is an error, not "no pool"', async () => {
  await assert.rejects(ask(node([pool(WBTC, WETH, 30)], { down: 'over capacity' }), wbtc, weth), /over capacity/)
})

await test('an amount far too large for the pools is refused with the share that would be lost', async () => {
  await assert.rejects(ask(node([pool(WBTC, WETH, 15)]), wbtc, weth), /about 50 % of its value would be lost/)
})

await test('an unknown gas cost stops the quote on a real chain and is ignored for test coins', async () => {
  const n = node([pool(WBTC, WETH, 30)])
  const request = { from: wbtc, to: weth, amount: UNIT, fromAddress: ME, toAddress: ME, slippage: 0.01 }
  const unpriced = { ...chain, nativePriceUsd: undefined }
  await assert.rejects(provider(n, [], [unpriced]).getQuotes(request, 'cheapest'), /gas cost on Ethereum is unknown/)
  assert.equal((await one(provider(n, [], [{ ...unpriced, testnet: true }]).getQuotes(request, 'cheapest'))).costUsd, 0)
})

await test('where the coin is itself a token it is approved and swapped like one; without either it is not offered', async () => {
  const n = node([pool(WBTC, WETH, 30)])
  const { wrapped, ...plain } = EXCHANGE.chains[0]
  const on = (dex: object) => v3Provider({ ...EXCHANGE, chains: [{ ...plain, ...dex }] }, n.fetchFn, [chain], { rpc: {}, avoidTokens: [] })
  const request = { from: ETH, to: wbtc, amount: UNIT, fromAddress: ME, toAddress: YOU, slippage: 0.01 }
  const coin = on({ coinIsToken: wrapped.address })
  const [buy] = (await coin.buildActions(await one(coin.getQuotes(request, 'cheapest')))) as EvmTxAction[]
  assert.deepEqual([buy.value, buy.approval], [0n, { token: WETH, spender: ROUTER, amount: UNIT }])
  const back = await one(coin.getQuotes({ ...request, from: wbtc, to: ETH }, 'cheapest'))
  const { calls } = callsOf(((await coin.buildActions(back)) as EvmTxAction[])[0])
  assert.deepEqual([calls.length, back.statusRef.token], [1, WETH])
  assert.deepEqual(await on({}).getQuotes(request, 'cheapest'), [])
})

await test('the address table is complete: checksummed addresses, one entry per chain', () => {
  const exchanges = [...DIRECT_V3, ...DIRECT_V2]
  assert.equal(new Set(exchanges.map((x) => x.name)).size, exchanges.length)
  for (const { chains: listed } of exchanges) {
    assert.equal(new Set(listed.map((c) => c.id)).size, listed.length)
    const addresses = JSON.stringify(listed).match(/0x[0-9a-fA-F]{40}/g) ?? []
    assert.deepEqual(addresses.filter((a) => getAddress(a) !== a), [])
  }
})

await test('SparkDEX asks for the location, as its terms name the exchange itself; Uniswap does not', () => {
  const quoted = (provider: string) => ({ provider, tool: must(DIRECT_V3.find((x) => x.name === provider), provider).tool })
  assert.deepEqual(geoNotices([quoted('sparkdex'), quoted('uniswap')]).map((n) => n.name), ['SparkDEX'])
})

// ---- exchanges built like Uniswap, with contracts that differ a little ----

const oldRouterAbi = parseAbi([
  'struct ExactInputParams { bytes path; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; }',
  'function exactInput(ExactInputParams params) payable returns (uint256)',
  'function unwrapWMNT(uint256 amountMinimum, address recipient) payable',
  'function multicall(bytes[] data) payable returns (bytes[])',
])

await test('a router that takes the deadline with the swap gets it there, keeps the coin under the zero address and unwraps by its own name', async () => {
  const variant = { ...EXCHANGE, chains: [{ ...EXCHANGE.chains[0], deadlineInSwap: true, wrappedName: 'WMNT' as const }] }
  const p = v3Provider(variant, node([pool(WBTC, WETH, 30)]).fetchFn, [chain], { rpc: {}, avoidTokens: [] })
  const q = await one(p.getQuotes({ from: wbtc, to: ETH, amount: UNIT, fromAddress: ME, toAddress: YOU, slippage: 0.01 }, 'cheapest'))
  const [{ data }] = (await p.buildActions(q)) as EvmTxAction[]
  const [inner] = decodeFunctionData({ abi: oldRouterAbi, data: data as Hex }).args as unknown as [Hex[]]
  const [swap, unwrap] = inner.map((d) => decodeFunctionData({ abi: oldRouterAbi, data: d }))
  const params = swap.args[0] as { recipient: string; deadline: bigint; amountOutMinimum: bigint }
  assert.deepEqual([params.recipient, params.amountOutMinimum, params.deadline > BigInt(Math.floor(Date.now() / 1000))], [ZERO_ADDRESS, q.toAmountMin, true])
  assert.deepEqual([unwrap.functionName, unwrap.args], ['unwrapWMNT', [q.toAmountMin, YOU]])
})

await test('Aero is asked pool by pool, by tick spacing, and offers direct pools only', async () => {
  const aero = { ...EXCHANGE, chains: [{ ...EXCHANGE.chains[0], fees: [100], quoterKind: 'aero' as const, deadlineInSwap: true }] }
  const quotes = (pools: FakePool[]) => v3Provider(aero, node(pools).fetchFn, [chain], { rpc: {}, avoidTokens: [] }).getQuotes({ from: wbtc, to: weth, amount: UNIT, fromAddress: ME, toAddress: YOU, slippage: 0.01 }, 'cheapest')
  assert.deepEqual(pathOf(await one(quotes([pool(WBTC, WETH, 30, { fee: 100 })]))), [`${WBTC}/100/${WETH}`])
  assert.deepEqual(await quotes([pool(WBTC, USDC, 60_000, { fee: 100 }), pool(WETH, USDC, 2000, { fee: 100 })]), [])
})

// ---- status ----

const wethAbi = parseAbi(['event Withdrawal(address indexed src, uint256 wad)'])
const amountData = (n: bigint) => encodeAbiParameters([{ type: 'uint256' }], [n])
const base = { transactionHash: `0x${'ab'.repeat(32)}`, blockNumber: '0x1', blockHash: `0x${'22'.repeat(32)}`, logIndex: '0x0', transactionIndex: '0x0', removed: false }
const transfer = (address: string, to: string, n: bigint) => ({ ...base, address, topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: QUOTER as Address, to: to as Address } }), data: amountData(n) })
const withdrawal = (src: string, n: bigint) => ({ ...base, address: WETH, topics: encodeEventTopics({ abi: wethAbi, eventName: 'Withdrawal', args: { src: src as Address } }), data: amountData(n) })
const receipt = (status: string, logs: unknown[]) => ({ ...base, status, logs, gasUsed: '0x1', cumulativeGasUsed: '0x1', effectiveGasPrice: '0x1', logsBloom: '0x', from: ME, to: ROUTER, contractAddress: null, type: '0x2' })
async function statusAfter(to: Token, mined: unknown) {
  const q = await one(ask(node([pool(WBTC, WETH, 30)]), wbtc, to))
  return provider(node([], { receipt: mined })).getStatus(base.transactionHash, q.statusRef)
}

await test('the amount received is what the receipt says reached the recipient', async () => {
  const s = await statusAfter(weth, receipt('0x1', [transfer(WBTC, YOU, 7n), transfer(WETH, ROUTER, 8n), transfer(WETH, YOU, 9n)]))
  assert.deepEqual([s.state, s.receivedAmount, s.destTxId], ['done', 9n, base.transactionHash])
})

await test('for the chain\'s own coin it is what the router unwrapped', async () => {
  const s = await statusAfter(ETH, receipt('0x1', [transfer(WETH, ROUTER, 8n), withdrawal(QUOTER, 5n), withdrawal(ROUTER, 8n)]))
  assert.deepEqual([s.state, s.receivedAmount], ['done', 8n])
})

await test('a reverted swap failed; one without a receipt, or with a silent node, is still pending', async () => {
  assert.equal((await statusAfter(weth, receipt('0x0', []))).state, 'failed')
  assert.deepEqual(await statusAfter(weth, undefined), { state: 'pending', detail: 'Waiting for the swap to be mined' })
  const q = await one(ask(node([pool(WBTC, WETH, 30)]), wbtc, weth))
  const s = await provider(node([], { down: 'over capacity' })).getStatus(base.transactionHash, q.statusRef)
  assert.equal(s.state, 'pending')
  assert.match(must(s.detail, 'a reason'), /over capacity/)
})
