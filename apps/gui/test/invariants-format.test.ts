/**
 * Rules of how the GUI writes token amounts, checked against generated balances
 * (testing/prop.ts): the screen never shows more than is there, and never nothing when
 * something is.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseUnits } from '@chainer/core'
import { forAll, type Gen } from '../../../testing/prop.ts'
import { amount } from '../src/dom.ts'

interface Balance {
  raw: bigint
  decimals: number
  maxDecimals: number
}
const balance = (g: Gen): Balance => ({ raw: g.bigint(0n, 10n ** 30n), decimals: g.int(0, 18), maxDecimals: g.pick([0, 2, 6]) })
const show = (b: Balance) => amount(b.raw, { decimals: b.decimals }, b.maxDecimals)
/** The base units a shown number stands for. */
const unitsOf = (text: string, b: Balance) => parseUnits(text.replaceAll(',', ''), b.decimals)
/** One step of the last decimal place shown, in base units. */
const lastPlace = (b: Balance) => 10n ** BigInt(b.decimals - Math.min(b.decimals, b.maxDecimals))
const isBelowMark = (text: string) => text.startsWith('<')

await test('amounts: the number shown is never more than what is held', async () => {
  await forAll(balance, (b) => {
    const text = show(b)
    assert.ok(isBelowMark(text) || unitsOf(text, b) <= b.raw, text)
  })
})

await test('amounts: what shortening hides is less than one step of the last decimal shown', async () => {
  await forAll(balance, (b) => {
    const text = show(b)
    assert.ok(isBelowMark(text) || b.raw - unitsOf(text, b) < lastPlace(b), text)
  })
})

await test('amounts: a balance above zero never reads as 0', async () => {
  await forAll(balance, (b) => {
    assert.ok(b.raw === 0n || show(b) !== '0')
  })
})

await test('amounts: "less than" is only written for a balance that is above zero and below the value named', async () => {
  let marked = 0
  await forAll(balance, (b) => {
    const text = show(b)
    if (!isBelowMark(text)) return
    assert.ok(b.raw > 0n && b.raw < unitsOf(text.slice(1), b), text)
    marked++
  }, { runs: 600 })
  assert.ok(marked > 20, `only ${String(marked)} balances were too small to show`)
})

await test('amounts: digits are grouped in threes and nothing but digits, commas and one point is written', async () => {
  await forAll(balance, (b) => {
    assert.match(show(b), /^<?\d{1,3}(,\d{3})*(\.\d+)?$/)
  })
})
