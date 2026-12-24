// The real chainer command against a fake network: swaps that go straight to Uniswap, without LI.FI.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DIRECT_SWAPS } from '@chainer/core'
import { must } from '../../../testing/kit.ts'
import { chainer, home, standardWorld, TOKENS } from './run.ts'

const ARBITRUM = 42161
const uniswap = must(DIRECT_SWAPS[0].chains.find((c) => c.id === ARBITRUM), 'Uniswap on Arbitrum')
const wrapped = must(uniswap.wrapped, 'its wrapped coin').address

/** Arbitrum under its real id with one USDC pool that pays `ethPerUsdc`; LI.FI answers every route search with an error. */
function lifiDown(ethPerUsdc: number) {
  const { chains } = standardWorld()
  const pool = { a: TOKENS.usdcArb.address, b: wrapped, fee: 500, liquidity: 1, rate: ethPerUsdc * 1e12 }
  return standardWorld({
    chains: chains.map((c) => (c.key === 'arb' ? { ...c, id: ARBITRUM } : c)),
    routesError: { status: 503, message: 'down for maintenance' },
    dex: { arb: { ...uniswap, wrapped, pools: [pool] } },
  })
}
const SWAP = ['100', 'USDC', 'arb', 'ETH', 'arb']

await test('with LI.FI down a swap is still quoted and sent, to Uniswap’s router', async (t) => {
  const r = await chainer(await home(t), lifiDown(1 / 3000), ['send', ...SWAP, '--yes'])
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /Route: {5}uniswap\/uniswap-v3/)
  const [approval, swap] = r.broadcasts
  assert.deepEqual([r.broadcasts.length, approval.to?.toLowerCase(), swap.to?.toLowerCase()], [2, TOKENS.usdcArb.address, uniswap.router.toLowerCase()])
})

await test('a pool that would eat half the value is not used, and the reason is shown', async (t) => {
  const r = await chainer(await home(t), lifiDown(1 / 6000), ['quote', ...SWAP])
  assert.notEqual(r.code, 0)
  assert.match(r.out + r.err, /uniswap: the pools are too small for this amount: about 50 % of its value would be lost/)
})
