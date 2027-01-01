/**
 * The memo of a THORChain or Maya deposit alone decides what is paid out and to whom, and it comes from
 * the node. It is only used when it says what the user asked for. Shapes as live nodes sent them on 1 Jan 2027.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAYA, THORCHAIN } from '../src/index.ts'
import { swapMemo, type MemoTerms } from '../src/providers/thor-memo.ts'

const DEST = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
const SENDER = '0x1111111111111111111111111111111111111111'
const OTHER = '0x2222222222222222222222222222222222222222'
const USDC = 'BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913'
const terms = (over: Partial<MemoTerms> = {}): MemoTerms => ({ network: 'thorchain', shortAssets: THORCHAIN.shortAssets, asset: USDC, destination: DEST, refund: SENDER, limit: 990_000n, ...over })

// ---- the minimum payout ----

await test('a memo without a limit gets the minimum payout', () => {
  assert.equal(swapMemo(`=:BASE.USDC:${DEST}`, terms()), `=:BASE.USDC:${DEST}:990000`)
})

await test('a memo that splits the swap gets the minimum payout and keeps the split', () => {
  assert.equal(swapMemo(`=:BASE.USDC:${DEST}/${SENDER}:0/0/5`, terms()), `=:BASE.USDC:${DEST}/${SENDER}:990000/0/5`)
})

await test('a split without room in a Bitcoin transaction is left out, the minimum payout never', () => {
  const taproot = `bc1p${'q'.repeat(58)}`
  const btc = terms({ asset: 'BTC.BTC', destination: taproot, limit: 123_456_789n })
  assert.equal(swapMemo(`=:b:${taproot}:0/0/12`, { ...btc, maxBytes: 80 }), `=:b:${taproot}:123456789`)
  assert.equal(swapMemo(`=:b:${taproot}:0/0/12`, btc), `=:b:${taproot}:123456789/0/12`)
})

// ---- what is accepted ----

await test('the asset may be written in full, or with the contract left out or cut to its end', () => {
  for (const name of [USDC, 'BASE.USDC', 'BASE.USDC-A02913']) assert.match(swapMemo(`=:${name}:${DEST}`, terms()), /:990000$/)
})

await test('a hex address may differ in upper and lower case', () => {
  assert.match(swapMemo(`=:BASE.USDC:${DEST.toLowerCase()}`, terms()), /:990000$/)
})

await test('each network has its own short codes', () => {
  assert.match(swapMemo(`=:d:${DEST}`, terms({ asset: 'DOGE.DOGE' })), /:990000$/)
  assert.match(swapMemo(`=:d:${DEST}`, terms({ asset: 'DASH.DASH', shortAssets: MAYA.shortAssets })), /:990000$/)
  assert.throws(() => swapMemo(`=:d:${DEST}`, terms({ asset: 'DASH.DASH' })), /does not pay out DASH\.DASH/)
})

// ---- what is refused ----

const refused: [what: string, memo: string, why: RegExp][] = [
  ['another recipient', `=:BASE.USDC:${OTHER}`, /pays another address than the recipient/],
  ['no recipient', '=:BASE.USDC:', /pays another address than the recipient/],
  ['another refund address', `=:BASE.USDC:${DEST}/${OTHER}`, /sends refunds to another address/],
  ['a third address', `=:BASE.USDC:${DEST}/${SENDER}/${OTHER}`, /sends refunds to another address/],
  ['another token', `=:BASE.USDT:${DEST}`, /does not pay out BASE\.USDC/],
  ['the token on another chain', `=:ETH.USDC:${DEST}`, /does not pay out BASE\.USDC/],
  ['a token of the same name with another contract', `=:BASE.USDC-0XBAD:${DEST}`, /does not pay out BASE\.USDC/],
  ['an empty contract', `=:BASE.USDC-:${DEST}`, /does not pay out BASE\.USDC/],
  ['the short code of another asset', `=:b:${DEST}`, /does not pay out BASE\.USDC/],
  ['another action', `+:BASE.USDC:${DEST}`, /not a plain swap/],
  ['a limit order', `=<:BASE.USDC:${DEST}`, /not a plain swap/],
  ['an affiliate fee', `=:BASE.USDC:${DEST}:0/0/5:t:1000`, /not a plain swap/],
  ['a limit of the node’s own', `=:BASE.USDC:${DEST}:1/0/5`, /not a plain swap/],
]
for (const [what, memo, why] of refused) {
  await test(`a memo with ${what} is refused`, () => {
    assert.throws(() => swapMemo(memo, terms()), why)
  })
}

await test('in an address that is not hex the case counts', () => {
  const doge = 'DH5yaieqoZN36fDVciNyRueRGvGLR3mr7L'
  assert.throws(() => swapMemo(`=:d:${doge.toLowerCase()}`, terms({ asset: 'DOGE.DOGE', destination: doge })), /pays another address/)
})
