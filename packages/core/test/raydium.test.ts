// Direct swaps through Raydium: what is offered, at which cost, and how the result is read.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mnemonicToSeedSync } from '@scure/bip39'
import { mnemonicToAccount } from 'viem/accounts'
import { geoAllowed, geoNotices, solanaAdapter, type Quote, type TransferStatus } from '../src/index.ts'
import { RAYDIUM_ROUTER, WSOL } from '../src/providers/raydium-check.ts'
import { bodyText, jsonResponse, must, urlOf } from '../../../testing/kit.ts'
import { bytes, MY_USDC, raydiumWorld, SOL_COIN, SOLANA, solToUsdc, STRANGER, USDC, usdcToSol, USDC_TOKEN, USDT, u64, WALLET, type Swap } from '../../../testing/raydium.ts'
import { tokenAccountOf } from '../../../testing/solananode.ts'

type Over = Parameters<typeof raydiumWorld>[1]
const quoted = async (swap: Swap, over?: Over): Promise<Quote> => must((await raydiumWorld(swap, over).quotes())[0], 'a quote')
/** The same swap with a different answer from the server. */
const withRoute = (change: Record<string, unknown>, swap = solToUsdc()): Swap => ({ ...swap, route: { ...swap.route, ...change } })

await test('a quote asks for exactly the swap and shows what arrives, the minimum and the route', async () => {
  const world = raydiumWorld(solToUsdc())
  const [q] = await world.quotes()
  assert.equal(world.sent[0].url.href, `https://transaction-v1.raydium.io/compute/swap-base-in?inputMint=${WSOL}&outputMint=${USDC}&amount=1000000000&slippageBps=50&txVersion=V0`)
  assert.deepEqual([q.provider, q.toAmount, q.toAmountMin, q.toAmountUsd, q.viaSymbols], ['raydium', 100_000_000n, 99_500_000n, 100, ['USDT']])
})

await test('the cost is the network fee plus the deposit for each token account that is missing', async () => {
  const [fee, deposit] = [0.0105, 0.21]
  // USDT and USDC accounts are missing.
  assert.equal((await quoted(solToUsdc())).costUsd.toFixed(4), (fee + 2 * deposit).toFixed(4))
  const swap = solToUsdc()
  swap.node.accounts[MY_USDC] = tokenAccountOf({ mint: USDC, owner: WALLET, amount: 0n })
  assert.equal((await quoted(swap)).costUsd.toFixed(4), (fee + deposit).toFixed(4))
  // The wrapped SOL account is closed again and costs nothing.
  assert.equal((await quoted(usdcToSol())).costUsd.toFixed(4), fee.toFixed(4))
})

await test('without a price for SOL the fee is unknown, so there is no quote', async () => {
  await assert.rejects(raydiumWorld(solToUsdc(), { chain: { nativePriceUsd: undefined } }).quotes(), /network fee on Solana is unknown/)
})

await test('nothing is offered to another recipient, on another chain, on a test network or for the same token', async () => {
  const base = solToUsdc()
  const changes: Partial<Swap['request']>[] = [{ toAddress: STRANGER }, { to: { ...USDC_TOKEN, chainKey: 'eth' } }, { amount: 0n }, { to: { ...SOL_COIN, address: WSOL, symbol: 'WSOL' } }]
  for (const change of changes) {
    const world = raydiumWorld({ ...base, request: { ...base.request, ...change } })
    assert.deepEqual([await world.quotes(), world.sent.length], [[], 0])
  }
  assert.deepEqual(await raydiumWorld(base, { chain: { testnet: true } }).quotes(), [])
})

await test('a route through a token on the avoid list is not offered, by name or by address', async () => {
  for (const avoided of ['usdt', `sol:${USDT}`]) assert.deepEqual(await raydiumWorld(solToUsdc(), { avoidTokens: [avoided] }).quotes(), [])
})

await test('a quote for something else than asked is refused', async () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ inputAmount: '1000000001' }, /another swap/],
    [{ outputMint: USDT }, /another swap/],
    [{ swapType: 'BaseOut' }, /another swap/],
    [{ slippageBps: 500 }, /another swap/],
    [{ otherAmountThreshold: '99499999' }, /lower minimum/],
    [{ referrerAmount: '1' }, /pays a referrer/],
    [{ routePlan: [] }, /does not lead/],
    [{ routePlan: [{ inputMint: USDT, outputMint: USDC }] }, /does not lead/],
  ]
  for (const [change, reason] of cases) await assert.rejects(quoted(withRoute(change)), reason)
})

await test('a pool too thin for the amount is refused, by the token prices or by the price impact', async () => {
  await assert.rejects(quoted(withRoute({ outputAmount: '70000000', otherAmountThreshold: '69650000' })), /about 30 % of its value would be lost/)
  const unpriced = solToUsdc()
  unpriced.request.to = { ...USDC_TOKEN, priceUsd: undefined }
  assert.equal((await quoted(unpriced)).toAmountUsd, undefined)
  await assert.rejects(quoted(withRoute({ priceImpactPct: 60_482 }, unpriced)), /about 100 % of its value/)
  await assert.rejects(quoted(withRoute({ priceImpactPct: undefined }, unpriced)), /too small/)
})

await test('no route is no quote; any other answer is shown', async () => {
  assert.deepEqual(await raydiumWorld(solToUsdc(), { quote: { success: false, msg: 'ROUTE_NOT_FOUND' } }).quotes(), [])
  await assert.rejects(quoted(solToUsdc(), { quote: { success: false, msg: 'REQ_POOL_NOT_OPEN' } }), /REQ_POOL_NOT_OPEN/)
})

await test('the swap is built for the wallet, from its own token account, and what comes back is what gets signed', async () => {
  const world = raydiumWorld(usdcToSol())
  const [q] = await world.quotes()
  const [action] = await world.provider.buildActions(q)
  const asked = JSON.parse(must(world.sent.find((s) => s.url.pathname === '/transaction/swap-base-in'), 'a build request').body) as Record<string, unknown>
  assert.deepEqual([asked.wallet, asked.inputAccount, asked.wrapSol, asked.unwrapSol, asked.swapResponse], [WALLET, MY_USDC, false, true, q.raw])
  assert.deepEqual(action, { kind: 'solana-tx', chainKey: 'sol', transaction: world.transaction() })
})

await test('a build that fails or needs several transactions is refused', async () => {
  const build = async (built: unknown) => {
    const world = raydiumWorld(usdcToSol(), { built })
    const [q] = await world.quotes()
    return world.provider.buildActions(q)
  }
  await assert.rejects(build({ success: false, msg: 'REQ_OWNER_ACCOUNT_ERROR' }), new RegExp(`REQ_OWNER_ACCOUNT_ERROR.*main account for USDC \\(${MY_USDC}\\)`))
  await assert.rejects(build({ success: true, data: [{ transaction: 'a' }, { transaction: 'b' }] }), /wants 2 transactions/)
})

await test('a quote whose recipient was changed afterwards is not built', async () => {
  const world = raydiumWorld(usdcToSol())
  const [q] = await world.quotes()
  await assert.rejects(world.provider.buildActions({ ...q, request: { ...q.request, toAddress: STRANGER } }), /only be paid out to the wallet that sends it/)
})

// ---- a confirmed minimum above the fresh quote's ----

/**
 * Raydium's server with a price that moves: `outputs` is what it offers at each question, the last one for all
 * further ones. It builds each transaction from the quote it is given, as the real one does.
 */
function movingPrice(outputs: bigint[], middle = USDT) {
  const swap = solToUsdc()
  let asked = 0
  const answer = (url: URL) => {
    const output = must(outputs[Math.min(asked++, outputs.length - 1)], 'an output')
    const bps = Number(url.searchParams.get('slippageBps'))
    const plan = asked === 1 ? swap.route.routePlan : [{ inputMint: WSOL, outputMint: middle }, { inputMint: middle, outputMint: USDC }]
    return { id: 'q', success: true, data: { ...swap.route, routePlan: plan, outputAmount: String(output), otherAmountThreshold: String((output * BigInt(10_000 - bps)) / 10_000n), slippageBps: bps } }
  }
  const build = (body: string) => {
    const { swapResponse } = JSON.parse(body) as { swapResponse: { data: { otherAmountThreshold: string } } }
    const step = must(swap.steps.find((s) => s.program === RAYDIUM_ROUTER), 'the swap')
    step.data = bytes(0, u64(1_000_000_000n), u64(BigInt(swapResponse.data.otherAmountThreshold)))
    return { success: true, data: [{ transaction: world.transaction() }] }
  }
  const world: ReturnType<typeof raydiumWorld> = raydiumWorld(swap, { quote: answer, built: build, avoidTokens: ['RAY'] })
  /** Builds the swap with the minimum the user confirmed, and gives the minimum the transaction carries. */
  const confirmed = async (minimum: bigint) => {
    const [q] = await world.quotes()
    await world.provider.buildActions({ ...q, toAmountMin: minimum, confirmedMin: minimum })
    const { data } = must(swap.steps.find((s) => s.program === RAYDIUM_ROUTER), 'the swap')
    return new DataView(data.buffer).getBigUint64(9, true)
  }
  const slippages = () => world.sent.filter((s) => s.url.pathname.startsWith('/compute/')).map((s) => s.url.searchParams.get('slippageBps'))
  return { confirmed, slippages }
}

await test('a small fall of the price does not stop a swap: it is asked for again with the confirmed minimum', async () => {
  for (const minimum of [99_500_001n, 99_700_000n, 99_899_999n]) {
    const price = movingPrice([100_000_000n])
    const carried = await price.confirmed(minimum)
    assert.ok(carried >= minimum, `${String(carried)} is less than ${String(minimum)}`)
    assert.equal(price.slippages().length, 2)
  }
})

await test('a minimum the fresh quote keeps already is not asked for again', async () => {
  const price = movingPrice([100_000_000n])
  assert.equal(await price.confirmed(99_500_000n), 99_500_000n)
  assert.deepEqual(price.slippages(), ['50'])
})

await test('a price that falls again in between is followed, as long as it reaches the confirmed minimum', async () => {
  const price = movingPrice([100_000_000n, 99_850_000n, 99_850_000n])
  assert.ok((await price.confirmed(99_800_000n)) >= 99_800_000n)
  assert.deepEqual(price.slippages(), ['50', '20', '5'])
})

await test('a price below the confirmed minimum, or one that keeps falling, signs nothing', async () => {
  await assert.rejects(movingPrice([100_000_000n, 99_700_000n]).confirmed(99_800_000n), /price fell below the confirmed minimum; nothing was signed/)
  await assert.rejects(movingPrice([100_000_000n, 99_950_000n, 99_900_000n, 99_850_000n]).confirmed(99_800_000n), /keeps falling.*nothing was signed/)
})

await test('a second quote through a token on the avoid list is not used', async () => {
  await assert.rejects(movingPrice([100_000_000n], '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R').confirmed(99_700_000n), /avoid/)
})

// ---- status ----

const balance = (accountIndex: number, mint: string, amount: string, owner = WALLET) => ({ accountIndex, mint, owner, uiTokenAmount: { amount } })
async function statusOf(swap: Swap, transaction: unknown): Promise<TransferStatus> {
  const world = raydiumWorld({ ...swap, node: { ...swap.node, transaction } })
  const [q] = await world.quotes()
  return world.provider.getStatus('sig', q.statusRef)
}

await test('the received amount is read from the confirmed transaction, for a token and for SOL', async () => {
  const token = { err: null, fee: 105_000, preBalances: [5, 0], postBalances: [4, 1], preTokenBalances: [balance(1, USDC, '7'), balance(2, USDC, '900', STRANGER)], postTokenBalances: [balance(1, USDC, '99900007'), balance(2, USDC, '1', STRANGER)] }
  assert.deepEqual(await statusOf(solToUsdc(), { meta: token }), { state: 'done', detail: 'Swapped', receivedAmount: 99_900_000n, destTxId: 'sig' })
  // An empty wrapped SOL account that existed before is closed: its deposit comes back but was not received.
  const coin = { err: null, fee: 105_000, preBalances: [1_000_000_000, 2_039_280], postBalances: [2_001_934_280, 0], preTokenBalances: [balance(1, WSOL, '0')], postTokenBalances: [] }
  assert.equal((await statusOf(usdcToSol(), { meta: coin })).receivedAmount, 1_000_000_000n)
})

await test('an unconfirmed swap stays pending, a failed one is reported, an unreadable balance is not a zero', async () => {
  assert.equal((await statusOf(solToUsdc(), undefined)).state, 'pending')
  assert.equal((await statusOf(solToUsdc(), { meta: { err: { Custom: 38 }, fee: 5000, preBalances: [1], postBalances: [1] } })).state, 'failed')
  const unread = await statusOf(solToUsdc(), { meta: { err: null, fee: 5000, preBalances: [1], postBalances: [1] } })
  assert.deepEqual([unread.state, unread.receivedAmount], ['done', undefined])
})

// ---- around it ----

await test('Raydium needs the location confirmation, which names the United States', async () => {
  const q = await quoted(solToUsdc())
  assert.deepEqual([geoAllowed(q, []), geoAllowed(q, ['raydium'])], [false, true])
  assert.ok(geoNotices([q])[0].regions.includes('United States'))
})

await test('a node that turns a request away is passed over for the next one', async () => {
  const asked: string[] = []
  const adapter = solanaAdapter({ ...SOLANA, rpcUrls: ['https://strict.node', 'https://open.node'] }, {
    fetch: (input, init) => {
      const { host } = urlOf(input)
      asked.push(host)
      if (host === 'strict.node') return Promise.resolve(jsonResponse({ error: { code: -32602, message: 'Indexed requests require a personal token' } }, 403))
      const { params } = JSON.parse(bodyText(init)) as { params: [string, { programId: string }] }
      const value = params[1].programId.startsWith('Tokenkeg') ? [{ account: { data: { parsed: { info: { mint: USDC, tokenAmount: { amount: '42' } } } } } }] : []
      return Promise.resolve(jsonResponse({ result: { value } }))
    },
  })
  assert.deepEqual(await adapter.getBalances(WALLET, [USDC_TOKEN]), [42n])
  assert.ok(asked.includes('strict.node'))
})

await test('the adapter signs a checked swap for its own wallet only', async () => {
  const words = 'test test test test test test test test test test test junk'
  const adapter = solanaAdapter(SOLANA, { fetch: () => Promise.reject(new Error('nothing may be sent')) })
  const world = raydiumWorld(usdcToSol())
  const [q] = await world.quotes()
  const [action] = await world.provider.buildActions(q)
  await assert.rejects(adapter.send(action, { evm: mnemonicToAccount(words), seed: mnemonicToSeedSync(words) }), /not this wallet; refusing to sign/)
})
