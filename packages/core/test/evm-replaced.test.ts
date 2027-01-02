// A sent EVM transaction whose nonce another transaction of the same wallet used.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { keccak256, parseTransaction, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { bodyText, jsonResponse, memoryStore, must, quoteOf, requestOf, token } from '../../../testing/kit.ts'
import { evmAdapter, executeQuote, getTransfer, nothingLeftWallet, pickUpTransfer, type BridgeProvider, type Chain, type FetchFn, type Signer, type TransferDeps, type TransferRecord } from '../src/index.ts'

// ---- a chain with one wallet on it ----

const signer: Signer = { evm: privateKeyToAccount(`0x${'11'.repeat(32)}`) }
const WALLET = signer.evm.address
const BRIDGE = '0x7777777777777777777777777777777777777777'
const CHAIN: Chain = { family: 'evm', key: 'tst', id: 31337, name: 'Test Chain', nativeSymbol: 'ETH', rpcUrls: ['https://rpc.node'], testnet: true }
const NONCE = 5
const OTHER_HASH: Hex = `0x${'ee'.repeat(32)}`
const SECOND_HASH: Hex = `0x${'dd'.repeat(32)}`

interface Mined {
  hash: Hex
  block: number
  to?: string
  input?: Hex
  value?: bigint
  reverted?: boolean
}
interface World {
  head: number
  finalized: number
  /** What was mined with the nonce of the transfer, if anything. */
  mined?: Mined
  /** Whether the node still returns the transfer's own transaction, as waiting. */
  remembersSent: boolean
  /** Methods the node answers with an error. */
  broken: string[]
  /** The oldest block whose state the node still has. */
  oldestState: number
}
const hex = (n: number | bigint): Hex => `0x${n.toString(16)}`
const tx = (t: Mined) => ({ hash: t.hash, from: WALLET, nonce: hex(NONCE), to: t.to ?? BRIDGE, input: t.input ?? '0xdeadbeef', value: hex(t.value ?? 1000n), blockNumber: hex(t.block), blockHash: `0x${'22'.repeat(32)}`, transactionIndex: '0x0', gas: '0x5208', gasPrice: '0x1', type: '0x0', v: '0x1b', r: '0x1', s: '0x1' })

function world(over: Partial<World> = {}) {
  const w: World = { head: 100, finalized: 90, remembersSent: true, broken: [], oldestState: 0, ...over }
  const sent: Hex[] = []
  /** Nothing takes the place of a transaction that was not sent yet. */
  const mined = () => (sent.length > 0 ? w.mined : undefined)
  const minedIn = (n: number) => [mined()].filter((m) => m !== undefined).filter((m) => m.block === n).map(tx)
  const block = (n: number) => ({ number: hex(n), hash: `0x${'22'.repeat(32)}`, baseFeePerGas: '0x1', timestamp: '0x0', transactions: minedIn(n) })
  const blockOf = (tag: unknown) => (tag === 'finalized' ? w.finalized : typeof tag === 'string' && tag.startsWith('0x') ? Number(tag) : w.head)
  const receipt = (hash: unknown) => mined()?.hash === hash && { transactionHash: hash, status: mined()?.reverted ? '0x0' : '0x1', blockNumber: hex(mined()?.block ?? 0), blockHash: `0x${'22'.repeat(32)}`, logs: [], gasUsed: '0x1', cumulativeGasUsed: '0x1', effectiveGasPrice: '0x1', transactionIndex: '0x0', type: '0x2', from: WALLET, to: BRIDGE, contractAddress: null, logsBloom: `0x${'00'.repeat(256)}` }
  const known = (hash: unknown) => {
    const other = mined()
    if (other && other.hash === hash) return tx(other)
    const raw = w.remembersSent && sent.find((r) => keccak256(r) === hash)
    return raw ? { ...tx({ hash: keccak256(raw), block: 0 }), blockNumber: null, blockHash: null, transactionIndex: null } : null
  }
  const answers: Record<string, (params: unknown[]) => unknown> = {
    eth_chainId: () => hex(CHAIN.id),
    eth_blockNumber: () => hex(w.head),
    eth_gasPrice: () => '0x1',
    eth_maxPriorityFeePerGas: () => '0x1',
    eth_getBlockByNumber: ([tag]) => block(blockOf(tag)),
    eth_getTransactionCount: ([, tag]) => {
      if (blockOf(tag) < w.oldestState) throw new Error('missing trie node')
      return hex(blockOf(tag) >= (mined()?.block ?? Infinity) ? NONCE + 1 : NONCE)
    },
    eth_sendRawTransaction: ([raw]) => {
      sent.push(raw as Hex)
      return keccak256(raw as Hex)
    },
    eth_getTransactionReceipt: ([hash]) => receipt(hash) || null,
    eth_getTransactionByHash: ([hash]) => known(hash),
  }
  const fetchFn: FetchFn = (_, init) => {
    const { method, params, id } = JSON.parse(bodyText(init)) as { method: string; params: unknown[]; id: number }
    try {
      if (w.broken.includes(method) || !answers[method]) throw new Error(`no ${method}`)
      return Promise.resolve(jsonResponse({ jsonrpc: '2.0', id, result: answers[method](params) }))
    } catch (err) {
      return Promise.resolve(jsonResponse({ jsonrpc: '2.0', id, error: { code: -32602, message: (err as Error).message } }))
    }
  }
  /** Hashes the bridge was asked about. It knows only what was mined. */
  const asked: string[] = []
  const provider: BridgeProvider = {
    name: 'fake',
    traits: { nonCustodial: true, needsApiKey: false },
    getQuotes: () => Promise.resolve([]),
    buildActions: () => Promise.resolve([{ kind: 'evm-tx', chainKey: 'tst', to: BRIDGE, data: '0xdeadbeef', value: 1000n, gasLimit: 21_000n }]),
    getStatus: (txId) => {
      asked.push(txId)
      return txId === w.mined?.hash ? Promise.resolve({ state: 'done' }) : Promise.reject(new Error(`the bridge never saw ${txId}`))
    },
  }
  const store = memoryStore()
  const events: string[] = []
  const deps: TransferDeps = { store, provider, adapter: evmAdapter(CHAIN, { fetch: fetchFn }), onEvent: (_, m) => events.push(m), pollMs: 0, id: 't' }
  const start = () => executeQuote(quoteOf(requestOf(token('tst', 'USDC'), token('b', 'USDC'), 1000n)), 'main', signer, deps)
  const resume = () => pickUpTransfer('t', store, () => deps)
  const saved = async () => must(await getTransfer(store, 't'), 'a journal entry')
  return { w, sent, asked, events, store, deps, start, resume, saved }
}

/** Lets time pass until the promise settles; gives its error, or undefined when it went well. */
async function failureOf(t: TestContext, run: () => Promise<unknown>): Promise<Error | undefined> {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let end: { err?: Error } | undefined
  void run().then(() => (end = {}), (err: unknown) => (end = { err: err as Error }))
  for (let i = 0; i < 20_000 && !end; i++) {
    await new Promise((r) => setImmediate(r))
    if (i % 20 === 19) t.mock.timers.tick(1000)
  }
  t.mock.timers.reset()
  return must(end, 'an end').err
}

/** A transfer sent by an app that stopped before it saw any confirmation. */
async function sentThenClosed(t: TestContext, over: Partial<World> = {}) {
  const at = world(over)
  const err = await failureOf(t, at.start)
  assert.ok(err)
  assert.equal((await at.saved()).state, 'submitted')
  return at
}
const SPEED_UP: Mined = { hash: OTHER_HASH, block: 100 }
const CANCEL: Mined = { hash: OTHER_HASH, block: 80, to: WALLET, input: '0x', value: 0n }

// ---- sped up ----

await test('a sped-up transfer goes on with the new transaction, in the journal and towards the bridge', async () => {
  const at = world({ mined: SPEED_UP })
  const record = await at.start()
  assert.deepEqual([record.state, record.txId, at.asked], ['done', OTHER_HASH, [OTHER_HASH]])
  assert.equal((await at.saved()).txId, OTHER_HASH)
})

await test('a speed-up mined long before the app came back is found, though the node forgot the first transaction', async (t) => {
  const at = await sentThenClosed(t)
  Object.assign(at.w, { head: 5000, mined: { ...SPEED_UP, block: 1234 }, remembersSent: false })
  const record = await at.resume()
  assert.deepEqual([record?.state, record?.txId, at.sent.length], ['done', OTHER_HASH, 1])
})

await test('a speed-up that reverted moved nothing', async () => {
  const at = world({ mined: { ...SPEED_UP, reverted: true }, finalized: 100 })
  const record = await at.start()
  assert.deepEqual([record.state, record.returned, at.asked], ['failed', true, []])
})

await test('when the chain reorganises from the speed-up to yet another one, the transfer follows', async (t) => {
  const at = await sentThenClosed(t, { mined: SPEED_UP, broken: ['eth_getTransactionReceipt'] })
  const old = await at.saved()
  await at.store.set('journal/t.json', JSON.stringify({ ...old, txId: OTHER_HASH }))
  Object.assign(at.w, { mined: { hash: SECOND_HASH, block: 101 }, head: 102, broken: [], remembersSent: false })
  assert.equal((await at.resume())?.txId, SECOND_HASH)
})

// ---- cancelled, or another transaction ----

const OTHERS: [string, Partial<Mined>][] = [
  ['cancelled', {}],
  ['replaced by a payment to somebody else', { to: '0x8888888888888888888888888888888888888888', input: '0xdeadbeef', value: 1000n }],
  ['replaced by other calldata', { to: BRIDGE, input: '0xdeadbeee', value: 1000n }],
  ['replaced by another amount', { to: BRIDGE, input: '0xdeadbeef', value: 999n }],
]
for (const [what, other] of OTHERS) {
  await test(`a transfer ${what} ends as not sent, and the bridge is not asked`, async () => {
    const at = world({ mined: { ...CANCEL, ...other } })
    const record = await at.start()
    assert.deepEqual([record.state, nothingLeftWallet(await at.saved()), at.asked], ['failed', true, []])
    assert.match(record.error ?? '', /nothing of this transfer was sent/i)
  })
}

await test('a cancellation that is not final yet is no proof: the transfer stays submitted until it is', async (t) => {
  const at = world({ mined: { ...CANCEL, block: 95 } })
  assert.match((await failureOf(t, at.start))?.message ?? '', /not final yet/)
  assert.equal(nothingLeftWallet(await at.saved()), false)
  at.w.finalized = 95
  t.mock.timers.reset()
  assert.equal(await at.resume(), undefined)
  assert.equal(at.sent.length, 1)
})

await test('a cancellation that a reorganisation undid does not end the transfer', async (t) => {
  const at = world({ mined: { ...CANCEL, block: 95 } })
  await failureOf(t, at.start)
  const own = keccak256(must(at.sent[0], 'a broadcast'))
  Object.assign(at.w, { mined: { hash: own, block: 96 }, finalized: 99 })
  assert.equal((await at.resume())?.state, 'done')
})

await test('a replacement that left its block again is looked for anew while waiting', async (t) => {
  const at = world({ mined: { ...CANCEL, block: 95 } })
  const waiting = failureOf(t, at.start)
  while (!at.sent[0]) await new Promise((r) => setImmediate(r))
  for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r))
  Object.assign(at.w, { mined: { hash: SECOND_HASH, block: 96 }, finalized: 99 })
  assert.equal(await waiting, undefined)
  assert.equal((await at.saved()).txId, SECOND_HASH)
})

// ---- reverted ----

/** A transfer whose own transaction is in block 95, reverted, while only block 90 is final. */
async function revertedInNewBlock(t: TestContext) {
  const at = await sentThenClosed(t)
  const own = keccak256(must(at.sent[0], 'a broadcast'))
  at.w.mined = { hash: own, block: 95, reverted: true }
  return { ...at, own }
}

await test('a revert that is not final yet does not free the money for a second try', async (t) => {
  const at = await revertedInNewBlock(t)
  assert.match((await failureOf(t, at.resume))?.message ?? '', /reverted, but that is not certain to stay so: its block is not final yet.*nothing is sent again/s)
  assert.deepEqual([(await at.saved()).state, nothingLeftWallet(await at.saved())], ['submitted', false])
})

await test('a reverted transfer that succeeds after a reorganisation is done, and was sent once', async (t) => {
  const at = await revertedInNewBlock(t)
  await failureOf(t, at.resume)
  Object.assign(at.w, { mined: { hash: at.own, block: 96 }, finalized: 99 })
  assert.deepEqual([(await at.resume())?.state, at.sent.length], ['done', 1])
})

await test('a revert in a final block moved nothing, so the transfer may start again', async (t) => {
  const at = await revertedInNewBlock(t)
  at.w.finalized = 95
  assert.equal(await at.resume(), undefined)
  assert.equal(nothingLeftWallet(await at.saved()), true)
})

await test('a revert stays open while the node cannot say what is final', async (t) => {
  const at = await revertedInNewBlock(t)
  at.w.broken = ['eth_getBlockByNumber']
  assert.match((await failureOf(t, at.resume))?.message ?? '', /reverted, but that is not certain/)
  assert.equal((await at.saved()).state, 'submitted')
})

// ---- two identical transfers, one nonce ----

/** Adds a second, later transfer "u" that does the same with the same nonce, and gives what resuming it does. */
async function withTwin(at: Awaited<ReturnType<typeof sentThenClosed>>, txId?: Hex) {
  const first = await at.saved()
  await at.store.set('journal/u.json', JSON.stringify({ ...first, id: 'u', createdAt: new Date(Date.parse(first.createdAt) + 1000).toISOString(), txId: txId ?? first.txId } satisfies TransferRecord))
  return { resumeTwin: () => pickUpTransfer('u', at.store, () => at.deps), twin: async () => must(await getTransfer(at.store, 'u'), 'the second entry') }
}

await test('of two identical transfers with one nonce only the one that landed is done; the other sent nothing', async (t) => {
  const at = await sentThenClosed(t)
  const { resumeTwin, twin } = await withTwin(at, SECOND_HASH)
  at.w.mined = { hash: keccak256(must(at.sent[0], 'a broadcast')), block: 80 }
  assert.equal(await resumeTwin(), undefined)
  assert.match((await twin()).error ?? '', /belongs to another transfer.*Nothing of this transfer was sent/)
  assert.equal((await at.resume())?.state, 'done')
})

await test('the other one stays open until the one that landed is final', async (t) => {
  const at = await sentThenClosed(t)
  const { resumeTwin, twin } = await withTwin(at, SECOND_HASH)
  at.w.mined = { hash: keccak256(must(at.sent[0], 'a broadcast')), block: 95 }
  assert.match((await failureOf(t, resumeTwin))?.message ?? '', /not final yet/)
  assert.deepEqual([(await twin()).state, (await twin()).txId], ['submitted', SECOND_HASH])
})

await test('two identical transfers do not both go on with the same speed-up', async (t) => {
  const at = await sentThenClosed(t)
  const { resumeTwin } = await withTwin(at, SECOND_HASH)
  at.w.mined = { ...SPEED_UP, block: 80 }
  const ends = await Promise.all([at.resume(), resumeTwin()])
  assert.deepEqual(ends.map((r) => r?.state).sort(), ['done', undefined])
})

await test('two identical transfers that are one and the same transaction are one payment, that of the first', async (t) => {
  const at = await sentThenClosed(t)
  const { resumeTwin, twin } = await withTwin(at)
  at.w.mined = { hash: keccak256(must(at.sent[0], 'a broadcast')), block: 100 }
  assert.equal(await resumeTwin(), undefined)
  assert.match((await twin()).error ?? '', /payment of an identical transfer/)
  assert.equal((await at.resume())?.state, 'done')
})

// ---- what is no proof ----

const UNCLEAR: [string, Partial<World>][] = [
  ['the node cannot say what is final', { mined: CANCEL, broken: ['eth_getBlockByNumber'] }],
  ['the node no longer has the state to find the other transaction', { mined: CANCEL, oldestState: 99 }],
  ['the nonce is still free', {}],
  ['the receipts cannot be read', { mined: CANCEL, broken: ['eth_getTransactionReceipt'] }],
]
for (const [what, change] of UNCLEAR) {
  await test(`the transfer stays submitted when ${what}`, async (t) => {
    const at = await sentThenClosed(t)
    Object.assign(at.w, change)
    assert.match((await failureOf(t, at.resume))?.message ?? '', /is not confirmed.*it is not sent again/s)
    assert.deepEqual([(await at.saved()).state, at.sent.length], ['submitted', 1])
  })
}

// ---- the journal ----

await test('the journal keeps what is needed to recognise a replacement', async () => {
  const at = world({ mined: SPEED_UP })
  await at.start()
  const nonce = parseTransaction(must(at.sent[0], 'a broadcast')).nonce
  assert.deepEqual((await at.saved()).sentDetails, { from: WALLET, nonce, to: BRIDGE, data: '0xdeadbeef', value: '1000' })
})

/** The entry as a version without `sentDetails` wrote it. */
async function asOlderVersion(at: ReturnType<typeof world>) {
  const { sentDetails: _, ...old } = await at.saved()
  await at.store.set('journal/t.json', JSON.stringify(old satisfies TransferRecord))
}

await test('an entry of an older version is completed from the node while that still knows the transaction', async (t) => {
  const at = await sentThenClosed(t)
  await asOlderVersion(at)
  at.w.mined = CANCEL
  assert.equal(await at.resume(), undefined)
})

await test('an entry of an older version whose transaction the node forgot stays submitted', async (t) => {
  const at = await sentThenClosed(t)
  await asOlderVersion(at)
  Object.assign(at.w, { mined: CANCEL, remembersSent: false })
  assert.match((await failureOf(t, at.resume))?.message ?? '', /is not confirmed/)
  assert.equal((await at.saved()).state, 'submitted')
})
