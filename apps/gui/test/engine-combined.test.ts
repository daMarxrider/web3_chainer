// The GUI's gas transfers together with fees and quotes that move: what was planned for the confirmation is
// exactly what is sent, or nothing is.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SweepItem } from '@chainer/core'
import { must } from '../../../testing/kit.ts'
import { coinOverEthereum, standardWorld, TOKENS } from '../../../testing/fakenet/worlds.ts'
import { ZERO, type World, type WorldRoute } from '../../../testing/fakenet/world.ts'
import { deposits, engine, freshApp, items, ME, net, quiet, rent, scheduler, scheduleRent, until } from './engine-kit.ts'

const ARB_ETH = `arb:${ZERO}`
const ARB_USDC = `arb:${TOKENS.usdcArb.address}`
const ETHER = 1_000_000_000_000_000_000n
const chain = (key: string) => engine.resolveChain(key)
const token = async (key: string, symbol: string) => engine.token(await chain(key), symbol)

async function open(world: World): Promise<void> {
  await freshApp(world)
  await engine.changeSettings((s) => ({ ...s, gasTopUp: { ...s.gasTopUp, mode: 'multiplier' } }))
}
/** The world with a bridge that keeps something of every transfer into ETH on Ethereum. */
const keeping = (world: World, keeps: string): World => ({ ...world, routes: must(world.routes, 'routes').map((w): WorldRoute => (w.to === 'ETH@eth' ? { ...w, keeps } : w)) })

/** What a schedule noted when it had finished; it counts as done from the start. */
async function scheduleResult(): Promise<string> {
  const noted = async () => (await engine.schedules())[0]?.lastResult
  await until('the schedule to finish', async () => /^(ok|The|ETH)/.test((await noted()) ?? ''))
  return must(await noted(), 'a result')
}

// ---- sweeps ----

async function sweepOf(world: World): Promise<SweepItem> {
  await open(world)
  const { plan } = await engine.planSweep(await chain('arb'), await chain('eth'), undefined, 'LINK')
  return must((await engine.planSweepGas(plan)).items[0], 'a transfer')
}
const gasOf = (item: SweepItem) => must(item.gas?.[0]?.route.legs[0], 'the gas sent ahead')

await test('a sweep sizes its gas for the fee and sends exactly that, also when the fee fell meanwhile', async () => {
  const item = await sweepOf(keeping(coinOverEthereum(), '30000000000000'))
  const gas = gasOf(item)
  assert.ok((Number(gas.toAmountMin) / 1e18) * 3000 >= 0.2 && gas.request.amount > 96_000_000_000_000n)
  net.world = coinOverEthereum()
  assert.equal((await engine.runSweepItem(item, [], quiet)).state, 'done')
  assert.deepEqual(deposits().map((d) => d.value ?? 0n), [gas.request.amount, item.amount, 0n])
})

await test('a sweep sends nothing when its gas would arrive short of what was confirmed', async () => {
  const item = await sweepOf(keeping(coinOverEthereum(), '30000000000000'))
  net.world = keeping(coinOverEthereum(), '33000000000000')
  await assert.rejects(engine.runSweepItem(item, [], quiet), /The gas for eth did not arrive, so the main transfer was not started/)
  assert.equal(deposits().length, 0)
})

await test('a scheduled sweep sends the gas for its stop-over first, and leaves enough for the fees', async () => {
  await open(coinOverEthereum())
  await engine.saveRoute({ kind: 'sweep', name: 'tidy', createdAt: '2026-01-01', wallet: 'main', fromChain: 'arb', toChain: 'eth', target: 'LINK' })
  await engine.saveSchedule(scheduler.newSchedule('tidy', { kind: 'at', at: '2026-01-01T00:00:00.000Z' }, []))
  scheduler.startScheduler()
  assert.equal(await scheduleResult(), 'ok')
  const values = deposits().map((d) => d.value ?? 0n)
  assert.equal(values.length, 3)
  // Two transactions of 300 000 gas at 1 gwei.
  assert.ok(ETHER - must(values[0], 'gas') - must(values[1], 'a transfer') >= 600_000_000_000_000n)
})

// ---- plans ----

const DAI = { chain: 'bas', symbol: 'DAI', address: `0x${'7'.repeat(40)}`, decimals: 18, price: 1 }
const leg = async (from: string, to: string, symbol: string, amount: string) => ({ from: await token(from, 'USDC'), to: await token(to, symbol), amount, fromAddress: ME, toAddress: ME })
/** 100 USDC to USDC on a stop-over, and on from there. */
const overStop = async (stop: string, to: string, symbol: string) => [await leg('arb', stop, 'USDC', '100000000'), await leg(stop, to, symbol, 'all')]

const planWorld = (over: Partial<World> = {}): World =>
  standardWorld({
    tokens: [...Object.values(TOKENS), DAI],
    balances: { [ME]: { [ARB_ETH]: '10000000000000000', [ARB_USDC]: '1000000000', [`eth:${TOKENS.usdcEth.address}`]: '100000000', [`bas:${TOKENS.usdcBas.address}`]: '100000000' } },
    routes: [
      { from: 'USDC@arb', to: 'USDC@eth', tool: 'x', rate: 0.999 },
      { from: 'USDC@eth', to: 'LINK@eth', tool: 'x', rate: 0.0666 },
      { from: 'USDC@arb', to: 'ETH@eth', tool: 'x', rate: 0.000333 },
      { from: 'USDC@arb', to: 'USDC@bas', tool: 'x', rate: 0.999 },
      { from: 'USDC@bas', to: 'DAI@bas', tool: 'x', rate: 1 },
      { from: 'USDC@arb', to: 'ETH@bas', tool: 'x', rate: 0.000333 },
    ],
    ...over,
  })

await test('a plan sizes its gas for the fee and sends exactly that, also when the fee fell meanwhile', async () => {
  await open(keeping(planWorld(), '200000'))
  const legs = await overStop('eth', 'eth', 'LINK')
  const gas = await engine.planGasForLegs(legs)
  const amount = must(gas.stops[0]?.route.legs[0], 'gas').request.amount
  // $0.90 has to arrive at worst, and the bridge keeps 0.20.
  assert.ok(amount > 1_100_000n, String(amount))
  net.world = planWorld()
  assert.equal((await engine.runPlan(legs, [], quiet, gas)).state, 'done')
  assert.equal((await engine.history()).at(-1)?.legs[0]?.amount, amount.toString())
  assert.equal(deposits().length, 3)
})

await test('a plan sends nothing when its gas would arrive short of what was confirmed', async () => {
  await open(keeping(planWorld(), '200000'))
  const legs = await overStop('eth', 'eth', 'LINK')
  const gas = await engine.planGasForLegs(legs)
  net.world = keeping(planWorld(), '230000')
  await assert.rejects(engine.runPlan(legs, [], quiet, gas), /The gas for eth did not arrive/)
  assert.equal(deposits().length, 0)
})

await test('a plan whose stop-over is at the recipient’s address buys gas there once', async () => {
  await open(planWorld())
  const gas = await engine.planGasForLegs(await overStop('bas', 'bas', 'DAI'))
  assert.deepEqual([gas.stops.length, gas.topUp, gas.topUpNote], [1, undefined, 'the gas sent ahead for the stop-over goes to the recipient already'])
})

await test('no gas goes ahead of a plan whose network fees the wallet cannot pay any more', async () => {
  await open(planWorld())
  const legs = await overStop('eth', 'eth', 'LINK')
  const gas = await engine.planGasForLegs(legs)
  net.world = planWorld({ balances: { [ME]: { [ARB_USDC]: '1000000000', [ARB_ETH]: '500000000000000' } } })
  await assert.rejects(engine.runPlan(legs, [], quiet, gas), /does not hold enough ETH on Arbitrum for the network fees/)
  assert.equal(deposits().length, 0)
})

// ---- whole balances ----

const dear: WorldRoute = { from: 'ETH@arb', to: 'ETH@bas', tool: 'stargate', rate: 0.99, gasUsd: 60 }
const cheap: WorldRoute = { from: 'ETH@arb', to: 'ETH@bas', tool: 'hop', rate: 1, gasUsd: 1 }
const oneEther = (...routes: WorldRoute[]) => standardWorld({ balances: { [ME]: { [ARB_ETH]: ETHER.toString() } }, routes })
const KEPT = 960_000_000_000_000_000n

await test('a saved route for all of the gas coin keeps back what its own path needs, and its minimum holds', async () => {
  await freshApp(oneEther(cheap, dear))
  const all = rent({ from: 'ETH@arb', to: 'ETH@bas', amount: 'all' })
  const prep = await engine.prepareSaved(all)
  assert.deepEqual([prep.amount, prep.spendable, prep.route.legs[0]?.tool], [KEPT, KEPT, 'stargate'])
  await assert.rejects(engine.prepareSaved({ ...all, minReceive: '950000000000000000' }), /below the minimum you saved/)
  // The path gets dearer after the confirmation: the amount stays.
  net.world = oneEther({ ...dear, gasUsd: 90 })
  await engine.runWithGas(prep.route, [], quiet, { stops: [] })
  assert.deepEqual(deposits().map((d) => d.value), [KEPT])
})

await test('another route than the first of the list is quoted again for what it leaves for its own gas', async () => {
  await freshApp(oneEther(cheap, dear))
  const { routes, amount } = await engine.findRoutesForAll(await token('arb', 'ETH'), await token('bas', 'ETH'), ETHER, ME)
  const [first, second] = [must(routes[0], 'a route'), must(routes[1], 'a second route')]
  assert.ok(amount > KEPT)
  assert.deepEqual(await engine.routeForBalance(first, ETHER), { route: first, amount })
  const own = await engine.routeForBalance(second, ETHER)
  assert.deepEqual([own.amount, own.route.legs[0]?.request.amount, own.route.legs[0]?.tool], [KEPT, KEPT, 'stargate'])
})

await test('a schedule for a whole balance leaves nothing for gas ahead, so it is refused when that is needed', async () => {
  await open(coinOverEthereum())
  await scheduleRent(undefined, { from: 'ETH@arb', to: 'LINK@eth', amount: 'all', via: 'lifi/stargate > lifi/1inch' })
  scheduler.startScheduler()
  assert.match(await scheduleResult(), /The wallet cannot pay the gas for Ethereum/)
  assert.equal(deposits().length, 0)
})

// ---- what stops is said ----

await test('a recipient top-up that cannot even start is named in the result', async () => {
  await open(planWorld())
  const prep = await engine.prepareSaved(rent({ via: 'lifi/x' }))
  const gas = await engine.planGas(prep.route, prep.amount, prep.spendable)
  const topUp = must(gas.topUp, 'a top-up')
  // It was planned for another wallet, which execute refuses before anything else.
  topUp.legs = topUp.legs.map((q) => ({ ...q, request: { ...q.request, fromAddress: '0x0000000000000000000000000000000000000001' } }))
  const done = await engine.runWithGas(prep.route, [], quiet, gas)
  assert.deepEqual([done.state, done.topUpStopped], ['done', 'The wallet no longer matches the address this run was created for'])
})

await test('a run file that cannot be read is named and does not hide the other runs', async () => {
  await freshApp()
  const prep = await engine.prepareSaved(rent())
  await engine.runWithGas(prep.route, [], quiet, { stops: [] })
  const key = must([...items.keys()].find((k) => k.includes('pipelines/')), 'a run')
  items.set(`${key.slice(0, key.lastIndexOf('/'))}/bad.json`, '{"id":')
  assert.deepEqual([(await engine.history()).length, (await engine.damagedRuns()).map((d) => d.id)], [1, ['bad']])
  assert.deepEqual(await engine.unfinished(), [])
})
