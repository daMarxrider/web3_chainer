// When a stopped leg may be sent again: only when the money is known to be in the wallet.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { jsonResponse, memoryStore, must, quoteOf, token, urlOf } from '../../../testing/kit.ts'
import { cctpProvider, defaultSettings, getTransfer, listPipelines, newPipeline, NotSentError, runPipeline, stoppedText, type BridgeProvider, type Chain, type ChainAdapter, type PipelineDeps, type PipelineLeg, type PipelineRecord, type Signer, type TransferRecord, type TransferStatus } from '../src/index.ts'

// ---- fixtures ----

const ME = '0x1111111111111111111111111111111111111111'
const A = token('a', 'USDC')
const B = token('b', 'USDC')
const chain = (key: string, id: number): Chain => ({ family: 'evm', key, id, name: key, nativeSymbol: 'ETH', rpcUrls: [], testnet: false })

interface World {
  /** What the bridge answers from now on. */
  status: TransferStatus
  /** Whether the source transaction is mined without reverting. */
  confirmed: boolean
  sendError?: Error
}

/** One bridge from A to B and a wallet that holds plenty, so nothing but the rules stops a second payment. */
function world(initial: Partial<World> = {}) {
  const w: World = { status: { state: 'done', receivedAmount: 990_000n }, confirmed: true, ...initial }
  const counts = { sends: 0, statusChecks: 0 }
  const provider: BridgeProvider = {
    name: 'fake',
    traits: { nonCustodial: true, needsApiKey: false },
    getQuotes: (request) => Promise.resolve([quoteOf(request)]),
    buildActions: (q) => Promise.resolve([{ kind: 'evm-tx', chainKey: q.request.from.chainKey, to: ME, data: '0x', value: 0n }]),
    getStatus: () => {
      counts.statusChecks++
      return Promise.resolve(w.status)
    },
  }
  const adapter: ChainAdapter = {
    chain: chain('a', 1),
    validateAddress: () => true,
    getBalances: (_, tokens) => Promise.resolve(tokens.map(() => 500_000_000n)),
    prepare: () => Promise.resolve(),
    sendCost: () => Promise.resolve(1n),
    send: () => {
      counts.sends++
      return w.sendError ? Promise.reject(w.sendError) : Promise.resolve(`0xtx${String(counts.sends)}`)
    },
    waitForConfirmation: () => Promise.resolve(w.confirmed),
  }
  const store = memoryStore()
  const deps: PipelineDeps = { store, providers: [provider], settings: defaultSettings, signer: {} as Signer, adapterFor: () => adapter, onEvent: () => undefined, pollMs: 0 }
  return { w, counts, deps, store }
}
const oneLeg = () => newPipeline('main', ME, [{ from: A, to: B, amount: '1000000', toAddress: ME }])
const firstLeg = (record: PipelineRecord): PipelineLeg => must(record.legs[0], 'a leg')

/** Runs a leg to its first stop, then resumes it with the world changed. */
async function stopThenResume(first: Partial<World>, later: Partial<World> = {}) {
  const at = world(first)
  const record = await runPipeline(oneLeg(), at.deps)
  const stopped = must(firstLeg(record).error, 'a reason')
  Object.assign(at.w, later)
  const resumed = await runPipeline(record, at.deps)
  return { ...at, stopped, resumed }
}

// ---- the money left, then the bridge failed ----

const BRIDGE_FAILED: TransferStatus = { state: 'failed', detail: 'NOT_PROCESSABLE_REFUND_NEEDED' }

await test('a leg whose bridge failed after the money left is not sent again on resume', async () => {
  const { counts, resumed } = await stopThenResume({ status: BRIDGE_FAILED })
  assert.deepEqual([resumed.state, counts.sends], ['failed', 1])
})

await test('the reason names the transaction and says that the money is not known to be back', async () => {
  const { stopped, resumed } = await stopThenResume({ status: BRIDGE_FAILED })
  const expected = 'NOT_PROCESSABLE_REFUND_NEEDED. The money left the wallet (transaction 0xtx1) and is not known to be back in it, so this leg is not sent again. Resuming only asks the bridge again; to pay again, start a new transfer.'
  assert.deepEqual([stopped, firstLeg(resumed).error], [expected, expected])
})

/** How a run ends whose first leg arrived and whose second one stops. */
async function secondLegStops(how: Partial<World>): Promise<string> {
  const at = world(how)
  const record = newPipeline('main', ME, [{ from: A, to: B, amount: '1000000', toAddress: ME }, { from: B, to: A, amount: 'all', toAddress: ME }])
  Object.assign(firstLeg(record), { state: 'done', received: '1000000' })
  return stoppedText(await runPipeline(record, at.deps))
}

await test('a run whose later leg left the wallet does not say that the funds are in it', async () => {
  assert.equal(await secondLegStops({ status: BRIDGE_FAILED }), 'Stopped at leg 2. Earlier legs are complete. What this leg sent has left the wallet, or may have, and is not known to be back.')
  // The node failed while sending: nobody knows whether it went out.
  assert.match(await secondLegStops({ sendError: new Error('timeout') }), /has left the wallet, or may have/)
})

await test('a run whose later leg moved nothing says that the funds are in the wallet', async () => {
  assert.equal(await secondLegStops({ confirmed: false }), 'Stopped at leg 2. Earlier legs are complete and their funds are in your wallet.')
})

/** A run whose first leg arrived, as versions without the "expected" mark saved it, with that leg's journal entry. */
async function oldRun(entry: string): Promise<{ at: ReturnType<typeof world>; record: PipelineRecord }> {
  const at = world()
  const record = newPipeline('main', ME, [{ from: A, to: B, amount: '1000000', toAddress: ME }, { from: B, to: A, amount: 'all', toAddress: ME }])
  Object.assign(firstLeg(record), { state: 'done', received: '1000000', transferId: 'old' })
  record.state = 'failed'
  await at.store.set(`pipelines/${record.id}.json`, JSON.stringify(record))
  await at.store.set('journal/old.json', entry)
  return { at, record }
}

await test('a journal entry that cannot be read is named and does not hide the runs', async () => {
  for (const entry of ['{"id":', '', 'null']) {
    const { at } = await oldRun(entry)
    const leg = firstLeg(must((await listPipelines(at.store)).runs[0], 'the run'))
    assert.deepEqual([leg.receivedIsEstimate, leg.unreadable], [true, 'The journal entry journal/old.json cannot be read'])
  }
})

await test('the amount an old run only expected stays expected when the run is resumed', async () => {
  const { at, record } = await oldRun(JSON.stringify({ id: 'old', state: 'done', expectedAmount: '1000000' }))
  // 5 % less than expected arrived.
  const adapter = at.deps.adapterFor('a')
  at.deps.adapterFor = () => ({ ...adapter, getBalances: (_, tokens) => Promise.resolve(tokens.map(() => 950_000n)) })
  const done = await runPipeline(must((await listPipelines(at.store)).runs[0], 'the run'), at.deps)
  assert.deepEqual([done.id, done.state, firstLeg(done).receivedIsEstimate, at.counts.sends], [record.id, 'done', true, 1])
})

await test('a leg whose journal entry cannot be read is not sent again and counts as possibly gone', async () => {
  for (const entry of ['{"id":', '']) {
    const at = world({ confirmed: false })
    const record = await runPipeline(oneLeg(), at.deps)
    await at.store.set(`journal/${must(firstLeg(record).transferId, 'a transfer')}.json`, entry)
    at.w.confirmed = true
    const again = await runPipeline(record, at.deps)
    assert.deepEqual([again.state, at.counts.sends, firstLeg(again).mayHaveLeft], ['failed', 1, true])
    assert.match(firstLeg(again).error ?? '', /^The journal entry journal\/.*\.json cannot be read, so it is unclear whether this leg was sent/)
    assert.match(stoppedText(again), /has left the wallet, or may have/)
  }
})

await test('a delivery that came in after the bridge had failed finishes the leg on resume', async () => {
  const { counts, resumed } = await stopThenResume({ status: BRIDGE_FAILED }, { status: { state: 'done', receivedAmount: 990_000n } })
  assert.deepEqual([resumed.state, firstLeg(resumed).received, counts.sends], ['done', '990000', 1])
})

await test('a refund that came in after the bridge had failed lets the leg start again', async () => {
  const at = world({ status: BRIDGE_FAILED })
  const record = await runPipeline(oneLeg(), at.deps)
  at.w.status = { state: 'failed', detail: 'refunded', returned: true }
  const again = await runPipeline(record, at.deps)
  // Asked again, the bridge reports the refund, so the leg is sent a second time (and refunded once more here).
  assert.deepEqual([again.state, at.counts.sends], ['failed', 2])
})

await test('a leg whose deposit was refunded is sent again on resume', async () => {
  const { counts, resumed } = await stopThenResume({ status: { state: 'failed', detail: 'refunded', returned: true } }, { status: { state: 'done' } })
  assert.deepEqual([resumed.state, counts.sends], ['done', 2])
})

await test('a leg whose transaction reverted is sent again on resume', async () => {
  const { counts, resumed } = await stopThenResume({ confirmed: false }, { confirmed: true })
  assert.deepEqual([resumed.state, counts.sends], ['done', 2])
})

await test('USDC burned by CCTP whose forwarding failed is not burned a second time', async () => {
  const iris: typeof fetch = (input) => {
    if (urlOf(input).host === 'gas.node') return Promise.resolve(jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x3b9aca00' }))
    const fees = [{ finalityThreshold: 1000, minimumFee: 1.3, forwardFee: { low: 1, med: 2, high: 3 } }]
    return Promise.resolve(jsonResponse(urlOf(input).pathname.includes('/fees/') ? fees : { messages: [{ status: 'complete', forwardState: 'FAILED' }] }))
  }
  const usdc = (chainKey: string, address: string) => ({ chainKey, address, symbol: 'USDC', decimals: 6 })
  const at = world()
  const deps = { ...at.deps, providers: [cctpProvider(iris, [{ ...chain('bas', 8453), nativePriceUsd: 1000, rpcUrls: ['https://gas.node'] }, chain('arb', 42161)])] }
  const record = newPipeline('main', ME, [{ from: usdc('bas', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'), to: usdc('arb', '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'), amount: '100000000', toAddress: ME }], ['cctp'])
  await runPipeline(record, deps)
  await runPipeline(record, deps)
  assert.equal(at.counts.sends, 1)
})

// ---- journals written by older versions, which had no "returned" ----

/** A stopped run as an older version left it on disk, resumed. */
async function resumeOldJournal(transfer: Partial<TransferRecord>, now: Partial<World> = {}) {
  const at = world(now)
  const record = oneLeg()
  Object.assign(firstLeg(record), { state: 'failed', transferId: 'old' })
  const old = { id: 'old', createdAt: '2026-11-20T10:00:00.000Z', wallet: 'main', provider: 'fake', tool: 'bridge', from: A, to: B, amount: '1000000', expectedAmount: '990000', fromAddress: ME, toAddress: ME, statusRef: {}, state: 'failed', ...transfer }
  await at.store.set('journal/old.json', JSON.stringify(old))
  return { ...at, resumed: await runPipeline(record, at.deps) }
}

await test('an old journal entry that failed with a transaction id is asked about, not sent again', async () => {
  const { counts, resumed } = await resumeOldJournal({ txId: '0xold', error: 'The bridge reported a failure' }, { status: BRIDGE_FAILED })
  assert.deepEqual([resumed.state, counts.sends, counts.statusChecks], ['failed', 0, 1])
})

await test('an old journal entry whose transaction reverted is checked on the chain and sent again', async () => {
  const { deps, store, counts, w } = await resumeOldJournal({ txId: '0xold' }, { confirmed: false })
  assert.equal(counts.sends, 1)
  assert.equal((await getTransfer(store, 'old'))?.returned, true)
  w.confirmed = true
  assert.equal((await runPipeline(oneLeg(), deps)).state, 'done')
})

await test('an old journal entry that failed before anything was sent starts again', async () => {
  const { counts, resumed } = await resumeOldJournal({ error: 'Token approval reverted' })
  assert.deepEqual([resumed.state, counts.sends], ['done', 1])
})

// ---- a send that certainly did not go out ----

await test('a send refused before anything went out is tried again on resume', async () => {
  const { counts, stopped, resumed } = await stopThenResume({ sendError: new NotSentError('insufficient funds for gas') }, { sendError: undefined })
  assert.deepEqual([stopped, resumed.state, counts.sends], ['insufficient funds for gas', 'done', 2])
})

await test('a send whose outcome is unclear is never tried again, and the reason is kept', async () => {
  const { counts, resumed } = await stopThenResume({ sendError: new Error('nonce too low') }, { sendError: undefined })
  assert.equal(counts.sends, 1)
  assert.match(must(firstLeg(resumed).error, 'a reason'), /while sending this leg \(nonce too low\), so it is unclear whether the transaction went out/)
})
