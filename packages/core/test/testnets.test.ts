import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_CHAINS, testnetOf, type Chain } from '../src/index.ts'

const chain = (key: string, testnet: boolean): Chain => ({ family: 'evm', key, id: 1, name: key, nativeSymbol: 'ETH', rpcUrls: [], testnet })

await test('Solana and Bitcoin stand in by the test networks the app brings itself', () => {
  assert.deepEqual(['sol', 'btc'].map((key) => testnetOf({ key }, BUILTIN_CHAINS)).map((c) => [c?.key, c?.testnet]), [['sold', true], ['btct', true]])
})

await test('a chain without a test network, or whose test network is not listed, has none', () => {
  assert.equal(testnetOf({ key: 'ltc' }, BUILTIN_CHAINS), undefined)
  assert.equal(testnetOf({ key: 'eth' }, [chain('eth', false)]), undefined)
})
