// Bitcoin -> SOL through Atomiq: the swap address is paid once, whatever happens while paying it.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { coin, memoryStore, must, quoteOf, requestOf } from '../../../testing/kit.ts'
import { atomiqProvider, executeQuote, getTransfer, NotSentError, RunBusyError, trackTransfer, type Action, type ChainAdapter, type Quote, type Signer, type TransferRecord } from '../src/index.ts'

// ---- fixtures ----

const S = { PR_CREATED: 0, CLAIM_COMMITED: 1, BTC_TX_CONFIRMED: 2, CLAIM_CLAIMED: 3, EXPIRED: -3, FAILED: -4 }
const signer = { evm: {}, seed: new Uint8Array(64).fill(7) } as unknown as Signer

/** A swap in the SDK's states. `seesPayment`: whether the SDK finds a Bitcoin payment before the address expires. */
function fakeSwap(start: number, seesPayment: boolean) {
  let state = start
  const to = (next: number) => {
    state = next
    return Promise.resolve(true)
  }
  return {
    getId: () => 'swap-1',
    getState: () => state,
    getInput: () => ({ rawAmount: 50_000n }),
    getOutput: () => ({ rawAmount: 777n }),
    getAddress: () => 'bc1qswapaddress',
    getTimeoutTime: () => Date.now() + 3_600_000,
    getOutputTxId: () => 'out',
    isSuccessful: () => state === S.CLAIM_CLAIMED,
    commit: (_wallet: unknown, _abort: unknown, _skip: unknown, before: (id: string) => void) => {
      before('commit-tx')
      return to(S.CLAIM_COMMITED)
    },
    waitTillCommited: () => Promise.resolve(),
    waitForBitcoinTransaction: () => to(seesPayment ? S.BTC_TX_CONFIRMED : S.EXPIRED),
    waitTillClaimed: () => to(S.CLAIM_CLAIMED),
  }
}

/** A journal, the provider around one swap, and a Bitcoin node whose answers come from `answers` in turn. */
async function setup(t: TestContext, opts: { state?: number; seesPayment?: boolean; answers?: (Error | string)[] } = {}) {
  const swap = fakeSwap(opts.state ?? S.PR_CREATED, opts.seesPayment ?? true)
  const sdk = {
    BitcoinNetwork: {},
    SwapAmountType: {},
    ToBTCSwapState: {},
    FromBTCSwapState: S,
    SwapperFactory: class {
      Tokens = {}
      newSwapper = () => ({ init: () => Promise.resolve(), getSwapById: () => Promise.resolve(swap) })
    },
  }
  const modules: Record<string, unknown> = {
    '@atomiqlabs/sdk': sdk,
    '@atomiqlabs/chain-solana': { SolanaInitializer: {}, SolanaKeypairWallet: Object },
    '@solana/web3.js': { Connection: Object, Keypair: { fromSeed: () => ({}) } },
  }
  const dir = await mkdtemp(join(tmpdir(), 'atomiq-once-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const provider = must(await atomiqProvider(fetch, [], { dir, testnet: false, load: (p) => Promise.resolve(modules[p]) }), 'the provider')

  const paid: Action[] = []
  const answers = [...(opts.answers ?? [])]
  const adapter = {
    send: (action: Action) => {
      paid.push(action)
      const answer = answers.shift() ?? 'btc-tx'
      return typeof answer === 'string' ? Promise.resolve(answer) : Promise.reject(answer)
    },
  } as unknown as ChainAdapter
  const said: string[] = []
  const deps = { store: memoryStore(), provider, adapter, signer, adapterFor: () => adapter, onEvent: (_: TransferRecord, m: string) => said.push(m), id: 't' }
  const quote: Quote = { ...quoteOf(requestOf(coin('btc', 'BTC'), coin('sol', 'SOL'), 50_000n)), provider: 'atomiq', raw: { swap }, statusRef: { dir: 'frombtc', swapId: 'swap-1' } }
  const saved = async () => must(await getTransfer(deps.store, 't'), 'a journal entry')
  return { swap, deps, paid, said, saved, start: () => executeQuote(quote, 'main', signer, deps), resume: async () => trackTransfer(await saved(), deps) }
}

/** A journal entry of a swap whose address is open, as some version of the app left it. */
const openSwap = (providerState: Record<string, unknown>): TransferRecord => ({
  id: 't', createdAt: '2026-11-26T10:00:00.000Z', wallet: 'main', provider: 'atomiq', tool: 'atomiq-btc-sol', from: coin('btc', 'BTC'), to: coin('sol', 'SOL'), amount: '50000', expectedAmount: '777', fromAddress: 'a', toAddress: 'b', statusRef: {},
  state: 'submitted', txId: 'commit-tx', providerState: { swapId: 'swap-1', dir: 'frombtc', ...providerState },
})

// ---- a payment whose answer was lost ----

const LOST = new Error('The operation was aborted due to timeout')

await test('a payment whose answer was lost is not repeated on resume; the swap finishes when it is seen', async (t) => {
  const s = await setup(t, { answers: [LOST] })
  await assert.rejects(s.start(), /unclear whether it went out\. Resuming waits for it and never pays again/)
  const end = await s.resume()
  assert.deepEqual([end.state, s.paid.length], ['done', 1])
})

await test('a payment that never shows up ends as failed, says that it is unclear, and does not count as back in the wallet', async (t) => {
  const s = await setup(t, { answers: [LOST], seesPayment: false })
  await assert.rejects(s.start())
  const end = await s.resume()
  assert.deepEqual([end.state, end.returned, s.paid.length], ['failed', undefined, 1])
  assert.match(must(end.error, 'a reason'), /it is unclear whether the Bitcoin was sent/)
})

await test('the journal says that the payment is being sent before it is sent', async (t) => {
  const s = await setup(t)
  let atSend: unknown
  const send = s.deps.adapter.send.bind(s.deps.adapter)
  s.deps.adapter.send = async (action, by) => {
    atSend = (await s.saved()).providerState?.btcPayment
    return send(action, by)
  }
  await s.start()
  assert.equal(atSend, 'sending')
})

/** Makes the Bitcoin node's adapter write the id down before it answers, as the real one does. */
function writesIdFirst(s: Awaited<ReturnType<typeof setup>>) {
  const send = s.deps.adapter.send.bind(s.deps.adapter)
  s.deps.adapter.send = async (action, by, keep) => {
    await keep?.({ txId: 'btc-tx' })
    return send(action, by)
  }
}

await test('the id of the payment is in the journal although its answer was lost, and does not count as a payment made', async (t) => {
  const s = await setup(t, { answers: [LOST], seesPayment: false })
  writesIdFirst(s)
  await assert.rejects(s.start())
  const { btcTx, btcPayment } = must((await s.saved()).providerState, 'the saved state')
  assert.deepEqual([btcTx, btcPayment], ['btc-tx', 'sending'])
  assert.match(must((await s.resume()).error, 'a reason'), /it is unclear whether the Bitcoin was sent/)
})

await test('a payment that was written down but refused before it went out is made on resume', async (t) => {
  const s = await setup(t, { answers: [new NotSentError('Not enough BTC')] })
  writesIdFirst(s)
  await assert.rejects(s.start())
  assert.equal((await s.saved()).providerState?.btcTx, undefined)
  assert.deepEqual([(await s.resume()).state, s.paid.length], ['done', 2])
})

// ---- a payment that certainly did not go out ----

await test('a payment refused before it went out is made on resume', async (t) => {
  const s = await setup(t, { answers: [new NotSentError('Not enough BTC')] })
  await assert.rejects(s.start(), /Not enough BTC\. No Bitcoin was sent; resume before the swap address expires/)
  const end = await s.resume()
  assert.deepEqual([end.state, s.paid.length], ['done', 2])
})

await test('a swap that expired before anything was paid counts as back in the wallet', async (t) => {
  const s = await setup(t, { state: S.EXPIRED })
  await s.deps.store.set('journal/t.json', JSON.stringify(openSwap({ btcPayment: 'none' })))
  const end = await s.resume()
  assert.deepEqual([end.state, end.returned, s.paid.length], ['failed', true, 0])
})

// ---- journals of older versions, which noted a payment only afterwards ----

await test('an old journal without a note of the payment is not paid again', async (t) => {
  for (const step of ['opened', 'committing']) {
    const s = await setup(t, { state: S.CLAIM_COMMITED })
    await s.deps.store.set('journal/t.json', JSON.stringify(openSwap({ step })))
    await s.resume()
    assert.equal(s.paid.length, 0)
    assert.ok(s.said.some((m) => m.includes('unclear whether the Bitcoin went out')))
  }
})

await test('an old journal whose swap address was never opened can still be paid, once', async (t) => {
  const s = await setup(t, { state: S.PR_CREATED })
  await s.deps.store.set('journal/t.json', JSON.stringify(openSwap({ step: 'committing' })))
  const end = await s.resume()
  assert.deepEqual([end.state, s.paid.length], ['done', 1])
})

// ---- a run another window or process has taken over ----

/** Lets the first `times` questions pass; from then on another side has the run, and has noted its payment. */
function takenOverAfter(s: Awaited<ReturnType<typeof setup>>, times: number) {
  let asked = 0
  Object.assign(s.deps, {
    beforeSign: async () => {
      if (++asked <= times) return
      await s.deps.store.set('journal/t.json', JSON.stringify(openSwap({ btcPayment: 'sent', btcTx: 'theirs' })))
      throw new RunBusyError('taken over')
    },
  })
}

await test('a run taken over while the swap address was opening neither pays it nor overwrites the note of the payment', async (t) => {
  const s = await setup(t)
  takenOverAfter(s, 2) // before the swap and before opening the address
  await assert.rejects(s.start(), RunBusyError)
  assert.deepEqual([s.paid.length, (await s.saved()).providerState?.btcTx], [0, 'theirs'])
})

await test('a run taken over right before the payment does not pay', async (t) => {
  const s = await setup(t)
  takenOverAfter(s, 3)
  await assert.rejects(s.start(), RunBusyError)
  assert.deepEqual([s.paid.length, (await s.saved()).providerState?.btcTx], [0, 'theirs'])
})

await test('a resumed run that was taken over does not pay', async (t) => {
  const s = await setup(t, { state: S.CLAIM_COMMITED })
  await s.deps.store.set('journal/t.json', JSON.stringify(openSwap({ btcPayment: 'none' })))
  takenOverAfter(s, 0)
  await assert.rejects(s.resume(), RunBusyError)
  assert.deepEqual([s.paid.length, (await s.saved()).providerState?.btcTx], [0, 'theirs'])
})

for (const where of ['commit', 'waitTillCommited'] as const) {
  await test(`a run taken over while asleep, whose ${where} then fails, keeps the other side's note of the payment`, async (t) => {
    const s = await setup(t)
    let taken = false
    Object.assign(s.deps, { beforeSign: () => (taken ? Promise.reject(new RunBusyError('taken over')) : Promise.resolve()) })
    const commit = s.swap.commit
    const othersPay = async () => {
      taken = true
      const now = await s.saved()
      await s.deps.store.set('journal/t.json', JSON.stringify({ ...now, state: 'submitted', txId: 'commit-tx', providerState: { ...now.providerState, btcPayment: 'sent', btcTx: 'theirs' } }))
      throw new Error('fetch failed')
    }
    if (where === 'commit') s.swap.commit = async (...args) => { await commit(...args); return othersPay() }
    else s.swap.waitTillCommited = othersPay
    await assert.rejects(s.start(), RunBusyError)
    assert.equal((await s.saved()).providerState?.btcPayment, 'sent')
    Object.assign(s.deps, { beforeSign: undefined })
    await s.resume()
    assert.equal(s.paid.length, 0)
  })
}

await test('a commit that is only ready long after the run was last known to be ours is not sent', async (t) => {
  const s = await setup(t)
  let sent = false
  const commit = s.swap.commit
  s.swap.commit = async (...args) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 })
    const result = await commit(...args)
    sent = true
    return result
  }
  await assert.rejects(s.start(), /took too long; nothing was sent/)
  assert.deepEqual([sent, (await s.saved()).state], [false, 'failed'])
})
