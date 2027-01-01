// A sent Solana transaction that is in no block: when the transfer may start again, and when that is not certain.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { getTransferSolInstruction } from '@solana-program/system'
import {
  address,
  appendTransactionMessageInstructions,
  blockhash,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  lamports,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageLifetimeUsingDurableNonce,
  type Nonce,
} from '@solana/kit'
import { bodyText, jsonResponse, memoryStore, must, quoteOf, requestOf, token, urlOf } from '../../../testing/kit.ts'
import { privateKeyToAccount } from 'viem/accounts'
import { BUILTIN_CHAINS, executeQuote, getTransfer, nothingLeftWallet, pickUpTransfer, solanaAdapter, walletAddresses, type Action, type BridgeProvider, type FetchFn, type Signer, type TransferDeps } from '../src/index.ts'

const FIRST = 'first.node'
const SECOND = 'second.node'
const solana = { ...must(BUILTIN_CHAINS.find((c) => c.key === 'sold'), 'Solana devnet'), rpcUrls: [`https://${FIRST}`, `https://${SECOND}`] }
const signer: Signer = { evm: privateKeyToAccount(`0x${'11'.repeat(32)}`), seed: new Uint8Array(64).fill(7) }
const PAYER = address(must(walletAddresses(signer).sol, 'a Solana address'))
const RECIPIENT = address('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM')
const BLOCKHASH = blockhash('4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi')

type Status = { err: unknown; confirmationStatus: string } | null
interface Node {
  /** The slot this node has come to; for it, that slot is final. */
  slot: number
  /** The oldest block it keeps. */
  oldest: number
  status: Status
  down?: boolean
  /** Whether it answers several calls in one request. */
  batch: boolean
  /** Several nodes share its address, and the calls of one request are spread over them: another one keeps all blocks. */
  spread?: boolean
  /** By how many slots its knowledge of transactions lags. */
  lag?: number
}
const SENT_AT = 1000
/** From this slot on the blockhash is no longer valid. */
const EXPIRED_AT = 1151

const transfer: Action = { kind: 'solana-transfer', chainKey: 'sold', to: RECIPIENT, amount: 1n }

function world(action: Action = transfer) {
  const node = (): Node => ({ slot: SENT_AT, oldest: 0, status: null, batch: true })
  const nodes: Record<string, Node> = { [FIRST]: node(), [SECOND]: node() }
  const sent: string[] = []
  let asked = 0
  const answer = (n: Node, method: string, params: unknown[]): unknown => {
    const context = { slot: n.slot }
    switch (method) {
      case 'getIdentity':
        return { identity: n.spread ? `node ${String(asked++ % 2)}` : 'node' }
      case 'getLatestBlockhash':
        return { context, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 150 } }
      case 'isBlockhashValid':
        // Blocks are confirmed some 30 slots before they are final.
        return { context, value: params[0] === BLOCKHASH && n.slot >= SENT_AT && n.slot + ((params[1] as { commitment: string }).commitment === 'finalized' ? 0 : 30) < EXPIRED_AT }
      case 'getFirstAvailableBlock':
        return n.spread ? 0 : n.oldest
      case 'getSignatureStatuses':
        return { context: { slot: n.slot - (n.lag ?? 0) }, value: [n.status] }
      case 'sendTransaction':
        sent.push(String(params[0]))
        return getSignatureFromTransaction(getTransactionDecoder().decode(getBase64Encoder().encode(String(params[0]))))
      default:
        return undefined
    }
  }
  const fetchFn: FetchFn = (input, init) => {
    const n = must(nodes[urlOf(input).host], 'a node')
    if (n.down) return Promise.reject(new TypeError('fetch failed'))
    const body = JSON.parse(bodyText(init)) as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[]
    if (!Array.isArray(body)) return Promise.resolve(jsonResponse({ id: body.id, result: answer(n, body.method, body.params) }))
    if (!n.batch) return Promise.resolve(jsonResponse({ id: null, error: { code: -32600, message: 'invalid request' } }))
    return Promise.resolve(jsonResponse(body.map((c) => ({ id: c.id, result: answer(n, c.method, c.params) })).reverse()))
  }
  const provider: BridgeProvider = {
    name: 'fake',
    traits: { nonCustodial: true, needsApiKey: false },
    getQuotes: () => Promise.resolve([]),
    buildActions: () => Promise.resolve([action]),
    getStatus: () => Promise.resolve({ state: 'done' }),
  }
  const store = memoryStore()
  const deps: TransferDeps = { store, provider, adapter: solanaAdapter(solana, { fetch: fetchFn }), onEvent: () => undefined, pollMs: 0, id: 't' }
  return {
    nodes,
    sent,
    store,
    start: () => executeQuote(quoteOf(requestOf(token('sold', 'SOL', 9), token('b', 'USDC'), 1n)), 'main', signer, deps),
    resume: () => pickUpTransfer('t', store, () => deps),
    saved: async () => must(await getTransfer(store, 't'), 'a journal entry'),
    everyNode: (change: Partial<Node>) => Object.values(nodes).forEach((n) => Object.assign(n, change)),
  }
}
type World = ReturnType<typeof world>

/** Lets time pass until the promise settles; gives its result or its error. */
async function endOf<T>(t: TestContext, run: () => Promise<T>): Promise<T | Error> {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let end: { result: T | Error } | undefined
  void run().then(
    (result) => (end = { result }),
    (err: unknown) => (end = { result: err as Error }),
  )
  for (let i = 0; i < 20_000 && !end; i++) {
    await new Promise((r) => setImmediate(r))
    if (i % 5 === 4) t.mock.timers.tick(1000)
  }
  t.mock.timers.reset()
  return must(end, 'an end').result
}

/** A transfer whose transaction was sent and seen nowhere until the app gave up waiting. */
async function sentAndUnseen(t: TestContext, action?: Action): Promise<World> {
  const at = world(action)
  assert.match(String(await endOf(t, at.start)), /was not seen on Solana Devnet after waiting/)
  assert.equal((await at.saved()).state, 'submitted')
  return at
}
async function assertStaysSubmitted(t: TestContext, at: World) {
  assert.match(String(await endOf(t, at.resume)), /was not seen on Solana Devnet after waiting/)
  const record = await at.saved()
  assert.deepEqual([record.state, nothingLeftWallet(record), at.sent.length], ['submitted', false, 1])
}
const LATER = { slot: EXPIRED_AT + 1 }

// ---- certain ----

await test('a transfer that never landed may start again on resume, once its blockhash has expired', async (t) => {
  const at = await sentAndUnseen(t)
  at.everyNode(LATER)
  assert.equal(await endOf(t, at.resume), undefined)
  const record = await at.saved()
  assert.deepEqual([record.state, record.returned, nothingLeftWallet(record)], ['failed', true, true])
  assert.match(record.error ?? '', /never landed on Solana Devnet and no longer can/)
})

await test('a blockhash that expires during the wait ends the transfer without a resume', async (t) => {
  const at = world()
  const end = endOf(t, at.start)
  while (at.sent.length === 0) await new Promise((r) => setImmediate(r))
  at.everyNode(LATER)
  const record = await end
  assert.ok(!(record instanceof Error))
  assert.deepEqual([record.state, record.returned], ['failed', true])
})

await test('one node that proves it is enough when the other cannot answer', async (t) => {
  const at = await sentAndUnseen(t)
  at.everyNode(LATER)
  const { [SECOND]: second } = at.nodes
  must(second, 'a node').batch = false
  assert.equal(await endOf(t, at.resume), undefined)
})

/** A route source's transaction with the given lifetime, still without the wallet's signature. */
async function builtElsewhere(durable: boolean): Promise<Action> {
  const source = createNoopSigner(PAYER)
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(source, m),
    (m) => appendTransactionMessageInstructions([getTransferSolInstruction({ source, destination: RECIPIENT, amount: lamports(1n) })], m),
  )
  const signed = durable
    ? await partiallySignTransactionMessageWithSigners(setTransactionMessageLifetimeUsingDurableNonce({ nonce: BLOCKHASH as string as Nonce, nonceAccountAddress: RECIPIENT, nonceAuthorityAddress: PAYER }, message))
    : await partiallySignTransactionMessageWithSigners(setTransactionMessageLifetimeUsingBlockhash({ blockhash: BLOCKHASH, lastValidBlockHeight: 0n }, message))
  return { kind: 'solana-tx', chainKey: 'sold', transaction: getBase64EncodedWireTransaction(signed) }
}

await test('a transaction built by a route source expires by its own blockhash', async (t) => {
  const at = await sentAndUnseen(t, await builtElsewhere(false))
  at.everyNode(LATER)
  assert.equal(await endOf(t, at.resume), undefined)
})

await test('a transaction that only another node still knows is confirmed by that one', async (t) => {
  const at = await sentAndUnseen(t)
  at.everyNode({ ...LATER, oldest: LATER.slot })
  must(at.nodes[SECOND], 'a node').status = { err: null, confirmationStatus: 'finalized' }
  const record = await endOf(t, at.resume)
  assert.equal(record instanceof Error ? record : record?.state, 'done')
})

// ---- not certain ----

const UNCLEAR: [string, (at: World) => void][] = [
  ['the blockhash is still valid', (at) => at.everyNode({ slot: EXPIRED_AT - 1 })],
  ['the nodes are behind the slot it was sent at, so they do not know the blockhash yet', (at) => at.everyNode({ slot: SENT_AT - 1 })],
  ['the nodes no longer keep the blocks it may be in', (at) => at.everyNode({ ...LATER, oldest: SENT_AT + 1 })],
  ['no node answers the questions together', (at) => at.everyNode({ ...LATER, batch: false })],
  [
    'another node has seen it in a block that is not confirmed',
    (at) => {
      at.everyNode(LATER)
      must(at.nodes[SECOND], 'a node').status = { err: null, confirmationStatus: 'processed' }
    },
  ],
]
for (const [why, change] of UNCLEAR) {
  await test(`the transfer stays submitted when ${why}`, async (t) => {
    const at = await sentAndUnseen(t)
    change(at)
    await assertStaysSubmitted(t, at)
  })
}

await test('failing nodes prove nothing', async (t) => {
  const at = await sentAndUnseen(t)
  at.everyNode({ ...LATER, down: true })
  assert.ok((await endOf(t, at.resume)) instanceof Error)
  assert.equal((await at.saved()).state, 'submitted')
})

await test('a transaction with a durable nonce never expires', async (t) => {
  const at = await sentAndUnseen(t, await builtElsewhere(true))
  assert.equal((await at.saved()).sentDetails, undefined)
  at.everyNode(LATER)
  await assertStaysSubmitted(t, at)
})

await test('an entry of an older version, without the blockhash, stays submitted', async (t) => {
  const at = await sentAndUnseen(t)
  const { sentDetails: _, ...old } = await at.saved()
  await at.store.set('journal/t.json', JSON.stringify(old))
  at.everyNode(LATER)
  await assertStaysSubmitted(t, at)
})

await test('a failure in a block that is not confirmed is no failure yet', async (t) => {
  const at = world()
  at.everyNode({ status: { err: { InstructionError: [0, 'Custom'] }, confirmationStatus: 'processed' } })
  assert.ok((await endOf(t, at.start)) instanceof Error)
  assert.equal(nothingLeftWallet(await at.saved()), false)
})

await test('a transfer is sent all the same when no node confirms its blockhash', async (t) => {
  const at = world()
  at.everyNode({ slot: EXPIRED_AT, status: { err: null, confirmationStatus: 'confirmed' } })
  const record = await endOf(t, at.start)
  assert.ok(!(record instanceof Error))
  assert.deepEqual([record.state, record.sentDetails, at.sent.length], ['done', undefined, 1])
})

// ---- several nodes behind one address ----

await test('answers that come from different nodes behind one address prove nothing', async (t) => {
  const at = await sentAndUnseen(t)
  // Neither keeps blocks that old any more; behind the first address, another node says that it does.
  at.everyNode({ ...LATER, oldest: SENT_AT + 1 })
  must(at.nodes[FIRST], 'a node').spread = true
  await assertStaysSubmitted(t, at)
})

await test('a node that misses the transaction only once does not make it gone', async (t) => {
  const at = await sentAndUnseen(t)
  at.everyNode(LATER)
  must(at.nodes[SECOND], 'a node').batch = false
  const first = must(at.nodes[FIRST], 'a node')
  // The single lookup before the proof and the proof itself both miss it.
  let misses = 2
  Object.defineProperty(first, 'status', { get: () => (misses-- > 0 ? null : { err: null, confirmationStatus: 'finalized' }) })
  assert.equal((await endOf(t, at.resume) as { state?: string }).state, 'done')
  assert.equal(at.sent.length, 1)
})

// ---- a node that is not far enough ----

await test('an expiry that is not final yet proves nothing', async (t) => {
  const at = await sentAndUnseen(t)
  at.everyNode({ slot: EXPIRED_AT - 10 })
  await assertStaysSubmitted(t, at)
})

await test('a node whose knowledge of transactions lags behind the expiry proves nothing', async (t) => {
  const at = await sentAndUnseen(t)
  at.everyNode({ ...LATER, lag: 5 })
  await assertStaysSubmitted(t, at)
})
