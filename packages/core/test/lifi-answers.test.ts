// Transactions LI.FI really built (2 January 2027), for well-known public addresses; nothing was signed or sent.
// Shortened to the fields the app reads; program code is left out of the Solana node's answers.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { bodyText, jsonResponse, must, urlOf } from '../../../testing/kit.ts'
import { lifiChains, lifiProvider, normalizeLifiStep, type FetchFn, type LifiStep } from '../src/index.ts'

interface Answer {
  name: string
  step: LifiStep
  /** What the Solana node answered; the transaction itself is left out of the parameters. */
  node?: { method: string; params: unknown[]; result: unknown }[]
}
const read = (file: string) => JSON.parse(readFileSync(new URL(`../../../testing/bridges/${file}`, import.meta.url), 'utf8')) as unknown
const ANSWERS = read('lifi-answers.json') as Answer[]
const listed = (read('snapshot.json') as { exchanges: { url: string; answer: unknown }[] }).exchanges.find((e) => e.url.includes('/v1/chains'))
const LISTED = await lifiChains(() => Promise.resolve(jsonResponse(listed?.answer)))
// Not in the shortened chain list; LI.FI names the same contract there as on Base.
const CHAINS = [...LISTED, { ...must(LISTED.find((c) => c.key === 'bas'), 'Base'), key: 'bsc', id: 56, name: 'BSC', nativeSymbol: 'BNB' }]

const answer = (name: string) => structuredClone(must(ANSWERS.find((a) => a.name === name), name))

/** Builds the transaction of a quote like `quoted` when LI.FI answers with `step`. */
function build({ step, node = [] }: Answer, quoted = structuredClone(step)) {
  const { action } = quoted
  const keyOf = (id: number) => must(CHAINS.find((c) => c.id === id), `chain ${String(id)}`).key
  const side = (t: LifiStep['action']['fromToken']) => ({ chainKey: keyOf(t.chainId), address: t.address, symbol: t.symbol, decimals: t.decimals })
  const request = { from: side(action.fromToken), to: side(action.toToken), amount: BigInt(must(action.fromAmount, 'an amount')), fromAddress: must(action.fromAddress, 'a sender'), toAddress: must(action.toAddress, 'a recipient'), slippage: 0.005 }
  const fetchFn: FetchFn = (input, init) => {
    if (urlOf(input).host === 'li.quest') return Promise.resolve(jsonResponse(step))
    const { id, method, params } = JSON.parse(bodyText(init)) as { id: number; method: string; params: unknown[] }
    const asked = JSON.stringify(method === 'simulateTransaction' ? params.slice(1) : params)
    const known = must(node.find((n) => n.method === method && JSON.stringify(n.params) === asked), `an answer to ${method}`)
    return Promise.resolve(jsonResponse({ jsonrpc: '2.0', id, result: known.result }))
  }
  return lifiProvider(fetchFn, CHAINS, { lifi: { allowBridges: [], denyBridges: [] } }).buildActions({ ...normalizeLifiStep(quoted, request), confirmedMin: BigInt(quoted.estimate.toAmountMin) })
}

/** Symbiosis with a swap on arrival: the money goes to a contract that is to pass it on, and the recipient is nowhere in the data. */
const NOT_PROVABLE = 'arbUSDC-basUSDC-symbiosis'

for (const { name } of ANSWERS.filter((a) => a.name !== NOT_PROVABLE)) {
  await test(`a good transaction passes: ${name}`, async () => {
    assert.equal((await build(answer(name))).length, 1)
  })
}

await test('a transaction that pays a contract and never names the recipient is refused', async () => {
  const { step } = answer(NOT_PROVABLE)
  assert.equal(step.transactionRequest?.data.toLowerCase().includes(must(step.action.toAddress, 'a recipient').slice(2).toLowerCase()), false)
  await assert.rejects(build(answer(NOT_PROVABLE)), /it pays 0x10383060ACC4657965a7215188c6D6276359bB6A, not the recipient/)
})

// ---- LI.FI's intents: an order on one chain or between two ----

/** Puts another 32-byte word into the data of the recorded order. */
function withWord(a: Answer, n: number, hex: string): Answer {
  const tx = must(a.step.transactionRequest, 'a transaction')
  const at = 10 + n * 64
  tx.data = tx.data.slice(0, at) + hex.padStart(64, '0') + tx.data.slice(at + 64)
  return a
}
const STRANGER = '99'.repeat(20)
const ONE_CHAIN = 'basUSDC-basCOIN-lifiIntentsDex'
const ORDERS: [string, number, string, RegExp][] = [
  ['names another recipient', 33, STRANGER, /pays another recipient/],
  ['sends refunds to somebody else', 34, STRANGER, /what comes back goes to 0x9{40}/],
  ['delivers another token', 41, STRANGER, /delivers another token/],
  ['lets less arrive', 42, '1', /lets 0 units arrive; at least 128828127886500000 were agreed/],
  ['is for another chain', 10, '1', /goes to the chain 1, not to Base/],
  ['says it swaps once more', 12, '1', /swaps once more after the order/],
  ['takes more than the amount', 22, 'bebc201', /takes 200000001 units of the token; 200000000 were agreed/],
]
for (const [what, word, hex, why] of ORDERS) {
  await test(`an order on one chain that ${what} is refused`, async () => {
    await assert.rejects(build(withWord(answer(ONE_CHAIN), word, hex)), why)
  })
}

await test('an order between two chains is held to recipient, token and amount as well', async () => {
  const order = () => answer('bscUSDT-arbUSDC-lifiIntents')
  await assert.rejects(build(withWord(order(), 33, STRANGER)), /pays another recipient/)
  await assert.rejects(build(withWord(order(), 41, STRANGER)), /delivers another token/)
  await assert.rejects(build(withWord(order(), 42, '1')), /units arrive; at least 199256610 were agreed/)
})

// ---- Solana, with the node's real answers ----

await test('the real test run on Solana is refused when less was agreed to leave or more to arrive', async () => {
  const swap = answer('solCOIN-solUSDC-okx')
  const more = structuredClone(swap.step)
  more.estimate.toAmountMin = String(BigInt(more.estimate.toAmount) * 2n)
  await assert.rejects(build({ ...swap, step: more }), /units arrive at the recipient; at least/)
  const send = answer('solUSDC-arbUSDC-near')
  send.step.action.fromAmount = '199999999'
  await assert.rejects(build(send), /200000000 units of the token EPj.* leave the wallet; 199999999 were agreed/)
})
