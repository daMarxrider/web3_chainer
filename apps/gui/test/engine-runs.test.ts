// The GUI never carries out one transfer or schedule twice, and keeps real and test networks apart.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { STARTED } from '@chainer/core'
import { must } from '../../../testing/kit.ts'
import { standardWorld, TOKENS } from '../../../testing/fakenet/worlds.ts'
import { ZERO } from '../../../testing/fakenet/world.ts'
import { deposits, engine, freshApp, items, ME, net, quiet, rent, scheduler, scheduleRent, until } from './engine-kit.ts'

const scheduleNow = async () => must((await engine.schedules())[0], 'the schedule')
/** Holds back the bridge's word that the money arrived until the returned function is called. */
function holdArrival(): () => void {
  let open: (value: undefined) => void = quiet
  const arrived = new Promise<undefined>((done) => {
    open = done
  })
  net.special = async (url) => {
    if (url.pathname === '/v1/status') await arrived
    return undefined
  }
  return () => {
    open(undefined)
  }
}
/** Forgets everything this window knew it was doing, as if it had been killed and its claims had expired. */
const forgetClaims = () => {
  for (const k of items.keys()) if (k.includes('claims/')) items.delete(k)
}

/** 1 ETH from Ethereum over Arbitrum to Base, in two legs and without approvals. */
async function twoLegs() {
  await freshApp(
    standardWorld({
      balances: { [ME]: { [`eth:${ZERO}`]: '5000000000000000000', [`arb:${ZERO}`]: '5000000000000000000' } },
      routes: [
        { from: 'ETH@eth', to: 'ETH@arb', tool: 'x', rate: 0.999 },
        { from: 'ETH@arb', to: 'ETH@bas', tool: 'x', rate: 0.999 },
      ],
    }),
  )
  const coin = async (key: string) => engine.token(await engine.resolveChain(key), 'ETH')
  const [eth, arb, bas] = [await coin('eth'), await coin('arb'), await coin('bas')]
  return [
    { from: eth, to: arb, amount: '1000000000000000000', fromAddress: ME, toAddress: ME },
    { from: arb, to: bas, amount: 'all', fromAddress: ME, toAddress: ME },
  ]
}

await test('a transfer that is still running is not offered for resuming, and resuming it anyway sends nothing twice', async () => {
  const legs = await twoLegs()
  const arrive = holdArrival()
  const running = engine.runPlan(legs, [], quiet)
  await until('leg 1', () => deposits().length === 1)
  assert.deepEqual(await engine.unfinished(), [])
  const copy = must((await engine.history())[0], 'the run')
  assert.ok((await engine.runningNow([copy])).has(copy.id))
  await assert.rejects(engine.resume(copy, quiet), /already running, here or in another window, so nothing was sent/)
  arrive()
  assert.equal((await running).state, 'done')
  assert.deepEqual(deposits().map((d) => d.chain), ['eth', 'arb'])
})

await test('resuming from a list that is out of date does not send a finished leg again', async () => {
  const legs = await twoLegs()
  const arrive = holdArrival()
  const running = engine.runPlan(legs, [], quiet)
  await until('leg 1', () => deposits().length === 1)
  const old = must((await engine.history())[0], 'the run')
  arrive()
  await running
  assert.equal((await engine.resume(old, quiet)).state, 'done')
  assert.equal(deposits().length, 2)
})

await test('a run taken over by another window stops before its next leg', async () => {
  const legs = await twoLegs()
  const arrive = holdArrival()
  const running = engine.runPlan(legs, [], quiet)
  await until('leg 1', () => deposits().length === 1)
  for (const k of items.keys()) if (k.includes('claims/')) items.set(k, '')
  arrive()
  await assert.rejects(running, /Another window or process has taken this transfer over/)
  assert.equal(deposits().length, 1)
})

await test('once the window that ran it is gone, an unfinished transfer is offered again', async () => {
  const legs = await twoLegs()
  const arrive = holdArrival()
  const running = engine.runPlan(legs, [], quiet)
  await until('leg 1', () => deposits().length === 1)
  forgetClaims()
  assert.equal((await engine.unfinished()).length, 1)
  arrive()
  await assert.rejects(running)
})

await test('a one-time schedule whose app was closed in the middle is not sent again', async () => {
  await freshApp()
  await scheduleRent()
  const arrive = holdArrival()
  scheduler.startScheduler()
  await until('the deposit', () => deposits().length === 1)
  const s = await scheduleNow()
  assert.deepEqual([s.done, s.lastResult], [true, STARTED])
  // The next start of the app, with the first run's transfer still under way.
  forgetClaims()
  let started = false
  assert.equal(await engine.carryOut(s.id, (x) => { started = true; return Promise.resolve(x) }), false)
  assert.equal(started, false)
  arrive()
  await until('the end of the first run', () => !engine.busy)
})

await test('a repeating schedule removed while it runs stays removed', async () => {
  await freshApp()
  const id = await scheduleRent({ kind: 'every', everyMs: 3_600_000 })
  const arrive = holdArrival()
  scheduler.startScheduler()
  await until('the deposit', () => deposits().length === 1)
  await engine.removeSchedule(id)
  arrive()
  await until('the end of the run', () => !engine.busy)
  assert.deepEqual([(await engine.schedules()).length, deposits().length], [0, 1])
})

await test('a schedule waits while test networks are on, and runs once the real ones are back', async () => {
  await freshApp()
  net.world = standardWorld({ balances: { [ME]: { ...standardWorld().balances?.[ME], [`arbs:${TOKENS.usdcArbs.address}`]: '1000000000' } }, routes: [{ from: 'USDC@arbs', to: 'USDC@bast', tool: 'stargate', rate: 0.999 }, { from: 'USDC@arb', to: 'USDC@bas', tool: 'stargate', rate: 0.999 }] })
  await scheduleRent()
  engine.setTestMode(true)
  scheduler.startScheduler()
  await new Promise((done) => setTimeout(done, 500))
  assert.deepEqual([(await scheduleNow()).done, deposits().length], [undefined, 0])
  engine.setTestMode(false)
  scheduler.startScheduler()
  await until('the run', async () => (await scheduleNow()).lastResult === 'ok')
  assert.deepEqual(deposits().map((d) => d.chain), ['arb'])
})

await test('networks cannot be switched while a transfer runs', async () => {
  const legs = await twoLegs()
  const arrive = holdArrival()
  const running = engine.asJob(() => engine.runPlan(legs, [], quiet))
  await until('leg 1', () => deposits().length === 1)
  assert.throws(() => { engine.setTestMode(true) }, /A transfer is still running/)
  arrive()
  await running
  engine.setTestMode(true)
  assert.equal(engine.testMode, true)
})

await test('a real transfer is refused in test mode, so it cannot be filed under the test runs', async () => {
  await freshApp()
  const { route } = await engine.prepareSaved(rent())
  engine.setTestMode(true)
  await assert.rejects(engine.runAuto(route, [], quiet), /This transfer is for real networks and the app is set to test networks; nothing was sent/)
  assert.equal(deposits().length, 0)
})
