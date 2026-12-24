/**
 * Rules of the transfer journal and of multi-leg runs, checked against generated failures
 * (testing/prop.ts): whatever goes wrong and wherever, a transaction is never sent twice and
 * the record on disk says what happened.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { memoryStore, must, quoteOf, requestOf, token, type MemoryStore } from '../../../testing/kit.ts'
import { forAll, type Gen } from '../../../testing/prop.ts'
import { defaultSettings, executeQuote, getTransfer, newPipeline, runPipeline, trackTransfer, type Action, type BridgeProvider, type ChainAdapter, type PipelineRecord, type Signer, type TransferRecord, type TransferStatus } from '../src/index.ts'

const SIGNER = {} as Signer
const chainOf = (key: string): ChainAdapter['chain'] => ({ family: 'evm', key, id: 1, name: key, nativeSymbol: 'ETH', rpcUrls: [], testnet: false })
const fail = (message: string) => Promise.reject(new Error(message))
/** What a record looks like once written to disk and read back. */
const asStored = (record: TransferRecord) => JSON.parse(JSON.stringify(record)) as TransferRecord

// ---- one transfer ------------------------------------------------------------

type Step = 'build' | 'prepare' | 'send'
interface TransferCase {
  /** The step that throws, if any. */
  failAt?: Step
  /** Whether the source transaction is mined successfully. */
  confirmed: boolean
  /** How often the bridge answers "pending" before its final answer. */
  pendings: number
  end: 'done' | 'failed'
}
const transferCase = (g: Gen): TransferCase => ({ failAt: g.pick([undefined, undefined, 'build', 'prepare', 'send']), confirmed: g.bool(0.8), pendings: g.int(0, 3), end: g.pick(['done', 'failed']) })

const QUOTE = quoteOf(requestOf(token('arb', 'USDC'), token('bas', 'USDC'), 1_000_000n), { toAmount: 990_000n })
const ACTION: Action = { kind: 'evm-tx', chainKey: 'arb', to: '0x1', data: '0x', value: 0n }

/** A bridge and a chain that behave as the case says, counting every broadcast attempt. */
function transferWorld(c: TransferCase) {
  const counts = { sends: 0, statusChecks: 0 }
  const status = (): TransferStatus => (counts.statusChecks++ < c.pendings ? { state: 'pending' } : { state: c.end, receivedAmount: 990_000n })
  const provider: BridgeProvider = {
    name: 'fake',
    traits: { nonCustodial: true, needsApiKey: false },
    getQuotes: () => Promise.resolve([]),
    buildActions: () => (c.failAt === 'build' ? fail('no transaction') : Promise.resolve([ACTION])),
    getStatus: () => Promise.resolve(status()),
  }
  const adapter: ChainAdapter = {
    chain: chainOf('arb'),
    validateAddress: () => true,
    getBalances: () => Promise.resolve([]),
    prepare: () => (c.failAt === 'prepare' ? fail('approval reverted') : Promise.resolve()),
    send: () => {
      counts.sends++
      return c.failAt === 'send' ? fail('connection reset') : Promise.resolve('0xtx')
    },
    sendCost: () => Promise.resolve(1n),
    waitForConfirmation: () => Promise.resolve(c.confirmed),
  }
  const deps = { store: memoryStore(), provider, adapter, onEvent: () => undefined, pollMs: 0, id: 'transfer' }
  return { counts, deps }
}

/** Runs the case to its end and reads the journal back. */
async function runTransfer(c: TransferCase) {
  const world = transferWorld(c)
  const [result] = await Promise.allSettled([executeQuote(QUOTE, 'main', SIGNER, world.deps)])
  const stored = must(await getTransfer(world.deps.store, 'transfer'), 'a journal entry')
  return { ...world, result, stored }
}
const failingAt = (step: Step) => (g: Gen) => ({ ...transferCase(g), failAt: step })
const working = (g: Gen): TransferCase => ({ ...transferCase(g), failAt: undefined })

await test('journal: every transfer started has an entry, and a finished one is on disk exactly as the caller was told', async () => {
  await forAll(working, async (c) => {
    const { result, stored } = await runTransfer(c)
    assert.equal(result.status, 'fulfilled')
    assert.deepEqual(stored, asStored(result.value))
  })
})

await test('journal: a failure while building the transaction ends as failed, with nothing broadcast and no transaction id', async () => {
  await forAll(failingAt('build'), async (c) => {
    const { stored, counts } = await runTransfer(c)
    assert.deepEqual([stored.state, stored.txId, counts.sends], ['failed', undefined, 0])
  })
})

await test('journal: a failure while preparing (approval) ends as failed, with nothing broadcast and no transaction id', async () => {
  await forAll(failingAt('prepare'), async (c) => {
    const { stored, counts } = await runTransfer(c)
    assert.deepEqual([stored.state, stored.txId, counts.sends], ['failed', undefined, 0])
  })
})

await test('journal: a broadcast that threw is recorded as unclear ("signing"), never as failed or sent', async () => {
  await forAll(failingAt('send'), async (c) => {
    const { stored } = await runTransfer(c)
    assert.deepEqual([stored.state, stored.txId], ['signing', undefined])
  })
})

await test('journal: every failure is passed on to the caller and written down with its message', async () => {
  await forAll(
    (g) => failingAt(g.pick<Step>(['build', 'prepare', 'send']))(g),
    async (c) => {
      const { result, stored } = await runTransfer(c)
      assert.equal(result.status, 'rejected')
      assert.equal(stored.error, (result.reason as Error).message)
    },
  )
})

await test('journal: a transfer that goes through is broadcast exactly once, however long the bridge takes', async () => {
  await forAll(working, async (c) => {
    const { counts } = await runTransfer(c)
    assert.equal(counts.sends, 1)
  })
})

await test('journal: a transfer ends as the bridge reports, or as failed when its transaction reverted on the source chain', async () => {
  await forAll(working, async (c) => {
    const { stored } = await runTransfer(c)
    assert.equal(stored.state, c.confirmed ? c.end : 'failed')
  })
})

await test('journal: following a finished transfer again broadcasts nothing and changes nothing', async () => {
  await forAll(working, async (c) => {
    const { stored, deps, counts } = await runTransfer(c)
    const again = await trackTransfer(asStored(stored), deps)
    assert.deepEqual([asStored(again), counts.sends], [stored, 1])
  })
})

// ---- multi-leg runs ----------------------------------------------------------

interface PipelineCase {
  legs: number
  /** The leg (from 0) that is interrupted on the first run. */
  brokenLeg: number
}
function pipelineCase(g: Gen): PipelineCase {
  const legs = g.int(1, 4)
  return { legs, brokenLeg: g.int(0, legs - 1) }
}
const TOKENS = [0, 1, 2, 3, 4].map((i) => token(`c${String(i)}`, 'USDC'))
const START_AMOUNT = 1_000_000n

/**
 * A chain of bridges c0 > c1 > ... that deliver everything they are given. One step of one leg
 * throws the first time it is reached; `attempts` counts broadcasts per leg.
 */
function pipelineWorld(c: PipelineCase, breakAt: 'prepare' | 'send') {
  const balances = TOKENS.map((_, i) => (i === 0 ? START_AMOUNT : 0n))
  const attempts = TOKENS.map(() => 0)
  let armed = true
  const breaks = (legIndex: number, step: 'prepare' | 'send') => {
    if (!armed || step !== breakAt || legIndex !== c.brokenLeg) return false
    armed = false
    return true
  }
  const provider: BridgeProvider = {
    name: 'fake',
    traits: { nonCustodial: true, needsApiKey: false },
    getQuotes: (request) => Promise.resolve([quoteOf(request)]),
    buildActions: (q) => Promise.resolve([{ kind: 'evm-tx', chainKey: q.request.from.chainKey, to: '0x1', data: '0x', value: q.request.amount }]),
    getStatus: () => Promise.resolve({ state: 'done' }),
  }
  const adapterFor = (chainKey: string): ChainAdapter => {
    const i = TOKENS.findIndex((t) => t.chainKey === chainKey)
    return {
      chain: chainOf(chainKey),
      validateAddress: () => true,
      getBalances: () => Promise.resolve([balances[i]]),
      prepare: () => (breaks(i, 'prepare') ? fail('approval reverted') : Promise.resolve()),
      send: (action) => {
        attempts[i]++
        if (breaks(i, 'send')) return fail('connection reset')
        const amount = action.kind === 'evm-tx' ? action.value : 0n
        balances[i] -= amount
        balances[i + 1] += amount
        return Promise.resolve(`0xtx${String(i)}`)
      },
      sendCost: () => Promise.resolve(1n),
      waitForConfirmation: () => Promise.resolve(true),
    }
  }
  const store = memoryStore()
  const deps = { store, providers: [provider], settings: defaultSettings, signer: SIGNER, adapterFor, onEvent: () => undefined, pollMs: 0 }
  const legs = Array.from({ length: c.legs }, (_, i) => ({ from: TOKENS[i], to: TOKENS[i + 1], amount: i === 0 ? START_AMOUNT.toString() : 'all', toAddress: '0xme' }))
  return { deps, attempts, balances, record: newPipeline('main', '0xme', legs) }
}

/** The run as the app finds it after a restart: read back from disk. */
const reloaded = (store: MemoryStore, record: PipelineRecord) => JSON.parse(must(store.data.get(`pipelines/${record.id}.json`), 'the saved run')) as PipelineRecord

/** Runs once (interrupted), then resumes `resumes` times from what is on disk. */
async function runAndResume(c: PipelineCase, breakAt: 'prepare' | 'send', resumes: number) {
  const world = pipelineWorld(c, breakAt)
  let record = await runPipeline(world.record, world.deps)
  const firstState = record.state
  for (let i = 0; i < resumes; i++) record = await runPipeline(reloaded(world.deps.store, record), world.deps)
  return { ...world, record, firstState }
}

await test('pipeline: a run interrupted before anything was signed stops as failed', async () => {
  await forAll(pipelineCase, async (c) => {
    const { firstState } = await runAndResume(c, 'prepare', 0)
    assert.equal(firstState, 'failed')
  })
})

await test('pipeline: resumed after an interruption before signing, it finishes with every leg broadcast exactly once', async () => {
  await forAll(pipelineCase, async (c) => {
    const { record, attempts } = await runAndResume(c, 'prepare', 1)
    assert.deepEqual([record.state, attempts.slice(0, c.legs)], ['done', Array.from({ length: c.legs }, () => 1)])
  })
})

await test('pipeline: resumed after an interruption, the whole amount arrives at the end and nothing is left on the way', async () => {
  await forAll(pipelineCase, async (c) => {
    const { balances } = await runAndResume(c, 'prepare', 1)
    assert.deepEqual(balances.slice(0, c.legs + 1), [...Array.from({ length: c.legs }, () => 0n), START_AMOUNT])
  })
})

await test('pipeline: a leg whose broadcast was unclear is never broadcast again, however often the run is resumed', async () => {
  await forAll(pipelineCase, async (c, g) => {
    const { record, attempts } = await runAndResume(c, 'send', g.int(1, 3))
    assert.deepEqual([record.state, attempts[c.brokenLeg]], ['failed', 1])
  })
})

await test('pipeline: no leg after a failed one is ever started', async () => {
  await forAll(pipelineCase, async (c, g) => {
    const { attempts } = await runAndResume(c, 'send', g.int(0, 2))
    assert.deepEqual(attempts.slice(c.brokenLeg + 1), Array.from({ length: TOKENS.length - c.brokenLeg - 1 }, () => 0))
  })
})
