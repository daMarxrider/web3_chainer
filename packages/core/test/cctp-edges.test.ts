import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeFunctionData, type Hex } from 'viem'
import { cctpProvider, type Chain, type EvmTxAction, type QuoteRequest, type Token } from '../src/index.ts'
import { PRICED_GAS, withGasNode } from '../../../testing/kit.ts'

// ---- fixtures ----

const chain = (key: string, id: number, testnet = false, family: Chain['family'] = 'evm'): Chain => ({ family, key, id, name: key, nativeSymbol: 'ETH', ...PRICED_GAS, testnet })
const chains = [chain('bas', 8453), chain('arb', 42161), chain('bast', 84532, true), chain('arbs', 421614, true)]
const usdc = (chainKey: string, address: string): Token => ({ chainKey, address, symbol: 'USDC', decimals: 6 })
const BASE_USDC = usdc('bas', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')
const ARB_USDC = usdc('arb', '0xaf88d065e77c8cC2239327C5EDb3A432268e5831')
const BASE_SEPOLIA_USDC = usdc('bast', '0x036CbD53842c5426634e7929541eC2318f3dCF7e')
const ARB_SEPOLIA_USDC = usdc('arbs', '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d')
const ME = '0x1111111111111111111111111111111111111111'
const request = (amount: bigint, from = BASE_USDC, to = ARB_USDC, toAddress = ME): QuoteRequest => ({ from, to, amount, fromAddress: ME, toAddress, slippage: 0.005 })

/** Circle's fee table as Iris returns it: fast (1000) at 1.3 bps, standard (2000) free, plus the forwarding fee. */
const FAST = { finalityThreshold: 1000, minimumFee: 1.3, forwardFee: { low: 56_035, med: 57_543, high: 59_052 } }
const STANDARD = { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 56_035, med: 57_543, high: 59_052 } }

/** Iris at the fetch boundary: the fee table for fee requests, `messages` for status requests. */
function iris(fees: unknown[] = [FAST, STANDARD], messages: unknown = { messages: [] }) {
  const urls: string[] = []
  const fetchFn = (async (url: string) => {
    urls.push(url)
    return new Response(JSON.stringify(url.includes('/fees/') ? fees : messages))
  }) as typeof fetch
  return { fetchFn, urls }
}
const quotesFor = (req: QuoteRequest, fees?: unknown[]) => cctpProvider(withGasNode(iris(fees).fetchFn), chains).getQuotes(req, 'cheapest')

// ---- fees ----

test('a protocol fee with a fraction of a base unit is rounded up, so the fee limit always covers it', async () => {
  // 1.3 bps of 10.000001 USDC = 1300.00013 base units -> 1301; received = 10_000_001 - 57_543 - 1_301.
  const [fast] = await quotesFor(request(10_000_001n), [FAST])
  assert.equal(fast!.toAmount, 9_941_157n)
})

test('an amount exactly equal to the fee is not quoted, as nothing would arrive', async () => {
  assert.deepEqual(await quotesFor(request(57_543n), [STANDARD]), [])
})

test('an amount one base unit above the fee is quoted, with one base unit arriving', async () => {
  const [standard] = await quotesFor(request(57_544n), [STANDARD])
  assert.equal(standard!.toAmount, 1n)
})

test('when the "high" forwarding fee would eat the whole amount, the worst case is the expected amount', async () => {
  // 58 000 base units: 457 arrive at the "med" fee; the "high" fee (59 052) is above the amount.
  const [standard] = await quotesFor(request(58_000n), [STANDARD])
  assert.equal(standard!.toAmountMin, 457n)
})

test('finality levels other than fast and standard are ignored', async () => {
  assert.deepEqual(await quotesFor(request(10_000_000n), [{ ...FAST, finalityThreshold: 1500 }]), [])
})

test('the expected amount is in USD at a dollar per USDC', async () => {
  const [standard] = await quotesFor(request(10_000_000n), [STANDARD])
  assert.equal(standard!.toAmountUsd, 9.942457) // 10 - 0.057543
})

await test('the cost of a route is the gas of its approval and burn', async () => {
  // 0.01 gwei x 300 000 gas = 0.000003 ETH x $2 000 = $0.006
  const [standard] = await quotesFor(request(10_000_000n), [STANDARD])
  assert.equal(standard!.costUsd, 0.006)
})

await test('when the source chain’s gas price cannot be read there is no quote, and the reason names the node', async () => {
  const down = (async (url: string) => (url.includes('gas.node') ? new Response('slow down', { status: 429 }) : iris([STANDARD]).fetchFn(url))) as typeof fetch
  await assert.rejects(cctpProvider(down, chains).getQuotes(request(10_000_000n), 'cheapest'), /^Error: the gas cost on bas is unknown, so there is no quote: no bas node gave a gas price \(gas\.node responded 429\)$/)
})

await test('when the source chain’s coin has no price there is no quote', async () => {
  const unpriced = chains.map((c) => ({ ...c, nativePriceUsd: undefined }))
  await assert.rejects(cctpProvider(withGasNode(iris([STANDARD]).fetchFn), unpriced).getQuotes(request(10_000_000n), 'cheapest'), /the price of ETH is unknown$/)
})

await test('an amount below the fee offers nothing, whether or not the gas price is known', async () => {
  const unpriced = chains.map((c) => ({ ...c, nativePriceUsd: undefined }))
  assert.deepEqual(await cctpProvider(iris([STANDARD]).fetchFn, unpriced).getQuotes(request(50_000n), 'cheapest'), [])
})

// ---- which transfers CCTP offers ----

test('a source chain the app does not know offers nothing', async () => {
  assert.deepEqual(await quotesFor(request(10_000_000n, usdc('zzz', BASE_USDC.address))), [])
})

test('a known chain that is not an EVM chain offers nothing', async () => {
  const solanaNamedLikeBase = [chain('bas', 8453, false, 'solana'), chain('arb', 42161)]
  assert.deepEqual(await cctpProvider(iris().fetchFn, solanaNamedLikeBase).getQuotes(request(10_000_000n), 'cheapest'), [])
})

test('USDC addresses are compared without regard to letter case', async () => {
  const lower = usdc('bas', BASE_USDC.address.toLowerCase())
  assert.equal((await quotesFor(request(10_000_000n, lower), [STANDARD])).length, 1)
})

test('a transfer between two test networks asks Circle’s sandbox for fees', async () => {
  const api = iris([STANDARD])
  await cctpProvider(withGasNode(api.fetchFn), chains).getQuotes(request(10_000_000n, BASE_SEPOLIA_USDC, ARB_SEPOLIA_USDC), 'cheapest')
  assert.equal(api.urls[0], 'https://iris-api-sandbox.circle.com/v2/burn/USDC/fees/6/3?forward=true')
})

// ---- the burn transaction ----

const burnArgs = (action: EvmTxAction) =>
  decodeFunctionData({ abi: [{ type: 'function', name: 'depositForBurnWithHook', stateMutability: 'nonpayable', inputs: [{ name: 'amount', type: 'uint256' }, { name: 'destinationDomain', type: 'uint32' }, { name: 'mintRecipient', type: 'bytes32' }, { name: 'burnToken', type: 'address' }, { name: 'destinationCaller', type: 'bytes32' }, { name: 'maxFee', type: 'uint256' }, { name: 'minFinalityThreshold', type: 'uint32' }, { name: 'hookData', type: 'bytes' }], outputs: [] }], data: action.data as Hex }).args

test('the burn limits Circle’s fee to the quoted maximum and asks for the quoted finality', async () => {
  const provider = cctpProvider(withGasNode(iris([FAST]).fetchFn), chains)
  const [fast] = await provider.getQuotes(request(10_000_000n), 'cheapest')
  const [action] = (await provider.buildActions!(fast!)) as EvmTxAction[]
  // maxFee = 57 543 forwarding + 1 300 protocol
  assert.deepEqual([burnArgs(action!)[5], burnArgs(action!)[6]], [58_843n, 1000])
})

test('a burn on a test network goes to the testnet token messenger', async () => {
  const provider = cctpProvider(withGasNode(iris([STANDARD]).fetchFn), chains)
  const [q] = await provider.getQuotes(request(10_000_000n, BASE_SEPOLIA_USDC, ARB_SEPOLIA_USDC), 'cheapest')
  const [action] = (await provider.buildActions!(q!)) as EvmTxAction[]
  assert.equal(action!.to, '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA')
})

test('a burn on a main network goes to the mainnet token messenger', async () => {
  const provider = cctpProvider(withGasNode(iris([STANDARD]).fetchFn), chains)
  const [q] = await provider.getQuotes(request(10_000_000n), 'cheapest')
  const [action] = (await provider.buildActions!(q!)) as EvmTxAction[]
  assert.equal(action!.to, '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d')
})

test('a recipient that is not an EVM address is refused before anything is built', async () => {
  const provider = cctpProvider(withGasNode(iris([STANDARD]).fetchFn), chains)
  const [q] = await provider.getQuotes(request(10_000_000n, BASE_USDC, ARB_USDC, '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'), 'cheapest')
  await assert.rejects(provider.buildActions!(q!), /^Error: The CCTP destination must be an EVM address$/)
})

// ---- status ----

const MINT = `0x${'ab'.repeat(32)}`
const statusWith = (messages: unknown) => cctpProvider(iris([], messages).fetchFn, chains).getStatus('0xabc', { srcDomain: 6, testnet: 0, expected: '1' })

test('a burn Circle has not seen yet is waited for', async () => {
  assert.deepEqual(await statusWith({ messages: [] }), { state: 'pending', detail: 'Waiting for Circle to see the burn' })
})

test('a burn waiting for confirmations is waiting for the attestation', async () => {
  assert.deepEqual(await statusWith({ messages: [{ status: 'pending_confirmations' }] }), { state: 'pending', detail: 'Waiting for the attestation' })
})

test('an attested burn not yet minted is waiting for the mint', async () => {
  assert.deepEqual(await statusWith({ messages: [{ status: 'complete' }] }), { state: 'pending', detail: 'Attested; waiting for the mint on the destination chain' })
})

// ---- minting by hand ----

const NONCE = `0x${'5c'.repeat(32)}`
/** A message from Base (6) to Arbitrum (3) with its nonce; the contract reads the same places. */
const messageTo = (domain: number) => `0x00000001${'00000006'}${domain.toString(16).padStart(8, '0')}${NONCE.slice(2)}${'00'.repeat(40)}`

/** A burn Circle attested but did not mint, and what the destination chain's contract says about its nonce. */
function unminted(over: Record<string, unknown> = {}, nonceUsed: boolean | 'unreachable' = false) {
  const asked: { to: string; data: string }[] = []
  const api = iris([], { messages: [{ status: 'complete', message: messageTo(3), decodedMessage: { destinationDomain: '3' }, ...over }] })
  const fetchFn = (async (input: string | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input
    if (!url.startsWith('https://gas.node')) return api.fetchFn(url)
    const { id, params } = JSON.parse(init?.body as string) as { id: number; params: [{ to: string; data: string }] }
    asked.push(params[0])
    if (nonceUsed === 'unreachable') return new Response('{}', { status: 400 })
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: `0x${(nonceUsed ? '1' : '0').padStart(64, '0')}` }))
  }) as typeof fetch
  const provider = cctpProvider(fetchFn, chains)
  return { asked, status: () => provider.getStatus('0xabc', { srcDomain: 6, testnet: 0, expected: '1' }) }
}
const TRANSMITTER = '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64'

test('a forwarding failure names where the message and attestation are, the contract, the chain and the steps', async () => {
  for (const used of [false, 'unreachable'] as const) {
    const { state, detail = '', returned } = await unminted({ forwardState: 'FAILED' }, used).status()
    assert.deepEqual([state, returned], ['failed', undefined])
    for (const part of ['https://iris-api.circle.com/v2/messages/6?transactionHash=0xabc', 'receiveMessage', `${TRANSMITTER} on arb`, `/v2/reattest/${NONCE}`, 'resume the transfer']) assert.ok(detail.includes(part), `${part} in: ${detail}`)
  }
})

test('a burn whose forwarding failed is done once the destination chain has used its nonce', async () => {
  const at = unminted({ forwardState: 'FAILED' }, true)
  assert.deepEqual(await at.status(), { state: 'done', detail: 'Minted on the destination chain' })
  assert.equal(at.asked[0]?.to.toLowerCase(), TRANSMITTER.toLowerCase())
  assert.ok(at.asked[0]?.data.endsWith(NONCE.slice(2)))
})

test('on a test network the other contract of Circle is asked and named', async () => {
  const asked: string[] = []
  const api = iris([], { messages: [{ status: 'complete', forwardState: 'FAILED', message: messageTo(3), decodedMessage: { destinationDomain: '3' } }] })
  const fetchFn = ((input: string, init?: RequestInit) => {
    if (!input.startsWith('https://gas.node')) return api.fetchFn(input)
    const { id, params } = JSON.parse(init?.body as string) as { id: number; params: [{ to: string }] }
    asked.push(params[0].to)
    return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id, result: `0x${'0'.repeat(64)}` })))
  }) as typeof fetch
  const { detail } = await cctpProvider(fetchFn, chains).getStatus('0xabc', { srcDomain: 6, testnet: 1, expected: '1' })
  const contract = '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275'
  assert.deepEqual(asked.map((a) => a.toLowerCase()), [contract.toLowerCase()])
  assert.ok(detail?.includes(`${contract} on arbs`), detail)
})

test('a used nonce says nothing when the message is for another chain or has no nonce yet', async () => {
  const noNonceYet = messageTo(3).replace(NONCE.slice(2), '00'.repeat(32))
  for (const message of [messageTo(2), noNonceYet, `0x${'00'.repeat(80)}`, '0x', 'not hex', undefined]) {
    const at = unminted({ forwardState: 'FAILED', message }, true)
    assert.deepEqual([(await at.status()).state, at.asked.length], ['failed', 0])
  }
})

test('an attested burn that is not minted for ten minutes tells how to mint it, and ends when somebody did', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  for (const used of [false, true]) {
    const at = unminted({}, used)
    assert.deepEqual(await at.status(), { state: 'pending', detail: 'Attested; waiting for the mint on the destination chain' })
    t.mock.timers.tick(9 * 60_000)
    assert.equal((await at.status()).detail, 'Attested; waiting for the mint on the destination chain')
    assert.equal(at.asked.length, 0)
    t.mock.timers.tick(60_000)
    const { state, detail } = await at.status()
    assert.equal(state, used ? 'done' : 'pending')
    assert.match(detail ?? '', used ? /^Minted on the destination chain$/ : /unusually long.*receiveMessage/)
  }
})

test('a burn that waits long for its attestation is not called ready to mint', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const at = unminted({ status: 'pending_confirmations' })
  await at.status()
  t.mock.timers.tick(60 * 60_000)
  assert.deepEqual(await at.status(), { state: 'pending', detail: 'Waiting for the attestation' })
})

test('a failed mint to Solana points to the program, as no contract page can do it there', async () => {
  const sol = chain('sol', 1151111081099710, false, 'solana')
  const api = iris([], { messages: [{ status: 'complete', forwardState: 'FAILED', message: messageTo(5), decodedMessage: { destinationDomain: '5' } }] })
  const { state, detail } = await cctpProvider(api.fetchFn, [...chains, sol]).getStatus('0xabc', { srcDomain: 6, testnet: 0, expected: '1' })
  assert.equal(state, 'failed')
  assert.match(detail ?? '', /receive_message of Circle's program CCTPV2Sm4/)
  assert.match(detail ?? '', /token account must exist before that, or the mint fails.*spl-token create-account EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v --owner/)
})

test('a pending mint is waited for and a failed one is reported, also when Circle already names a transaction', async () => {
  const forward = async (forwardState: string) => (await statusWith({ messages: [{ status: 'complete', forwardState, forwardTxHash: MINT }] })).state
  assert.deepEqual([await forward('PENDING'), await forward('FAILED')], ['pending', 'failed'])
})

test('a mint Circle calls complete, or has seen on the destination chain, is done', async () => {
  assert.deepEqual(await statusWith({ messages: [{ status: 'complete', forwardState: 'COMPLETE', forwardTxHash: MINT }] }), { state: 'done', detail: 'Minted by the Forwarding Service', destTxId: MINT })
  assert.deepEqual(await statusWith({ messages: [{ status: 'complete', forwardTxHash: '0x1', destinationMintTxHash: MINT }] }), { state: 'done', detail: 'Minted by the Forwarding Service', destTxId: MINT })
})

/** The status of a mint to Arbitrum (domain 3) in `forwardState`, when the chain's node has `receipt` for its transaction. */
async function seenOnChain(forwardState: string | undefined, receipt: 'success' | 'reverted' | 'none' | 'unreachable', destinationDomain: string | undefined = '3') {
  const asked: string[] = []
  const api = iris([], { messages: [{ status: 'complete', forwardState, forwardTxHash: MINT, decodedMessage: destinationDomain ? { destinationDomain } : null }] })
  const fetchFn = (async (input: string | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input
    if (!url.startsWith('https://gas.node')) return api.fetchFn(url)
    const { id, method, params } = JSON.parse(init?.body as string) as { id: number; method: string; params: string[] }
    asked.push(`${method} ${params[0]}`)
    if (receipt === 'unreachable') return new Response('{}', { status: 400 })
    const result = receipt === 'none' ? null : { transactionHash: MINT, status: receipt === 'success' ? '0x1' : '0x0', blockNumber: '0x1', transactionIndex: '0x0', gasUsed: '0x1', cumulativeGasUsed: '0x1', effectiveGasPrice: '0x1', logs: [], type: '0x2' }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }))
  }) as typeof fetch
  const status = await cctpProvider(fetchFn, chains).getStatus('0xabc', { srcDomain: 6, testnet: 0, expected: '1' })
  return { status, asked }
}

test('a mint in any other state is done once its transaction is confirmed on the destination chain', async () => {
  for (const state of ['CONFIRMED', 'SOMETHING_NEW', undefined]) {
    const { status, asked } = await seenOnChain(state, 'success')
    assert.deepEqual(status, { state: 'done', detail: 'Minted by the Forwarding Service', destTxId: MINT })
    assert.deepEqual(asked, [`eth_getTransactionReceipt ${MINT}`])
  }
})

test('a mint in an unknown state that is not confirmed stays pending and names the state', async () => {
  for (const receipt of ['none', 'reverted', 'unreachable'] as const) assert.deepEqual((await seenOnChain('SOMETHING_NEW', receipt)).status, { state: 'pending', detail: 'Circle reports the mint as "SOMETHING_NEW"; waiting until it is confirmed on arb' })
  assert.deepEqual((await seenOnChain(undefined, 'none')).status, { state: 'pending', detail: 'Circle has sent the mint; waiting until it is confirmed on arb' })
  const { status, asked } = await seenOnChain('SOMETHING_NEW', 'success', '999')
  assert.deepEqual([status.state, status.detail, asked], ['pending', 'Circle reports the mint as "SOMETHING_NEW"; waiting until it is confirmed on the destination chain', []])
})

test('the status of a burn on a test network is asked from Circle’s sandbox', async () => {
  const api = iris([], { messages: [] })
  await cctpProvider(withGasNode(api.fetchFn), chains).getStatus('0xabc', { srcDomain: 6, testnet: 1, expected: '1' })
  assert.equal(api.urls[0], 'https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=0xabc')
})
