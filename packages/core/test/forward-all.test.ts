// A later leg forwards all that the leg before delivered, also when the node's balance lags behind.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { memoryStore, must, quoteOf, token } from '../../../testing/kit.ts'
import { defaultSettings, listPipelines, newPipeline, runPipeline, type BridgeProvider, type ChainAdapter, type PipelineDeps, type PipelineLeg, type Signer } from '../src/index.ts'

const ME = '0x1111111111111111111111111111111111111111'
const [A, B, C] = [token('a', 'USDC'), token('b', 'USDC'), token('c', 'USDC')]
const DELIVERED = 100_000_000n

/**
 * A run A > B > C whose first leg has already delivered 100 USDC on B. `balances` are the answers of B's node
 * in turn (the last one repeats).
 */
async function forward(balances: bigint[], first: Partial<PipelineLeg> = {}, second: Partial<PipelineLeg> = {}) {
  const sent: bigint[] = []
  let reads = 0
  const provider: BridgeProvider = {
    name: 'fake',
    traits: { nonCustodial: true, needsApiKey: false },
    getQuotes: (request) => Promise.resolve([quoteOf(request)]),
    buildActions: (q) => Promise.resolve([{ kind: 'evm-tx', chainKey: q.request.from.chainKey, to: ME, data: '0x', value: q.request.amount }]),
    getStatus: () => Promise.resolve({ state: 'done' }),
  }
  const adapter: ChainAdapter = {
    chain: { family: 'evm', key: 'b', id: 2, name: 'b', nativeSymbol: 'ETH', rpcUrls: [], testnet: false },
    validateAddress: () => true,
    getBalances: () => Promise.resolve([must(balances[Math.min(reads++, balances.length - 1)], 'a balance')]),
    prepare: () => Promise.resolve(),
    sendCost: () => Promise.resolve(1n),
    send: (action) => {
      if (action.kind === 'evm-tx') sent.push(action.value)
      return Promise.resolve('0xtx')
    },
    waitForConfirmation: () => Promise.resolve(true),
  }
  const record = newPipeline('main', ME, [
    { from: A, to: B, amount: '100000000', toAddress: ME },
    { from: B, to: C, amount: 'all', toAddress: ME },
  ])
  Object.assign(must(record.legs[0], 'leg 1'), { state: 'done', received: String(DELIVERED), ...first })
  Object.assign(must(record.legs[1], 'leg 2'), second)
  const deps: PipelineDeps = { store: memoryStore(), providers: [provider], settings: defaultSettings, signer: {} as Signer, adapterFor: () => adapter, onEvent: () => undefined, pollMs: 0 }
  await runPipeline(record, deps)
  return { deps, sent, state: record.state, error: must(record.legs[1], 'leg 2').error, record }
}

await test('a balance that shows the arrival only later is waited for, and all of it is forwarded', async () => {
  const { sent, state } = await forward([1_000_000n, 1_000_000n, 101_000_000n])
  assert.deepEqual([state, sent], ['done', [DELIVERED]])
})

await test('a balance that never shows the arrival stops the leg with both amounts, and nothing is sent', async () => {
  const { sent, state, error } = await forward([1_000_000n])
  assert.deepEqual([state, sent], ['failed', []])
  assert.equal(error, 'The leg before delivered 100 USDC, but the wallet shows only 1 USDC on b. Nothing was sent. Resume once all of it shows, or start a new transfer from there.')
})

await test('a balance rounded down by the token itself is forwarded as it is', async () => {
  assert.deepEqual((await forward([DELIVERED - 1n])).sent, [DELIVERED - 1n])
})

await test('when the delivered amount is only an estimate, a slightly smaller balance is forwarded', async () => {
  const smaller = 99_000_000n
  assert.deepEqual((await forward([smaller], { receivedIsEstimate: true })).sent, [smaller])
  assert.deepEqual((await forward([smaller])).sent, [])
})

await test('a leg that came back less its fees is sent again with what is there', async () => {
  const lessFees = 95_000_000n
  assert.deepEqual((await forward([lessFees], {}, { transferId: 'refunded-before' })).sent, [lessFees])
})

await test('a bridge that does not report the amount leaves the received amount marked as an estimate', async () => {
  const { record } = await forward([DELIVERED])
  assert.deepEqual([record.legs[1]?.received, record.legs[1]?.receivedIsEstimate], ['100000000', true])
})

await test('an estimate the wallet does not show is not called delivered', async () => {
  const { error } = await forward([1_000_000n], { receivedIsEstimate: true })
  assert.match(error ?? '', /^The leg before was expected to deliver 100 USDC, but the wallet shows only 1 USDC on b\./)
})

await test('a finished run of an earlier version is listed with its unreported amount marked as an estimate', async () => {
  const { record, deps } = await forward([DELIVERED])
  for (const leg of record.legs) delete leg.receivedIsEstimate
  await deps.store.set(`pipelines/${record.id}.json`, JSON.stringify(record))
  assert.equal((await listPipelines(deps.store)).runs[0]?.legs[1]?.receivedIsEstimate, true)
})
