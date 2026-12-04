// The real chainer command against a fake network: swapping one token for another on one chain.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chainer, home, lastError, standardWorld } from './run.ts'

/** Arbitrum with a way from USDC to its own coin and no bridge anywhere. */
const oneChain = () => standardWorld({ routes: [{ from: 'USDC@arb', to: 'ETH@arb', tool: '1inch', rate: 0.000333, gasUsd: 0.02, seconds: 5 }] })
const SWAP = ['100', 'USDC', 'arb', 'ETH', 'arb']

await test('a quote on one chain lists the swap, received on that chain', async (t) => {
  const r = await chainer(await home(t), oneChain(), ['quote', ...SWAP])
  assert.deepEqual([r.code, r.out.includes('100 USDC on Arbitrum -> ETH on Arbitrum'), r.out.includes('lifi/1inch')], [0, true, true])
})

await test('a send on one chain runs to its end with one swap transaction after the approval', async (t) => {
  const r = await chainer(await home(t), oneChain(), ['send', ...SWAP, '--yes'])
  assert.deepEqual([r.code, r.broadcasts.length, r.out.includes('Route:     lifi/1inch')], [0, 2, true])
})

await test('a swap asks LI.FI for its status without naming a bridge, as none is involved', async (t) => {
  const r = await chainer(await home(t), oneChain(), ['send', ...SWAP, '--yes'])
  const status = r.requests.filter((q) => q.includes('/v1/status'))
  assert.deepEqual([status.length > 0, status.some((q) => q.includes('bridge='))], [true, false])
})

await test('the same token on the same chain on both sides is refused in plain words, before any route is asked for', async (t) => {
  const r = await chainer(await home(t), oneChain(), ['quote', '100', 'USDC', 'arb', 'arb'])
  assert.deepEqual([r.code, lastError(r.err), r.requests.some((q) => q.includes('advanced/routes'))], [1, 'Error: Both sides are USDC on Arbitrum. Name another token to receive, or another chain.', false])
})
