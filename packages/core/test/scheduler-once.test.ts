// A schedule is carried out at most once, however the run ends.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { afterRun, CalledOffError, carryOut, dueState, getSchedule, listSchedules, newSchedule, releaseClaims, removeSchedule, saveSchedule, STARTED, type Schedule, type ScheduleRunner, type Trigger } from '../src/index.ts'
import { memoryStore, must } from '../../../testing/kit.ts'

const once: Trigger = { kind: 'at', at: '2026-01-01T00:00:00.000Z' }
const hourly: Trigger = { kind: 'every', everyMs: 3_600_000 }

async function scheduled(trigger: Trigger) {
  const store = memoryStore()
  const s = newSchedule('rent', trigger, [])
  await saveSchedule(store, s)
  let sent = 0
  const send = () => {
    sent++
  }
  const pay: ScheduleRunner = async (x, _mode, begin) => {
    await begin()
    send()
    return afterRun(x, new Date(), 'ok')
  }
  return { store, s, pay, send, sent: () => sent, saved: async (): Promise<Schedule> => must(await getSchedule(store, s.id), 'the schedule') }
}
/** Starts a run that has sent its transaction and then never ends, as when the app is killed. */
async function interrupted(x: Awaited<ReturnType<typeof scheduled>>): Promise<void> {
  await new Promise<void>((underWay) => {
    void carryOut(x.store, x.s.id, async (_s, _mode, begin) => {
      await begin()
      x.send()
      underWay()
      return new Promise<never>(() => undefined)
    })
  })
  await releaseClaims()
}

for (const [name, trigger] of [['one-time', once], ['repeating', hourly], ['fee-triggered', { kind: 'when', feesBelowUsd: 1, checkEveryMs: 60_000, repeat: false }]] as [string, Trigger][]) {
  await test(`a ${name} schedule cut short after it sent is not sent again at the next start`, async () => {
    const x = await scheduled(trigger)
    await interrupted(x)
    assert.equal(await carryOut(x.store, x.s.id, x.pay), false)
    assert.deepEqual([x.sent(), (await x.saved()).lastResult], [1, STARTED])
  })
}

await test('a schedule cut short before anything was sent is still due', async () => {
  const x = await scheduled(once)
  await assert.rejects(carryOut(x.store, x.s.id, () => Promise.reject(new Error('killed while quoting'))))
  assert.equal(dueState(await x.saved(), new Date()), 'run')
})

await test('two windows carrying out one schedule send it once', async () => {
  const x = await scheduled(once)
  await Promise.all([carryOut(x.store, x.s.id, x.pay), carryOut(x.store, x.s.id, x.pay)])
  await carryOut(x.store, x.s.id, x.pay)
  assert.equal(x.sent(), 1)
})

await test('a schedule removed while it runs stays removed', async () => {
  const x = await scheduled(hourly)
  await carryOut(x.store, x.s.id, async (s, mode, begin) => {
    const after = await x.pay(s, mode, begin)
    await removeSchedule(x.store, s.id)
    return after
  })
  assert.deepEqual(await listSchedules(x.store), [])
})

await test('a schedule removed before its turn, or before its first transaction, sends nothing', async () => {
  const x = await scheduled(hourly)
  await carryOut(x.store, x.s.id, async (s, mode, begin) => {
    await removeSchedule(x.store, s.id)
    return x.pay(s, mode, begin)
  })
  assert.equal(await carryOut(x.store, x.s.id, x.pay), false)
  assert.deepEqual([x.sent(), await listSchedules(x.store)], [0, []])
})

await test('a run whose claim was lost before its first transaction is called off', async () => {
  const x = await scheduled(once)
  let why: unknown
  await carryOut(x.store, x.s.id, async (s, mode, begin) => {
    await releaseClaims()
    return x.pay(s, mode, begin).catch((err: unknown) => { why = err; throw err })
  })
  assert.ok(why instanceof CalledOffError)
  assert.equal(x.sent(), 0)
})
