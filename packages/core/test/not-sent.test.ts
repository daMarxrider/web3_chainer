// Which failed sends the chain adapters call certain ("nothing went out") and which stay unclear.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { privateKeyToAccount } from 'viem/accounts'
import { bodyText, jsonResponse, must, urlOf } from '../../../testing/kit.ts'
import { bitcoinAdapter, BUILTIN_CHAINS, evmAdapter, NotSentError, solanaAdapter, type Chain, type EvmTxAction, type FetchFn, type Signer } from '../src/index.ts'

const signer: Signer = { evm: privateKeyToAccount(`0x${'11'.repeat(32)}`), seed: new Uint8Array(64).fill(7) }

/** The error a send ends with. */
async function failureOf(send: Promise<string>): Promise<Error> {
  try {
    await send
  } catch (err) {
    if (err instanceof Error) return err
  }
  throw new Error('Expected the send to fail with an error')
}

// ---- EVM ----

const evmChain: Chain = { family: 'evm', key: 'tst', id: 31337, name: 'Test', nativeSymbol: 'ETH', rpcUrls: ['https://first.node', 'https://second.node'], testnet: true }
const payment: EvmTxAction = { kind: 'evm-tx', chainKey: 'tst', to: '0x7777777777777777777777777777777777777777', data: '0x', value: 1n, gasLimit: 21_000n }
const READS: Record<string, unknown> = {
  eth_chainId: '0x7a69',
  eth_getTransactionCount: '0x0',
  eth_gasPrice: '0x1',
  eth_maxPriorityFeePerGas: '0x1',
  eth_getBlockByNumber: { number: '0x10', baseFeePerGas: '0x1', timestamp: '0x0', transactions: [] },
}
const refusal = (message: string) => jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32000, message } })

/** Two EVM nodes that answer reads; `broadcast` answers the send for each node. */
function evmSend(broadcast: (host: string) => Response, reads = READS) {
  const fetchFn: FetchFn = (input, init) => {
    const { method, id } = JSON.parse(bodyText(init)) as { method: string; id: number }
    if (method === 'eth_sendRawTransaction') return Promise.resolve(broadcast(urlOf(input).host))
    if (!(method in reads)) return Promise.resolve(jsonResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: `no ${method}` } }))
    return Promise.resolve(jsonResponse({ jsonrpc: '2.0', id, result: reads[method] }))
  }
  return failureOf(evmAdapter(evmChain, { fetch: fetchFn }).send(payment, signer))
}

await test('EVM: a transaction every node refuses for lack of coin was not sent', async () => {
  const err = await evmSend(() => refusal('insufficient funds for gas * price + value: address 0x98 have 1 want 2'))
  assert.ok(err instanceof NotSentError)
})

await test('EVM: a failure while preparing, before any broadcast, was not sent', async () => {
  const err = await evmSend(() => refusal('never asked'), { eth_chainId: '0x7a69' })
  assert.ok(err instanceof NotSentError)
})

await test('EVM: other refusals stay unclear, as an earlier attempt may have gone through', async () => {
  for (const message of ['nonce too low', 'already known']) assert.equal((await evmSend(() => refusal(message))) instanceof NotSentError, false)
})

await test('EVM: when one node gave no usable answer, the refusal of the next one is not enough', async () => {
  const err = await evmSend((host) => (host === 'first.node' ? jsonResponse({}, 400) : refusal('insufficient funds for gas * price + value')))
  assert.equal(err instanceof NotSentError, false)
})

// ---- Solana ----

const solana: Chain = { ...must(BUILTIN_CHAINS.find((c) => c.key === 'sold'), 'Solana devnet'), rpcUrls: ['https://first.node', 'https://second.node'] }

/** Solana nodes with a blockhash; `broadcast` answers the send for each node. */
function solanaSend(broadcast: (host: string) => Promise<Response>) {
  const fetchFn: FetchFn = (input, init) => {
    const { method } = JSON.parse(bodyText(init)) as { method: string }
    if (method === 'sendTransaction') return broadcast(urlOf(input).host)
    return Promise.resolve(jsonResponse({ result: { value: { blockhash: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi', lastValidBlockHeight: 1 } } }))
  }
  return failureOf(solanaAdapter(solana, { fetch: fetchFn }).send({ kind: 'solana-transfer', chainKey: 'sold', to: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', amount: 1n }, signer))
}
const preflight = () => Promise.resolve(jsonResponse({ error: { code: -32002, message: 'Transaction simulation failed: insufficient lamports' } }))

await test('Solana: a transaction that fails the node’s trial run was not sent', async () => {
  assert.ok((await solanaSend(preflight)) instanceof NotSentError)
})

await test('Solana: the same answer stays unclear when a node asked before gave none', async () => {
  const err = await solanaSend((host) => (host === 'first.node' ? Promise.reject(new TypeError('fetch failed')) : preflight()))
  assert.equal(err instanceof NotSentError, false)
})

await test('Solana: a transaction that the chain has already was sent, by whomever', async () => {
  const err = await solanaSend(() => Promise.resolve(jsonResponse({ error: { code: -32002, message: 'Transaction simulation failed: This transaction has already been processed', data: { err: 'AlreadyProcessed', logs: [] } } })))
  assert.equal(err instanceof NotSentError, false)
})

// ---- Bitcoin family ----

/** A node with one coin of `value`; `broadcast` answers the send. */
function utxoSend(key: string, value: number, broadcast: (host: string) => Response, rpcUrls?: string[]) {
  const builtin = must(BUILTIN_CHAINS.find((c) => c.key === key), key)
  const found = { ...builtin, rpcUrls: rpcUrls ?? builtin.rpcUrls }
  const coins = { txid: 'ab'.repeat(32), vout: 0 }
  const fetchFn: FetchFn = (input) => {
    const path = urlOf(input).pathname
    if (path.endsWith('/fee-estimates')) return Promise.resolve(jsonResponse({ 3: 1 }))
    if (path.includes('/address/utxo/')) return Promise.resolve(jsonResponse({ utxos: [{ ...coins, satoshis: value, confirmations: 3 }] }))
    if (path.endsWith('/utxo')) return Promise.resolve(jsonResponse([{ ...coins, value }]))
    return Promise.resolve(broadcast(urlOf(input).host))
  }
  const to = { btct: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', bch: 'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a' }[key]
  return failureOf(bitcoinAdapter(found, { fetch: fetchFn }).send({ kind: 'utxo-send', chainKey: key, to: must(to, 'a recipient'), amount: 100_000n }, signer))
}

await test('Bitcoin family: too few coins is found before signing, so nothing was sent', async () => {
  for (const key of ['btct', 'bch']) {
    const err = await utxoSend(key, 1_000, () => new Response('never asked'))
    assert.ok(err instanceof NotSentError, `${key}: ${err.message}`)
    assert.match(err.message, /^Not enough /)
  }
})

await test('Bitcoin family: a refused broadcast stays unclear', async () => {
  for (const key of ['btct', 'bch']) {
    const err = await utxoSend(key, 1_000_000, () => new Response('txn-already-known', { status: 400 }))
    assert.equal(err instanceof NotSentError, false)
    assert.match(err.message, /refused the transaction/)
  }
})

await test('Bitcoin Cash, Dogecoin and Dash: a broadcast that only met rate limits did not go out', async () => {
  const err = await utxoSend('bch', 1_000_000, () => new Response('limits reached', { status: 429 }))
  assert.ok(err instanceof NotSentError, err.message)
  assert.match(err.message, /responded 429: too many requests/)
})

await test('Bitcoin Cash, Dogecoin and Dash: a broadcast that a failing server took stays unclear', async () => {
  const err = await utxoSend('bch', 1_000_000, () => new Response('bad gateway', { status: 502 }))
  assert.equal(err instanceof NotSentError, false)
})

await test('Bitcoin Cash, Dogecoin and Dash: one rate limit does not hide that another endpoint may have passed it on', async () => {
  for (const limited of ['first.node', 'second.node']) {
    const err = await utxoSend('bch', 1_000_000, (host) => new Response('no', { status: host === limited ? 429 : 502 }), ['https://first.node', 'https://second.node'])
    assert.equal(err instanceof NotSentError, false, limited)
  }
})
