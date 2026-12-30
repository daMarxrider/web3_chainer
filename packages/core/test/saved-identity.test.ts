// Saved routes and sweeps move the token they were saved for, and funds never wait at an unknown address.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addAccount, assertOwnStops, pickHoldings, savedToken, type Token, type TokenLookup } from '../src/index.ts'
import { memoryStore, must, token } from '../../../testing/kit.ts'

const native = { ...token('arb', 'USDC'), address: '0xAAA1' }
const bridged = { ...token('arb', 'USDC'), address: '0xBBB2' }
const dai = { ...token('arb', 'DAI'), address: '0xDDD3' }
/** A chain with these tokens; a symbol finds the first one, as LI.FI's own choice would. */
const chainOf = (...tokens: Token[]): TokenLookup => ({
  find: (x) => Promise.resolve(must(tokens.find((t) => t.address.toLowerCase() === x.toLowerCase()) ?? tokens.find((t) => t.symbol === x), x)),
  all: () => Promise.resolve(tokens),
})

await test('a saved address decides which token is meant, whatever its symbol finds', async () => {
  assert.equal(await savedToken('USDC', '0xbbb2', chainOf(native, bridged)), bridged)
})

await test('a saved address answered with another token is refused', async () => {
  const wrong: TokenLookup = { ...chainOf(native), find: () => Promise.resolve(native) }
  await assert.rejects(savedToken('USDC', '0xBBB2', wrong), /was not found; nothing was sent/)
})

await test('a route saved by symbol only still works when one token has that symbol', async () => {
  assert.equal(await savedToken('USDC', undefined, chainOf(native, dai)), native)
})

await test('a route saved by symbol only is refused when several tokens share the symbol', async () => {
  await assert.rejects(savedToken('USDC', undefined, chainOf(native, bridged)), /several tokens on that chain are called that, so nothing was sent/)
})

await test('a flagged look-alike does not make a symbol unclear', async () => {
  assert.equal(await savedToken('USDC', undefined, chainOf(native, { ...bridged, screening: 'flagged' })), native)
})

const held = (...tokens: Token[]) => tokens.map((t) => ({ token: t, balance: 5n }))
const picked = (wanted?: string[]) => {
  const { holdings, skipped } = pickHoldings(held(native, bridged, dai), wanted)
  return { moved: holdings.map((h) => h.token.address), left: skipped.map((s) => s.token.address) }
}

await test('a sweep by address leaves another token with the same symbol alone', () => {
  assert.deepEqual(picked(['0xaaa1']), { moved: ['0xAAA1'], left: [] })
})

await test('a sweep by a symbol that several held tokens share moves none of them and says so', () => {
  assert.deepEqual(picked(['usdc', 'DAI']), { moved: ['0xDDD3'], left: ['0xAAA1', '0xBBB2'] })
})

await test('a sweep without a choice moves everything', () => {
  assert.deepEqual(picked(), { moved: ['0xAAA1', '0xBBB2', '0xDDD3'], left: [] })
})

await test('a namesake the wallet does not hold does not make a symbol unclear', () => {
  const { holdings } = pickHoldings([{ token: native, balance: 5n }, { token: bridged, balance: 0n }], ['USDC'])
  assert.deepEqual(holdings.map((h) => h.token), [native])
})

await test('a stop at an address without a saved key is refused, one of a saved wallet is not', async () => {
  const store = memoryStore()
  const account = await addAccount(store, 'main', 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', 'correct horse')
  await assertOwnStops(store, [account.addresses.evm])
  await assert.rejects(assertOwnStops(store, [account.addresses.evm, '0xlost']), /The route stops at 0xlost, an address no wallet saved here has the key for, so nothing was sent/)
})
