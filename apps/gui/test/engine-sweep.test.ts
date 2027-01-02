// A sweep sends exactly the gas ahead that its confirmation showed.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SweepItem } from '@chainer/core'
import { must } from '../../../testing/kit.ts'
import { coinOverEthereum } from '../../../testing/fakenet/worlds.ts'
import { ZERO } from '../../../testing/fakenet/world.ts'
import { deposits, engine, freshApp, ME, net, quiet } from './engine-kit.ts'

/** All ETH on Arbitrum into LINK on Ethereum, planned as the confirmation shows it. */
async function planned(): Promise<SweepItem> {
  await freshApp(coinOverEthereum())
  await engine.changeSettings((s) => ({ ...s, gasTopUp: { ...s.gasTopUp, mode: 'multiplier' } }))
  const { plan } = await engine.planSweep(await engine.resolveChain('arb'), await engine.resolveChain('eth'), undefined, 'LINK')
  return must((await engine.planSweepGas(plan)).items[0], 'a transfer')
}
const gasAmount = (item: SweepItem) => must(item.gas?.[0]?.route.legs[0], 'the gas sent ahead').request.amount

await test('the gas a sweep sends ahead is known before it starts, and that amount is what is sent', async () => {
  const item = await planned()
  // Twice the next leg's $0.10 at $3000 is 0.0000667 ETH; the bridge's fee and the allowed price movement come on top.
  assert.equal(gasAmount(item), 67_086_316_666_668n)
  assert.equal((await engine.runSweepItem(item, [], quiet)).state, 'done')
  assert.deepEqual(deposits().map((d) => [d.chain, d.value ?? 0n]), [['arb', gasAmount(item)], ['arb', item.amount], ['eth', 0n]])
})

await test('gas that was not confirmed is never sent, and neither is the transfer that needs it', async () => {
  const item = await planned()
  await assert.rejects(engine.runSweepItem({ ...item, gas: [] }, [], quiet), /sending some there first was not part of what you confirmed; nothing was sent/)
  assert.equal(deposits().length, 0)
})

await test('no gas is sent ahead when the wallet can no longer pay the transfer after it', async () => {
  const item = await planned()
  net.world = coinOverEthereum({ balances: { [ME]: { [`arb:${ZERO}`]: item.amount.toString() } } })
  await assert.rejects(engine.runSweepItem(item, [], quiet), /does not hold enough ETH for this transfer, the gas it sends ahead and the network fees; nothing was sent/)
  assert.equal(deposits().length, 0)
})

await test('enough gas that is on the stop-over by now is not sent again', async () => {
  const item = await planned()
  const world = coinOverEthereum()
  net.world = { ...world, balances: { [ME]: { ...world.balances?.[ME], [`eth:${ZERO}`]: '33333333333334' } } }
  await engine.runSweepItem(item, [], quiet)
  assert.deepEqual(deposits().map((d) => d.chain), ['arb', 'eth'])
})
