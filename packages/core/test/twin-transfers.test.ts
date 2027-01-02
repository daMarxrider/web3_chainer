// Two identical transfers can turn out to be one transaction. Whatever the order of their steps, and wherever an app
// is killed: never more transfers done than payments made, and never a payment whose transfer may start again.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { memoryStore, type MemoryStore } from '../../../testing/kit.ts'
import { TWIN_BRIDGE, TWIN_QUOTE, TWIN_SIGNER, twinAdapter, type Kind, type Ledger } from '../../../testing/twins.ts'
import { executeQuote, listTransfers, nothingLeftWallet, pickUpTransfer, type ChainAdapter } from '../src/index.ts'

function newLedger(): Ledger & { payments: string[] } {
  const payments: string[] = []
  return {
    payments,
    mined: () => payments,
    add(id) {
      if (payments.includes(id)) throw new Error('already known')
      payments.push(id)
    },
  }
}
const depsOf = (store: MemoryStore, adapter: ChainAdapter, id: string) => ({ store, provider: TWIN_BRIDGE, adapter, onEvent: () => undefined, pollMs: 0, id })

/** A transfer that stops at every gate until `step` lets it through to the next one. Never stepped again, its app was killed there. */
function stepwise(start: (pass: () => Promise<void>) => Promise<unknown>) {
  let arrived: () => void = () => undefined
  let release: () => void = () => undefined
  const nextStop = () => new Promise<void>((done) => (arrived = done))
  let started = false
  let ended = false
  return async () => {
    if (ended) return
    const stop = nextStop()
    if (started) release()
    else {
      started = true
      void start(() => new Promise<void>((go) => {
        release = go
        arrived()
      })).catch(() => undefined).finally(() => {
        ended = true
        arrived()
      })
    }
    await stop
  }
}

/** Steps of one transfer: to the first of its four gates, through each of them, to the end. */
const STEPS = 5
/** Every order of up to STEPS steps of "a" and of "b". Fewer than all: killed there. */
function schedules(a = STEPS, b = STEPS): string[] {
  const from = (prefix: string, restA: number, restB: number): string[] => [prefix, ...(restA ? from(`${prefix}a`, restA - 1, restB) : []), ...(restB ? from(`${prefix}b`, restA, restB - 1) : [])]
  return from('', a, b)
}

async function check(store: MemoryStore, payments: string[], what: string) {
  const all = await listTransfers(store)
  const done = all.filter((t) => t.state === 'done').length
  const closed = all.filter((t) => !nothingLeftWallet(t)).length
  const seen = `${what}: ${String(payments.length)} paid, ${JSON.stringify(all.map((t) => [t.id, t.state, t.txId, t.returned]))}`
  assert.ok(done <= payments.length, `more done than paid. ${seen}`)
  assert.ok(payments.length <= closed, `a paid transfer may start again. ${seen}`)
}

/** Runs one order of steps, resumes what is left in the order of `resume`, and starts again what may start again. */
async function play(kind: Kind, steps: string, resume: string[]) {
  const what = `${kind} ${steps} then ${resume.join('')}`
  const ledger = newLedger()
  const store = memoryStore()
  const run = (id: string) => stepwise((pass) => executeQuote(TWIN_QUOTE, 'main', TWIN_SIGNER, depsOf(store, twinAdapter(ledger, kind, id, pass), id)))
  const step: Record<string, () => Promise<void>> = { a: run('a'), b: run('b') }
  for (const id of steps) {
    await step[id]?.()
    await check(store, ledger.payments, what)
  }
  const free = (id: string) => depsOf(store, twinAdapter(ledger, kind, id), id)
  const paid = ledger.payments.length
  for (const id of [...resume, ...resume]) {
    await pickUpTransfer(id, store, () => free(id)).catch(() => undefined)
    await check(store, ledger.payments, what)
  }
  assert.equal(ledger.payments.length, paid, `${what}: resuming paid`)
  for (const t of (await listTransfers(store)).filter(nothingLeftWallet)) {
    await executeQuote(TWIN_QUOTE, 'main', TWIN_SIGNER, free(`${t.id}2`)).catch(() => undefined)
    await check(store, ledger.payments, `${what}, started again`)
  }
  assert.ok(ledger.payments.length <= 2, `${what}: paid more often than asked for`)
  return ledger.payments.length
}

for (const kind of ['nonce', 'fees', 'blockhash'] as const) {
  await test(`no order of steps of two identical transfers pays too often or counts a payment twice (${kind})`, async () => {
    const plays = schedules().flatMap((steps) => [['a', 'b'], ['b', 'a']].map((resume) => () => play(kind, steps, resume)))
    assert.equal(plays.length, 2 * 923)
    for (let i = 0; i < plays.length; i += 200) await Promise.all(plays.slice(i, i + 200).map((p) => p()))
  })
}

await test('when no app is killed, both transfers are paid in the end, each once', async () => {
  const whole = schedules().filter((s) => s.length === 2 * STEPS)
  assert.equal(whole.length, 252)
  assert.deepEqual(new Set(await Promise.all(whole.map((s) => play('nonce', s, ['a', 'b'])))), new Set([2]))
})

await test('two transfers that run freely at the same time share no transaction', async () => {
  for (let round = 0; round < 20; round++) {
    const ledger = newLedger()
    const store = memoryStore()
    await Promise.allSettled(['a', 'b', 'c'].map((id) => executeQuote(TWIN_QUOTE, 'main', TWIN_SIGNER, depsOf(store, twinAdapter(ledger, 'nonce', id), id))))
    await check(store, ledger.payments, 'at the same time')
  }
})

await test('two processes that sign the same transaction in one data folder make one payment and one transfer done', async (t) => {
  const script = fileURLToPath(new URL('../../../testing/twin-process.ts', import.meta.url))
  for (let round = 0; round < 3; round++) {
    const dir = await mkdtemp(join(tmpdir(), 'twins-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    await Promise.all([mkdir(join(dir, 'chain')), mkdir(join(dir, 'ready'))])
    const ends = await Promise.all(['a', 'b'].map((id) => promisify(execFile)(process.execPath, [script, dir, id])))
    const said = ends.map((e) => e.stdout.trim()).sort((x, y) => x.length - y.length)
    assert.equal(said[0], 'done')
    assert.match(said[1] ?? '', /^An identical transfer .* already has this very transaction .*nothing was sent for this one/)
    assert.equal((await readdir(join(dir, 'chain'))).length, 1)
  }
})
