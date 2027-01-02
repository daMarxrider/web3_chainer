// Saved routes, schedules and sweeps in the GUI send from the right wallet, the right token, and never to a lost key.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadSettings, saveSettings, type Settings } from '@chainer/core'
import { must, ZERO_ADDRESS as ZERO } from '../../../testing/kit.ts'
import { standardWorld, TOKENS } from '../../../testing/fakenet/worlds.ts'
import type { World } from '../../../testing/fakenet/world.ts'
import { addKey, deposits, engine, freshApp, ME, net, PASSWORD, quiet, rent, scheduler, scheduleRent, until } from './engine-kit.ts'

const KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
const KEY_ADDRESS = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const chain = (key: string) => engine.resolveChain(key)

/** The app with a second wallet, "savings", which holds enough for the saved route and is the open one. */
async function savingsOpen(): Promise<void> {
  await freshApp()
  net.world.balances = { ...net.world.balances, [KEY_ADDRESS]: { [`arb:${TOKENS.usdcArb.address}`]: '900000000' } }
  await addKey('savings', KEY)
  await engine.unlock('savings', PASSWORD)
}

await test('a saved route does not run from another wallet than it was saved for', async () => {
  await savingsOpen()
  await assert.rejects(engine.prepareSaved(rent()), /"rent" cannot run now: it was saved for wallet "main" and "savings" is open\. Nothing was sent/)
  const sweep = { kind: 'sweep' as const, name: 'tidy', createdAt: '2026-01-01', wallet: 'main', fromChain: 'arb', toChain: 'bas' }
  await assert.rejects(engine.prepareSavedSweep(sweep), /saved for wallet "main"/)
})

await test('a route saved without a wallet belongs to the first one', async () => {
  await savingsOpen()
  const unnamed = rent({ wallet: undefined })
  await assert.rejects(engine.prepareSaved(unnamed), /saved for wallet "main"/)
  await engine.unlock('main', PASSWORD)
  assert.equal((await engine.prepareSaved(unnamed)).toAddress, ME)
})

await test('a schedule waits for its wallet, says so, and runs once that wallet is open', async () => {
  await savingsOpen()
  await scheduleRent()
  const result = async () => (await engine.schedules())[0]?.lastResult
  scheduler.startScheduler()
  await until('the note', async () => (await result()) !== undefined)
  assert.equal(await result(), 'waiting: it was saved for wallet "main" and "savings" is open')
  assert.equal(deposits().length, 0)
  await engine.unlock('main', PASSWORD)
  await until('the scheduler to rest', () => !engine.busy)
  scheduler.startScheduler()
  await until('the run', async () => (await result()) === 'ok')
  assert.deepEqual([deposits().length, (await engine.history())[0]?.wallet], [1, 'main'])
})

/** A second token called USDC on Arbitrum, which the wallet holds too. */
const OTHER = { chain: 'arb', symbol: 'USDC', address: `0x${'9'.repeat(40)}`, decimals: 6, price: 1, name: 'Bridged USDC' }
function twoUsdc(): World {
  const world = standardWorld()
  world.tokens = [...world.tokens, OTHER]
  world.balances = { [ME]: { ...world.balances?.[ME], [`arb:${OTHER.address}`]: '700000000' } }
  world.routes = [...(world.routes ?? []), { from: `${OTHER.address}@arb`, to: 'USDC@bas', tool: 'stargate', rate: 0.999 }]
  return world
}

await test('sweeping one of two tokens with the same symbol leaves the other one', async () => {
  await freshApp(twoUsdc())
  const { plan } = await engine.planSweep(await chain('arb'), await chain('bas'), [TOKENS.usdcArb.address], undefined)
  assert.deepEqual(plan.items.map((i) => i.from.address), [TOKENS.usdcArb.address])
})

await test('a saved sweep moves the tokens it was saved for, by address', async () => {
  await freshApp(twoUsdc())
  const saved = { kind: 'sweep' as const, name: 'tidy', createdAt: '2026-01-01', wallet: 'main', fromChain: 'arb', toChain: 'bas', tokens: ['USDC'] }
  const by = await engine.prepareSavedSweep({ ...saved, tokenAddresses: [OTHER.address] })
  assert.deepEqual(by.plan.items.map((i) => i.from.address), [OTHER.address])
  const old = await engine.prepareSavedSweep(saved)
  assert.deepEqual([old.plan.items.length, old.plan.skipped.length], [0, 2])
})

await test('a sweep picks only a destination token that was checked; one chosen by hand stays allowed', async () => {
  const world = standardWorld()
  world.tokens = world.tokens.map((t) => (t.address === TOKENS.usdcBas.address ? { ...t, status: 'unverified' as const } : t))
  await freshApp(world)
  const saved = { kind: 'sweep' as const, name: 'tidy', createdAt: '2026-01-01', wallet: 'main', fromChain: 'arb', toChain: 'bas', tokens: ['USDC'], tokenAddresses: [TOKENS.usdcArb.address] }
  const open = await engine.prepareSavedSweep(saved)
  assert.deepEqual(open.plan.items, [])
  assert.match(must(open.plan.skipped[0], 'the skipped token').reason, /^USDC on Base could not be checked: .*name the token to receive to use it$/)
  const named = await engine.prepareSavedSweep({ ...saved, target: 'USDC', targetAddress: TOKENS.usdcBas.address })
  assert.deepEqual(named.plan.items.map((i) => i.to.address), [TOKENS.usdcBas.address])
})

await test('a saved route sends the token it was saved for, and an old one that is unclear sends nothing', async () => {
  await freshApp(twoUsdc())
  const prep = await engine.prepareSaved(rent({ fromAddress: OTHER.address, toAddress: TOKENS.usdcBas.address }))
  assert.equal(prep.route.legs[0]?.request.from.address, OTHER.address)
  await assert.rejects(engine.prepareSaved(rent()), /saved with the symbol USDC only/)
})

/** AAA and BBB go from Arbitrum to Base only through USDC on Solana, where a key wallet has no address. */
function throughSolana(): World {
  const world = standardWorld()
  const token = (at: string, symbol: string, digit: string) => ({ chain: at, symbol, address: `0x${digit.repeat(40)}`, decimals: 6, price: 1 })
  world.chains = [...world.chains, { key: 'sol', id: 990020, name: 'Solana', coin: 'SOL', price: 150, svm: true }]
  world.tokens = [...world.tokens, token('sol', 'USDC', '6'), token('arb', 'AAA', 'a'), token('arb', 'BBB', 'b'), token('bas', 'AAA', 'c'), token('bas', 'BBB', 'd')]
  world.balances = { [KEY_ADDRESS]: { [`arb:${ZERO}`]: '10000000000000000', [`arb:0x${'a'.repeat(40)}`]: '200000000', [`arb:0x${'b'.repeat(40)}`]: '100000000' } }
  world.routes = ['AAA', 'BBB'].flatMap((s) => [
    { from: `${s}@arb`, to: 'USDC@sol', tool: 'x', rate: 0.99 },
    { from: 'USDC@sol', to: `${s}@bas`, tool: 'x', rate: 0.99 },
    { from: `${s}@arb`, to: 'SOL@sol', tool: 'x', rate: 1 / 150 },
  ])
  return world
}

await test('gas sent ahead goes to a wallet whose key is saved, also after another search', async () => {
  await freshApp(throughSolana())
  // The list of chains is read once per session, so this app has to learn about Solana first.
  Object.assign(engine, { chainList: undefined })
  await addKey('keyonly', KEY)
  await engine.unlock('keyonly', PASSWORD)
  await engine.changeSettings((s) => ({ ...s, gasTopUp: { ...s.gasTopUp, mode: 'multiplier' } }))
  const find = async (symbol: string) => {
    const [from, to] = [await engine.token(await chain('arb'), symbol), await engine.token(await chain('bas'), symbol)]
    return must((await engine.findRoutes(from, to, 100_000_000n, KEY_ADDRESS)).routes[0], 'a route')
  }
  const route = await find('AAA')
  const gas = await engine.planGas(route, 100_000_000n, 200_000_000n, { recipientTopUp: false })
  // While the confirmation is open, a schedule comes due and searches routes of its own.
  await find('BBB')
  await engine.runWithGas(route, [], quiet, gas).catch(quiet)
  const known = new Set((await engine.accounts()).flatMap((a) => Object.values(a.addresses)))
  const reached = (await engine.history()).map((r) => r.legs[0]?.toAddress ?? '')
  assert.ok(reached.length > 0 && deposits().length > 0)
  assert.deepEqual(reached.filter((a) => !known.has(a)), [])
})

await test('a saved route for all of the gas coin is quoted for what is sent, and its worst case holds', async () => {
  await freshApp(standardWorld({ balances: { [ME]: { [`arb:${ZERO}`]: '1000000000000000000' } }, routes: [{ from: 'ETH@arb', to: 'ETH@bas', tool: 'stargate', rate: 1, gasUsd: 30 }] }))
  const prep = await engine.prepareSaved(rent({ from: 'ETH@arb', to: 'ETH@bas', amount: 'all' }))
  // Twice the quoted $30 is kept back: 0.02 ETH at $3000.
  assert.deepEqual([prep.amount, prep.route.legs[0]?.toAmountMin], [980_000_000_000_000_000n, 975_100_000_000_000_000n])
  await engine.runAuto(prep.route, [], quiet, { wholeBalance: true })
  assert.deepEqual(deposits().map((d) => d.value), [prep.amount])
})

await test('a recipient top-up that stops is named in the result of the transfer', async () => {
  const main = { from: 'USDC@arb', to: 'USDC@bas', tool: 'stargate', rate: 0.999 }
  const world = standardWorld({ balances: { [ME]: { [`arb:${ZERO}`]: '10000000000000000', [`arb:${TOKENS.usdcArb.address}`]: '1000000000' } }, routes: [main, { from: 'USDC@arb', to: 'ETH@bas', tool: 'stargate', rate: 0.0003 }] })
  await freshApp(world)
  await engine.changeSettings((s) => ({ ...s, gasTopUp: { ...s.gasTopUp, mode: 'multiplier' } }))
  const prep = await engine.prepareSaved(rent())
  const gas = await engine.planGas(prep.route, prep.amount, prep.spendable)
  assert.ok(gas.topUp)
  // Its route is gone by the time the main transfer has arrived.
  net.world = { ...world, routes: [main] }
  const done = await engine.runWithGas(prep.route, [], quiet, gas)
  assert.equal(done.state, 'done')
  assert.match(done.topUpStopped ?? '', /[Nn]o /)
})

await test('a top-up that stops after a plan is named in the result', async () => {
  const main = { from: 'USDC@arb', to: 'USDC@bas', tool: 'stargate', rate: 0.999 }
  const world = standardWorld({ balances: { [ME]: { [`arb:${ZERO}`]: '10000000000000000', [`arb:${TOKENS.usdcArb.address}`]: '1000000000' } }, routes: [main, { from: 'USDC@arb', to: 'ETH@bas', tool: 'stargate', rate: 0.0003 }] })
  await freshApp(world)
  await engine.changeSettings((s) => ({ ...s, gasTopUp: { ...s.gasTopUp, mode: 'multiplier' } }))
  const [from, to] = [await engine.token(await chain('arb'), 'USDC'), await engine.token(await chain('bas'), 'USDC')]
  const legs = [{ from, to, amount: '100000000', fromAddress: ME, toAddress: ME }]
  const gas = await engine.planGasForLegs(legs)
  assert.ok(gas.topUp)
  net.world = { ...world, routes: [main] }
  const done = await engine.runPlan(legs, [], quiet, gas)
  assert.equal(done.state, 'done')
  assert.match(done.topUpStopped ?? '', /[Nn]o /)
})

await test('a token listed with the price 0 has an unknown value in the balances', async () => {
  await freshApp(standardWorld({ tokens: Object.values(TOKENS).map((x) => (x === TOKENS.usdcArb ? { ...x, price: 0 } : x)) }))
  const held = await engine.balances(await chain('arb'))
  assert.deepEqual(held.map((h) => [h.token.symbol, h.usd]), [['ETH', 30], ['USDC', undefined]])
})

await test('the limit per transfer holds for saved routes, sweeps and plans', async () => {
  await freshApp()
  await engine.changeSettings((s) => ({ ...s, maxUsdPerTransfer: 10 }))
  const { route } = await engine.prepareSaved(rent())
  const problem = /worth about \$100\.00, above your limit of \$10\.00; nothing was sent/
  await assert.rejects(engine.runAuto(route, [], quiet), problem)
  const { from, to } = must(route.legs[0], 'a leg').request
  const plan = await engine.runPlan([{ from, to, amount: '100000000', fromAddress: ME, toAddress: ME }], [], quiet)
  assert.match(plan.legs[0]?.error ?? '', problem)
  assert.equal(deposits().length, 0)
})

/** What the command line does while the app is open: it changes the file, the app's own copy stays. */
async function changeElsewhere(change: Partial<Settings>): Promise<void> {
  await saveSettings(engine.store, { ...(await loadSettings(engine.store)), ...change })
}

await test('a limit set on the command line while the app is open is kept, and holds', async () => {
  await freshApp()
  const { route } = await engine.prepareSaved(rent())
  await changeElsewhere({ maxUsdPerTransfer: 10 })
  await engine.addAddress('friend', 'bas', KEY_ADDRESS)
  assert.equal((await loadSettings(engine.store)).maxUsdPerTransfer, 10)
  await changeElsewhere({ maxUsdPerTransfer: 20 })
  await assert.rejects(engine.runAuto(route, [], quiet), /above your limit of \$20\.00; nothing was sent/)
  assert.equal(deposits().length, 0)
})

await test('a saved route goes to the address its label has now, also when it was changed on the command line', async () => {
  await freshApp()
  await engine.addAddress('friend', 'bas', ME)
  await changeElsewhere({ addressBook: [{ label: 'friend', chainKey: 'bas', address: KEY_ADDRESS }] })
  assert.equal((await engine.prepareSaved(rent({ recipient: 'friend' }))).toAddress, KEY_ADDRESS)
})

await test('transfers, plans and sweeps use the address a label has now', async () => {
  await freshApp()
  await engine.addAddress('friend', 'bas', ME)
  await changeElsewhere({ addressBook: [{ label: 'friend', chainKey: 'bas', address: KEY_ADDRESS }] })
  const to = await chain('bas')
  const { toAddress } = await engine.planSweep(await chain('arb'), to, [], undefined, 'friend')
  assert.equal(toAddress, KEY_ADDRESS)
  await changeElsewhere({ addressBook: [{ label: 'friend', chainKey: 'bas', address: ME }] })
  assert.equal(await engine.recipientOn(to, ' friend '), ME)
})
