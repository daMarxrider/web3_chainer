// The limit per transfer is applied by the core right before signing, whatever started the run.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultSettings, limitProblem, newPipeline, runPipeline, type BridgeProvider, type ChainAdapter, type PipelineLeg, type Settings, type Signer } from '../src/index.ts'
import { memoryStore, quoteOf, token } from '../../../testing/kit.ts'

const limited: Settings = { ...defaultSettings, maxUsdPerTransfer: 10 }
const priced = token('a', 'AAA', 6, 1)
const unpriced = token('a', 'BBB')

await test('a transfer up to the limit passes, one above it does not', () => {
  assert.equal(limitProblem(limited, priced, 10_000_000n), undefined)
  assert.match(limitProblem(limited, priced, 10_010_000n) ?? '', /worth about \$10\.01, above your limit of \$10\.00; nothing was sent/)
})

await test('without a limit everything passes, also what has no price', () => {
  assert.equal(limitProblem(defaultSettings, unpriced, 10n ** 30n), undefined)
})

await test('a token without a price is refused under a limit, unless the quote knows its value', () => {
  assert.match(limitProblem(limited, unpriced, 1n) ?? '', /value of this BBB transfer is unknown/)
  assert.match(limitProblem(limited, { ...unpriced, priceUsd: 0 }, 1n) ?? '', /value of this BBB transfer is unknown/)
  assert.equal(limitProblem(limited, unpriced, 1n, 9), undefined)
})

await test('an old price does not hide what the quote says now', () => {
  assert.match(limitProblem(limited, priced, 5_000_000n, 50) ?? '', /worth about \$50\.00/)
})

/** Runs legs over a bridge that always delivers (`arrives` is each leg's quoted value in USD), and says how many transactions were sent. */
async function run(amounts: string[], ...arrives: number[]): Promise<{ sent: number; error?: string }> {
  let sent = 0
  const provider: BridgeProvider = {
    name: 'fake',
    traits: { nonCustodial: true, needsApiKey: false },
    getQuotes: (request) => Promise.resolve([quoteOf(request, { toAmountUsd: arrives[sent] })]),
    buildActions: (q) => Promise.resolve([{ kind: 'evm-tx', chainKey: q.request.from.chainKey, to: '0x1', data: '0x', value: 0n }]),
    getStatus: () => Promise.resolve({ state: 'done', receivedAmount: 5_000_000n }),
  }
  const adapterFor = (key: string): ChainAdapter => ({
    chain: { family: 'evm', key, id: 1, name: key, nativeSymbol: 'ETH', rpcUrls: [], testnet: false },
    validateAddress: () => true,
    getBalances: (_, tokens) => Promise.resolve(tokens.map(() => 10n ** 12n)),
    prepare: () => Promise.resolve(), sendCost: () => Promise.resolve(1n),
    send: () => Promise.resolve(`0x${String(++sent)}`),
    waitForConfirmation: () => Promise.resolve(true),
  })
  const legs = amounts.map((amount): Omit<PipelineLeg, 'state'> => ({ from: priced, to: priced, amount, toAddress: '0xme' }))
  const record = await runPipeline(newPipeline('main', '0xme', legs), { store: memoryStore(), providers: [provider], settings: limited, signer: {} as Signer, adapterFor, onEvent: () => undefined, pollMs: 1 })
  return { sent, error: record.legs.find((l) => l.error)?.error }
}

await test('a run above the limit stops before anything is signed', async () => {
  const { sent, error } = await run(['11000000'], 5)
  assert.equal(sent, 0)
  assert.match(error ?? '', /above your limit/)
})

await test('a later leg with an amount of its own is checked too', async () => {
  const { sent, error } = await run(['5000000', '11000000'], 5, 11)
  assert.equal(sent, 1)
  assert.match(error ?? '', /above your limit/)
})

await test('a leg that only forwards what arrived is not stopped halfway by a price that rose', async () => {
  const { sent, error } = await run(['5000000', 'all'], 5, 50)
  assert.deepEqual([sent, error], [2, undefined])
})
