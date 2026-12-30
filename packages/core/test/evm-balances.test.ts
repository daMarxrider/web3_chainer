// A balance that could not be read is an error, never 0.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeFunctionData, encodeFunctionResult, multicall3Abi, type Hex } from 'viem'
import { bodyText, coin, jsonResponse } from '../../../testing/kit.ts'
import { evmAdapter, type Chain, type FetchFn, type Token } from '../src/index.ts'

const ME = '0x1111111111111111111111111111111111111111'
const chain: Chain = { family: 'evm', key: 'tst', id: 31337, name: 'Test Chain', nativeSymbol: 'ETH', rpcUrls: ['https://only.node'], multicall: '0xcA11bde05977b3631167028862bE2a173976CA11', testnet: true }
/** Enough tokens that viem reads them in several requests. */
const MANY: Token[] = Array.from({ length: 60 }, (_, i) => ({ chainKey: 'tst', address: `0x${String(i + 1).padStart(40, '0')}`, symbol: `T${String(i)}`, decimals: 6 }))

/** A node where every token holds 5, except the ones listed; `answer` can replace whole responses. */
function balances(tokens: Token[], opts: { refusing?: Token[]; answer?: (request: number) => Response | undefined } = {}) {
  let requests = 0
  const refusing = new Set(opts.refusing?.map((t) => t.address))
  const fetchFn: FetchFn = (_, init) => {
    const { id, params } = JSON.parse(bodyText(init)) as { id: number; params: [{ data: Hex }] }
    const replaced = opts.answer?.(requests++)
    if (replaced) return Promise.resolve(replaced)
    const { args } = decodeFunctionData({ abi: multicall3Abi, data: params[0].data })
    const calls = args[0] as readonly { target: string }[]
    const five: Hex = `0x${'5'.padStart(64, '0')}`
    const result: { success: boolean; returnData: Hex }[] = calls.map((c) => (refusing.has(c.target) ? { success: false, returnData: '0x' } : { success: true, returnData: five }))
    return Promise.resolve(jsonResponse({ jsonrpc: '2.0', id, result: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result }) }))
  }
  return evmAdapter(chain, { fetch: fetchFn }).getBalances(ME, tokens)
}

await test('token balances are an error, not 0, when the node refuses the request', async () => {
  await assert.rejects(balances(MANY.slice(0, 1), { answer: () => jsonResponse({ error: 'rate limited' }, 400) }), /^Error: The token balances on Test Chain could not be read: /)
})

await test('one failed request out of several makes the whole read an error, so no token is left out unseen', async () => {
  await assert.rejects(balances(MANY, { answer: (n) => (n === 1 ? jsonResponse({}, 400) : undefined) }), /could not be read/)
})

await test('a node that answers without any data is an error, not a wallet without tokens', async () => {
  await assert.rejects(balances(MANY.slice(0, 1), { answer: () => jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x' }) }), /could not be read/)
})

await test('a token whose own contract refuses the question counts as 0 and does not hide the others', async () => {
  const [first, second, third] = await balances(MANY.slice(0, 3), { refusing: MANY.slice(1, 2) })
  assert.deepEqual([first, second, third], [5n, 0n, 5n])
})

await test('the coin’s balance is still an error when the node fails', async () => {
  await assert.rejects(balances([coin('tst', 'ETH')], { answer: () => jsonResponse({}, 400) }))
})
