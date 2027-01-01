import assert from 'node:assert/strict'
import { test } from 'node:test'
import { claim, isClaimed, releaseClaims, type Claim } from '../src/index.ts'
import { memoryStore, must } from '../../../testing/kit.ts'

/** The real rules at a speed a test can wait for. */
const FAST = { renewMs: 10, staleMs: 60, watchMs: 40 }
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
/** The file of an app that was killed while it held the claim. */
const leftBehind = (at: number) => memoryStore({ 'claims/x/00-dead.json': JSON.stringify({ state: 'held', at }) })
const won = (claims: (Claim | undefined)[]) => claims.filter((c) => c !== undefined)

await test('a claim is given to one side only, until it is released', async () => {
  const store = memoryStore()
  const first = must(await claim(store, 'x'), 'the claim')
  assert.equal(await claim(store, 'x'), undefined)
  await first.release()
  const second = must(await claim(store, 'x'), 'the claim after its release')
  assert.deepEqual([await first.isOurs(), await second.isOurs()], [false, true])
  await second.release()
})

await test('two claims under different names do not get in each other’s way', async () => {
  const store = memoryStore()
  const both = [await claim(store, 'x'), await claim(store, 'y')]
  assert.equal(won(both).length, 2)
  await releaseClaims()
})

await test('of several sides asking at the same moment exactly one gets it, whatever the order of their reads and writes', async () => {
  for (let round = 0; round < 40; round++) {
    const fast = memoryStore()
    const jitter = () => sleep(Math.random() * 3)
    const store = {
      get: async (k: string) => { await jitter(); return fast.get(k) },
      set: async (k: string, v: string) => { await jitter(); await fast.set(k, v) },
      keys: async (p: string) => { await jitter(); return fast.keys(p) },
    }
    const got = won(await Promise.all([claim(store, 'x'), claim(store, 'x'), claim(store, 'x')]))
    assert.equal(got.length, 1, `round ${String(round)}`)
    await releaseClaims()
  }
})

await test('a claim left behind by a crash is taken over once it is old and stays silent', async () => {
  const store = leftBehind(Date.now() - 1000)
  assert.equal(await isClaimed(leftBehind(Date.now() - 100_000), 'x'), false)
  const taken = must(await claim(store, 'x', FAST), 'the abandoned claim')
  assert.equal(await taken.isOurs(), true)
  await taken.release()
})

await test('a claim left behind a moment ago is not taken over yet', async () => {
  const store = leftBehind(Date.now())
  assert.equal(await claim(store, 'x'), undefined)
  assert.equal(await isClaimed(store, 'x'), true)
})

await test('a claim dated far in the future, from before the clock was set back, does not block for ever', async () => {
  const taken = must(await claim(leftBehind(Date.now() + 86_400_000), 'x', FAST), 'the claim')
  await taken.release()
  assert.equal(await taken.isOurs(), false)
})

await test('a damaged claim file does not block for ever', async () => {
  const taken = must(await claim(memoryStore({ 'claims/x/00.json': '{"sta' }), 'x', FAST), 'the claim')
  assert.equal(await taken.isOurs(), true)
  await taken.release()
})

await test('a holder that only looks old, as after the laptop slept, keeps its claim', async () => {
  const store = memoryStore()
  const holder = must(await claim(store, 'x', FAST), 'the claim')
  const file = must([...store.data.keys()][0], 'its file')
  store.data.set(file, JSON.stringify({ state: 'held', at: Date.now() - 100_000 }))
  assert.equal(await claim(store, 'x', FAST), undefined)
  assert.equal(await holder.isOurs(), true)
  await holder.release()
})

await test('a holder that was taken over finds out before it sends, and does not take the claim back', async () => {
  const store = memoryStore()
  const holder = must(await claim(store, 'x', { ...FAST, renewMs: 100_000 }), 'the claim')
  await sleep(80)
  const next = must(await claim(store, 'x', FAST), 'the silent holder’s claim')
  assert.deepEqual([await holder.isOurs(), await next.isOurs()], [false, true])
  await next.release()
})

await test('after releaseClaims nothing is held, so a restart does not have to wait', async () => {
  const store = memoryStore()
  const held = must(await claim(store, 'x'), 'the claim')
  await releaseClaims()
  assert.deepEqual([await held.isOurs(), await isClaimed(store, 'x')], [false, false])
})

await test('a store that lists more files than asked for does not get the others emptied', async () => {
  const store = memoryStore({ 'keystore.json': '{"accounts":[]}' })
  const careless = { ...store, keys: () => Promise.resolve([...store.data.keys()]) }
  const mine = must(await claim(careless, 'x', FAST), 'the claim')
  await mine.release()
  assert.equal(store.data.get('keystore.json'), '{"accounts":[]}')
})
