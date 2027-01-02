// The id of a transaction is in the journal before the transaction goes out, so a stopped app finds it again.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { base58, hex } from '@scure/base'
import * as btc from '@scure/btc-signer'
import { decodeFunctionData, encodeFunctionResult, erc20Abi, keccak256, parseTransaction, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { bodyText, jsonResponse, memoryStore, must, quoteOf, requestOf, token, urlOf, type MemoryStore } from '../../../testing/kit.ts'
import { previousTx } from '../../../testing/utxo.ts'
import {
  addressCodec, bitcoinAdapter, BUILTIN_CHAINS, chainAddress, evmAdapter, executeQuote, getTransfer, NeverLandedError, nothingLeftWallet, NotSentError, outputScript, pickUpTransfer, solanaAdapter, UTXO_COINS,
  type Action, type BridgeProvider, type Chain, type ChainAdapter, type EvmTxAction, type FetchFn, type KeepSent, type Signer, type TransferDeps, type TransferStatus,
} from '../src/index.ts'

const signer: Signer = { evm: privateKeyToAccount(`0x${'11'.repeat(32)}`), seed: new Uint8Array(64).fill(7) }
const QUOTE = quoteOf(requestOf(token('a', 'USDC'), token('b', 'USDC'), 1_000_000n))
const KEY = 'journal/t.json'

function bridge(actions: Action[], status: TransferStatus = { state: 'done' }): BridgeProvider {
  return { name: QUOTE.provider, traits: { nonCustodial: true, needsApiKey: false }, getQuotes: () => Promise.resolve([]), buildActions: () => Promise.resolve(actions), getStatus: () => Promise.resolve(status) }
}
function depsOf(store: MemoryStore, adapter: ChainAdapter, actions: Action[]): TransferDeps & { said: string[] } {
  const said: string[] = []
  return { store, provider: bridge(actions), adapter, onEvent: (_, m) => said.push(m), pollMs: 0, id: 't', said }
}
const saved = async (store: MemoryStore) => must(await getTransfer(store, 't'), 'a journal entry')

// ---- every chain family, with its real adapter and a fake node ----

interface Family {
  name: string
  action: Action
  /** The adapter over a node that hands each signed transaction it gets to `onBroadcast`, and sees all of them confirmed. */
  adapter(onBroadcast: (signed: string) => Promise<Response>): ChainAdapter
  /** The id of a signed transaction, worked out without the app's code. */
  idOf(signed: string): string
}

const EVM: Chain = { family: 'evm', key: 'a', id: 31337, name: 'Test', nativeSymbol: 'ETH', rpcUrls: ['https://evm.node'], testnet: true }
const RECEIVER = '0x7777777777777777777777777777777777777777'
const PAYMENT: EvmTxAction = { kind: 'evm-tx', chainKey: 'a', to: RECEIVER, data: '0x', value: 1n, gasLimit: 21_000n }
const receipt = (hash: unknown) => ({ transactionHash: hash, status: '0x1', blockNumber: '0x10', blockHash: `0x${'22'.repeat(32)}`, logs: [], gasUsed: '0x1', cumulativeGasUsed: '0x1', effectiveGasPrice: '0x1', transactionIndex: '0x0', type: '0x2', from: RECEIVER, to: RECEIVER, contractAddress: null, logsBloom: `0x${'00'.repeat(256)}` })
/** An EVM node where nothing is approved yet. */
function evmNode(onBroadcast: (signed: string) => Promise<Response>): FetchFn {
  const reads: Record<string, unknown> = {
    eth_chainId: '0x7a69',
    eth_getTransactionCount: '0x5',
    eth_gasPrice: '0x1',
    eth_maxPriorityFeePerGas: '0x1',
    eth_estimateGas: '0x5208',
    eth_blockNumber: '0x10',
    eth_getBlockByNumber: { number: '0x10', baseFeePerGas: '0x1', timestamp: '0x0', transactions: [] },
    eth_call: encodeFunctionResult({ abi: erc20Abi, functionName: 'allowance', result: 0n }),
  }
  return (_, init) => {
    const { method, id, params } = JSON.parse(bodyText(init)) as { method: string; id: number; params: unknown[] }
    if (method === 'eth_sendRawTransaction') return onBroadcast(params[0] as string)
    return Promise.resolve(jsonResponse({ jsonrpc: '2.0', id, result: method === 'eth_getTransactionReceipt' ? receipt(params[0]) : reads[method] }))
  }
}

const builtin = (key: string) => must(BUILTIN_CHAINS.find((c) => c.key === key), key)
const SOL = { ...builtin('sold'), rpcUrls: ['https://sol.node'] }
const solanaNode = (onBroadcast: (signed: string) => Promise<Response>): FetchFn => (_, init) => {
  const { method, params } = JSON.parse(bodyText(init)) as { method: string; params: unknown[] }
  if (method === 'sendTransaction') return onBroadcast(params[0] as string)
  const answers: Record<string, unknown> = {
    getLatestBlockhash: { value: { blockhash: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi', lastValidBlockHeight: 1 } },
    isBlockhashValid: { context: { slot: 7 }, value: true },
    getSignatureStatuses: { value: [{ err: null, confirmationStatus: 'confirmed' }] },
  }
  return Promise.resolve(jsonResponse({ result: answers[method] }))
}

/** Nodes of the Bitcoin family, whichever of the three interfaces the coin is read through. */
function utxoFamily(key: string): Family {
  const chain = builtin(key)
  const me = chainAddress(signer, chain)
  const legacy = UTXO_COINS[key]?.legacy
  const script = legacy ? hex.encode(outputScript(addressCodec(must(UTXO_COINS[key], key)).decode(me))) : '00'
  const before = previousTx([{ amount: 10_000_000_000n, script }])
  const node = (onBroadcast: (signed: string) => Promise<Response>): FetchFn => (input, init) => {
    const path = urlOf(input).pathname
    const bch = /sendRawTransaction\/([0-9a-f]+)$/.exec(path)
    if (bch) return onBroadcast(must(bch[1], 'the transaction'))
    if (path.endsWith('/txs/push')) return onBroadcast((JSON.parse(bodyText(init)) as { tx: string }).tx)
    if (init?.method === 'POST') return onBroadcast(bodyText(init))
    if (path.endsWith('/fee-estimates')) return Promise.resolve(jsonResponse({ 3: 1 }))
    if (path.includes('/address/utxo/')) return Promise.resolve(jsonResponse({ utxos: [{ txid: before.txid, vout: 0, satoshis: 10_000_000_000, confirmations: 3 }] }))
    if (path.endsWith('/utxo')) return Promise.resolve(jsonResponse([{ txid: before.txid, vout: 0, value: 10_000_000_000 }]))
    if (path.includes('/addrs/')) return Promise.resolve(jsonResponse({ txrefs: [{ tx_hash: before.txid, tx_output_n: 0, value: 10_000_000_000, double_spend: false }] }))
    if (path.endsWith(before.txid)) return Promise.resolve(jsonResponse({ hex: before.raw }))
    return Promise.resolve(jsonResponse({ confirmed: true, confirmations: 1 }))
  }
  return {
    name: chain.name,
    action: { kind: 'utxo-send', chainKey: key, to: me, amount: 1_000_000_000n },
    adapter: (onBroadcast) => bitcoinAdapter(chain, { fetch: node(onBroadcast), blockcypher: true, pauseMs: 0 }),
    idOf: (signed) => btc.Transaction.fromRaw(hex.decode(signed), { allowUnknownOutputs: true }).id,
  }
}

const FAMILIES: Family[] = [
  { name: 'EVM', action: PAYMENT, adapter: (on) => evmAdapter(EVM, { fetch: evmNode(on) }), idOf: (signed) => keccak256(signed as Hex) },
  {
    name: 'Solana',
    action: { kind: 'solana-transfer', chainKey: 'sold', to: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', amount: 1n },
    adapter: (on) => solanaAdapter(SOL, { fetch: solanaNode(on) }),
    idOf: (signed) => base58.encode(Buffer.from(signed, 'base64').subarray(1, 65)),
  },
  ...['btct', 'bch', 'doge', 'dash'].map(utxoFamily),
]

for (const { name, action, adapter, idOf } of FAMILIES) {
  await test(`${name}: an app killed during the broadcast finds the transaction again and finishes without sending`, async () => {
    const store = memoryStore()
    const broadcasts: string[] = []
    let onDisk = ''
    const node = adapter((signed) => {
      broadcasts.push(signed)
      // What a killed app leaves behind is what is stored at this moment.
      onDisk = must(store.data.get(KEY), 'a journal entry')
      return Promise.reject(new TypeError('connection lost'))
    })
    await assert.rejects(executeQuote(QUOTE, 'main', signer, depsOf(store, node, [action])))
    const left = JSON.parse(onDisk) as { state: string; txId?: string }
    assert.deepEqual([left.state, left.txId], ['signing', idOf(must(broadcasts[0], 'a broadcast'))])

    const sent = broadcasts.length
    const after = memoryStore({ [KEY]: onDisk })
    const end = await pickUpTransfer('t', after, () => depsOf(after, node, [action]))
    assert.deepEqual([end?.state, (await saved(after)).state, broadcasts.length], ['done', 'done', sent])
  })

  await test(`${name}: when the id cannot be written down, nothing is broadcast`, async () => {
    const store = memoryStore()
    const write = store.set.bind(store)
    store.set = (key, value) => (/"txId"/.test(value) ? Promise.reject(new Error('disk full')) : write(key, value))
    let broadcasts = 0
    const node = adapter(() => {
      broadcasts++
      return Promise.reject(new TypeError('connection lost'))
    })
    await assert.rejects(executeQuote(QUOTE, 'main', signer, depsOf(store, node, [action])), /disk full/)
    const entry = await saved(store)
    assert.deepEqual([broadcasts, entry.state, nothingLeftWallet(entry)], [0, 'failed', true])
  })
}

await test('EVM: what tells a replacement apart is in the journal before the broadcast too', async () => {
  const store = memoryStore()
  let details: unknown
  const node = evmAdapter(EVM, { fetch: evmNode(async (signed) => {
    details = (await saved(store)).sentDetails
    return jsonResponse({ jsonrpc: '2.0', id: 1, result: keccak256(signed as Hex) })
  }) })
  await executeQuote(QUOTE, 'main', signer, depsOf(store, node, [PAYMENT]))
  assert.deepEqual(details, { from: signer.evm.address, nonce: 5, to: RECEIVER, data: '0x', value: '1' })
})

// ---- token approvals ----

const WITH_APPROVAL: EvmTxAction = { ...PAYMENT, approval: { token: `0x${'33'.repeat(20)}`, spender: RECEIVER, amount: 5n } }

await test('a token approval is in the journal before it goes out, and does not count as money that left', async () => {
  const store = memoryStore()
  const seen: [string, string | undefined, boolean][] = []
  const node = evmAdapter(EVM, { fetch: evmNode(async (signed) => {
    const entry = await saved(store)
    seen.push([keccak256(signed as Hex), entry.approvalTxId, nothingLeftWallet(entry)])
    return jsonResponse({ jsonrpc: '2.0', id: 1, result: keccak256(signed as Hex) })
  }) })
  await executeQuote(QUOTE, 'main', signer, depsOf(store, node, [WITH_APPROVAL]))
  const [approval, payment] = [must(seen[0], 'the approval'), must(seen[1], 'the payment')]
  assert.deepEqual([approval[1], approval[2]], [approval[0], true])
  assert.deepEqual([payment[1], payment[2], seen.length], [approval[0], false, 2])
})

await test('an approval approves exactly the amount for the spender, on the token', async () => {
  const sent: string[] = []
  const node = evmAdapter(EVM, { fetch: evmNode((signed) => {
    sent.push(signed)
    return Promise.resolve(jsonResponse({ jsonrpc: '2.0', id: 1, result: keccak256(signed as Hex) }))
  }) })
  await node.prepare(WITH_APPROVAL, signer, () => undefined)
  const tx = parseTransaction(must(sent[0], 'the approval') as Hex)
  const call = decodeFunctionData({ abi: erc20Abi, data: must(tx.data, 'its data') })
  assert.deepEqual([tx.to, tx.value ?? 0n, call.functionName, call.args], [WITH_APPROVAL.approval?.token, 0n, 'approve', [RECEIVER, 5n]])
})

await test('an approval that cannot be written down is not sent', async () => {
  const store = memoryStore()
  const write = store.set.bind(store)
  store.set = (key, value) => (/"approvalTxId"/.test(value) ? Promise.reject(new Error('disk full')) : write(key, value))
  let broadcasts = 0
  const node = evmAdapter(EVM, { fetch: evmNode(() => {
    broadcasts++
    return Promise.reject(new TypeError('connection lost'))
  }) })
  await assert.rejects(executeQuote(QUOTE, 'main', signer, depsOf(store, node, [WITH_APPROVAL])), /disk full/)
  assert.equal(broadcasts, 0)
})

// ---- what resuming makes of a transaction that may have gone out ----

const SIGNED = { id: 't', createdAt: '2027-01-02T10:00:00.000Z', wallet: 'main', provider: QUOTE.provider, tool: 'bridge', from: QUOTE.request.from, to: QUOTE.request.to, amount: '1', expectedAmount: '1', fromAddress: '0xme', toAddress: '0xme', statusRef: {}, state: 'signing', txId: '0xmaybe', sentDetails: { nonce: 5 } }

/** Resumes the entry of an app that stopped around the broadcast; `fate` is what the chain says about the transaction. */
async function resume(fate: () => Promise<boolean>, entry: object = SIGNED) {
  const store = memoryStore({ [KEY]: JSON.stringify(entry) })
  const asked: unknown[] = []
  const adapter = {
    waitForConfirmation: (...args: unknown[]) => {
      asked.push(args.slice(0, 2))
      return fate()
    },
    send: () => Promise.reject(new Error('resuming must not send')),
  } as unknown as ChainAdapter
  const deps = depsOf(store, adapter, [])
  const [result] = await Promise.allSettled([pickUpTransfer('t', store, () => deps)])
  return { result, asked, entry: await saved(store), said: deps.said }
}

await test('a transaction that is not found stays unclear: the leg does not start again', async () => {
  const { result, asked, entry, said } = await resume(() => Promise.reject(new Error('the node does not know it')))
  assert.deepEqual(asked, [['0xmaybe', { nonce: 5 }]])
  assert.match(String(result.status === 'rejected' && result.reason), /The app stopped while sending this leg, so it is unclear whether the transaction 0xmaybe went out\. the node does not know it/)
  assert.deepEqual([entry.state, entry.txId, nothingLeftWallet(entry)], ['signing', '0xmaybe', false])
  assert.match(must(said[0], 'a message'), /unclear whether the transaction 0xmaybe went out\. Looking for it; it is not sent again/)
})

await test('a transaction that is proven never to land lets the leg start again', async () => {
  const { result, entry } = await resume(() => Promise.reject(new NeverLandedError('its blockhash has expired')))
  assert.deepEqual(result, { status: 'fulfilled', value: undefined })
  assert.deepEqual([entry.state, entry.returned], ['failed', true])
})

await test('a send that ended in an error and landed all the same is done, without the old error', async () => {
  const { entry } = await resume(() => Promise.resolve(true), { ...SIGNED, error: 'connection lost' })
  assert.deepEqual([entry.state, entry.error], ['done', undefined])
})

await test('an entry of an older version, without an id, is not looked for and not sent again', async () => {
  const { result, asked, entry } = await resume(() => Promise.resolve(true), { ...SIGNED, txId: undefined, sentDetails: undefined })
  assert.match(String(result.status === 'rejected' && result.reason), /unclear whether the transaction went out\. Check the recent transactions of 0xme/)
  assert.deepEqual([asked, entry.state], [[], 'signing'])
})

// ---- a send that certainly did not go out ----

/** Sends two actions; the second one is written down and then refused. */
async function refusedSecond(first: boolean) {
  const store = memoryStore()
  let sends = 0
  const adapter = {
    prepare: () => Promise.resolve(),
    send: async (_: Action, __: Signer, keep: KeepSent) => {
      await keep({ txId: `0xtx${String(++sends)}` })
      if (sends === (first ? 1 : 2)) throw new NotSentError('insufficient funds')
      return `0xtx${String(sends)}`
    },
  } as unknown as ChainAdapter
  await assert.rejects(executeQuote(QUOTE, 'main', signer, depsOf(store, adapter, [PAYMENT, PAYMENT])))
  return saved(store)
}

await test('a transaction that was written down but certainly did not go out leaves the money in the wallet', async () => {
  const entry = await refusedSecond(true)
  assert.deepEqual([entry.state, entry.txId, nothingLeftWallet(entry)], ['failed', undefined, true])
})

await test('when a later action did not go out, the earlier one still counts as money that left', async () => {
  const entry = await refusedSecond(false)
  assert.deepEqual([entry.state, entry.txId, nothingLeftWallet(entry)], ['failed', '0xtx1', false])
})

await test('a later action that stops before its id is known does not pass off the earlier one as its own', async () => {
  const store = memoryStore()
  let sends = 0
  const adapter = { prepare: () => Promise.resolve(), send: () => (++sends === 1 ? Promise.resolve('0xfirst') : Promise.reject(new Error('killed'))) } as unknown as ChainAdapter
  await assert.rejects(executeQuote(QUOTE, 'main', signer, depsOf(store, adapter, [PAYMENT, PAYMENT])), /killed/)
  const entry = await saved(store)
  assert.deepEqual([entry.state, entry.txId, nothingLeftWallet(entry)], ['signing', undefined, false])
})

await test('an error of the bridge after the transaction was found is passed on as it is', async () => {
  const store = memoryStore({ [KEY]: JSON.stringify(SIGNED) })
  const adapter = { waitForConfirmation: () => Promise.resolve(true) } as unknown as ChainAdapter
  const deps = depsOf(store, adapter, [])
  deps.provider = { ...deps.provider, getStatus: () => Promise.reject(new Error('the bridge is down')) }
  await assert.rejects(pickUpTransfer('t', store, () => deps), /^Error: the bridge is down$/)
  assert.equal((await saved(store)).state, 'submitted')
})

await test('a side that lost its turn while writing the id down takes it back and sends nothing', async () => {
  const store = memoryStore()
  const write = store.set.bind(store)
  let claim = ''
  store.set = async (key, value) => {
    if (key.startsWith('claims/') && value.includes('"held"')) claim = key
    await write(key, value)
    // Another side takes over, as after a long sleep.
    if (key === KEY && value.includes('"txId"')) await write(claim, '')
  }
  let broadcasts = 0
  const node = evmAdapter(EVM, { fetch: evmNode(() => {
    broadcasts++
    return Promise.reject(new TypeError('connection lost'))
  }) })
  await assert.rejects(executeQuote(QUOTE, 'main', signer, depsOf(store, node, [PAYMENT])), /busy with the same change/)
  const entry = await saved(store)
  assert.deepEqual([broadcasts, entry.txId, nothingLeftWallet(entry)], [0, undefined, true])
})
