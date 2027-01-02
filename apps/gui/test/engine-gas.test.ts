// The extra gas transfers the GUI plans: large enough after the bridge's fees, or none with the reason, and sent as planned.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Route } from '@chainer/core'
import { must } from '../../../testing/kit.ts'
import { standardWorld, TOKENS } from '../../../testing/fakenet/worlds.ts'
import { ZERO, type World } from '../../../testing/fakenet/world.ts'
import { deposits, engine, freshApp, ME, quiet } from './engine-kit.ts'

const ARC_USDC = '0x3600000000000000000000000000000000000000'

/** USDC from Arbitrum to LINK on Ethereum and USDC on Arc; the wallet has no gas on either. The bridge keeps `keeps` of every gas transfer. */
function noGas(keeps: string): World {
  const world = standardWorld()
  return {
    ...world,
    chains: [...world.chains, { key: 'arc', id: 990005, name: 'Arc', coin: 'USDC', price: 1 }],
    tokens: [...world.tokens, { chain: 'arc', symbol: 'USDC', address: ARC_USDC, decimals: 6, price: 1 }],
    // The fake chains do not move funds: what the first leg delivers on Ethereum is there from the start.
    balances: { [ME]: { [`arb:${TOKENS.usdcArb.address}`]: '1000000000', [`arb:${ZERO}`]: '10000000000000000', [`eth:${TOKENS.usdcEth.address}`]: '99900000' } },
    routes: [
      { from: 'USDC@arb', to: 'USDC@eth', tool: 'stargate', rate: 0.999 },
      { from: 'USDC@eth', to: 'LINK@eth', tool: '1inch', rate: 0.0666 },
      { from: 'USDC@arb', to: `${ARC_USDC}@arc`, tool: 'stargate', rate: 0.999 },
      { from: `${ARC_USDC}@arc`, to: 'USDC@bas', tool: 'stargate', rate: 0.999 },
      { from: 'USDC@arb', to: 'ETH@eth', tool: 'stargate', rate: 0.000333, keeps },
    ],
  }
}

async function open(keeps: string): Promise<void> {
  await freshApp(noGas(keeps))
  // The list of chains is read once per session, so this app has to learn about Arc first.
  Object.assign(engine, { chainList: undefined })
  await engine.changeSettings((s) => ({ ...s, gasTopUp: { ...s.gasTopUp, mode: 'multiplier' } }))
}
const token = async (chain: string, symbol: string) => engine.token(await engine.resolveChain(chain), symbol)
async function routeTo(chain: string, symbol: string): Promise<Route> {
  const { routes } = await engine.findRoutes(await token('arb', 'USDC'), await token(chain, symbol), 100_000_000n, ME)
  return must(routes[0], 'a route')
}
const planFor = (route: Route) => engine.planGas(route, 100_000_000n, 1_000_000_000n)

await test('gas for a stop-over covers the bridge’s fee, and what is planned is what is sent', async () => {
  await open('200000')
  const route = await routeTo('eth', 'LINK')
  const plan = await engine.planGas(route, 100_000_000n, 1_000_000_000n, { recipientTopUp: false })
  const stop = must(plan.stops[0], 'gas for the stop-over')
  const leg = stop.route.legs[0]
  // Twice the quoted $0.10 of the next leg, in ETH at $3000.
  assert.ok((Number(leg.toAmountMin) / 1e18) * 3000 >= 0.2)
  assert.equal(stop.usd, Number(leg.request.amount) / 1e6)
  assert.equal((await engine.runWithGas(route, [], quiet, plan)).state, 'done')
  const sent = (await engine.history()).map((r) => r.legs[0]).find((l) => l?.to.symbol === 'ETH')
  assert.equal(sent?.amount, leg.request.amount.toString())
})

await test('a stop-over whose gas would cost too much in fees stops the transfer before anything is sent', async () => {
  await open('450000')
  await assert.rejects(engine.runAuto(await routeTo('eth', 'LINK'), [], quiet), /^Error: Cannot send gas ahead to Ethereum: the fees are out of proportion/)
  assert.equal(deposits().length, 0)
})

await test('a recipient’s top-up with a fee out of proportion is left out, with the reason', async () => {
  // $0.90 of gas is wanted.
  await open('2000000')
  const plan = await planFor(await routeTo('eth', 'USDC'))
  assert.equal(plan.topUp, undefined)
  assert.match(plan.topUpNote ?? '', /^the fees are out of proportion/)
})

await test('USDC arriving on Arc is its own gas: no top-up for the recipient', async () => {
  await open('0')
  const plan = await planFor(await routeTo('arc', ARC_USDC))
  assert.deepEqual([plan.stops, plan.topUp, plan.topUpNote], [[], undefined, 'the transfer already delivers the destination coin'])
})

await test('a plan that stops on Arc with USDC sends no gas ahead', async () => {
  await open('0')
  const [arb, arc, bas] = [await token('arb', 'USDC'), await token('arc', ARC_USDC), await token('bas', 'USDC')]
  const legs = [
    { from: arb, to: arc, amount: '100000000', fromAddress: ME, toAddress: ME },
    { from: arc, to: bas, amount: 'all', fromAddress: ME, toAddress: ME },
  ]
  assert.deepEqual((await engine.planGasForLegs(legs)).stops, [])
})
