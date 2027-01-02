/** The extra gas transfer is sized so that the wanted gas arrives after the fees, or is refused with the reason. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { coin, must, quoteOf, requestOf, token } from '../../../testing/kit.ts'
import { forAll, type Gen } from '../../../testing/prop.ts'
import { MAX_GAS_TOP_UP_USD, MAX_SENT_PER_GAS, sizeGasTransfer, type GasTransferInput, type Route } from '../src/index.ts'

const USDC = { ...token('bast', 'USDC'), priceUsd: 1 }
const ARC_USDC = { ...token('arct', 'USDC'), priceUsd: 1 }

/** A bridge that keeps `fee`, expects to deliver the rest, and guarantees `share` of it. No quote for an amount within the fee. */
function bridge(fee: bigint, share = 1) {
  const asked: bigint[] = []
  const quote = (amount: bigint): Promise<Route[]> => {
    asked.push(amount)
    if (amount <= fee) return Promise.resolve([])
    const toAmount = amount - fee
    return Promise.resolve([{ legs: [quoteOf(requestOf(USDC, ARC_USDC, amount), { toAmount, toAmountMin: BigInt(Math.floor(Number(toAmount) * share)) })] }])
  }
  return { asked, quote }
}
const size = (over: Partial<GasTransferInput>) => sizeGasTransfer({ source: USDC, native: ARC_USDC, usd: 0.156, spendable: 100_000_000n, limitUsd: null, quote: bridge(0n).quote, ...over })
async function planned(over: Partial<GasTransferInput>): Promise<{ sent: bigint; worst: bigint; expected: bigint }> {
  const { route, why } = await size(over)
  const leg = must(route, `a route (${String(why)})`).legs[0]!
  return { sent: leg.request.amount, worst: leg.toAmountMin, expected: leg.toAmount }
}

await test('without fees exactly the wanted gas is sent, after one quote', async () => {
  const b = bridge(0n)
  assert.deepEqual([(await planned({ quote: b.quote })).sent, b.asked.length], [156_000n, 1])
})

await test('a fixed fee is added to what is sent (the numbers seen from Base Sepolia to Arc Testnet)', async () => {
  const { sent, worst } = await planned({ quote: bridge(147_530n).quote })
  assert.ok(worst >= 156_000n && worst < 170_000n, `${String(sent)} sent, ${String(worst)} arrives`)
})

await test('the guaranteed minimum counts, not the expected amount', async () => {
  const { worst, expected } = await planned({ quote: bridge(0n, 0.9).quote })
  assert.ok(worst >= 156_000n && expected > 173_000n)
})

await test('a fee above the first amount, for which the bridge gives no quote, is allowed for too', async () => {
  const b = bridge(200_000n)
  // No quote for 0.156; the most that may be sent is 0.468; then down to the gas plus the fee.
  assert.deepEqual([(await planned({ quote: b.quote })).sent, b.asked], [356_000n, [156_000n, 468_000n, 356_000n]])
})

await test('fees of more than twice the gas are out of proportion', async () => {
  assert.match((await size({ quote: bridge(312_001n).quote })).why ?? '', /^the fees are out of proportion, more than 3 times as much would have to be sent for \$0\.16 of gas to arrive after the fees/)
})

await test('more than the limit for gas is never sent', async () => {
  assert.match((await size({ usd: 49, quote: bridge(2_000_000n).quote })).why ?? '', /^more than the \$50 allowed for gas would have to be sent/)
})

await test('the user’s limit per transfer holds for the extra', async () => {
  assert.match((await size({ limitUsd: 0.2, quote: bridge(147_530n).quote })).why ?? '', /^more than your limit of \$0\.20 per transfer/)
})

await test('a wallet that could pay the gas but not the fees on top gets the reason', async () => {
  assert.match((await size({ spendable: 200_000n, quote: bridge(147_530n).quote })).why ?? '', /^the wallet cannot pay what would have to be sent/)
})

await test('the recipient’s extra stays at most half of the transfer with the fees in it', async () => {
  assert.match((await size({ mainAmount: 400_000n, quote: bridge(147_530n).quote })).why ?? '', /^the transfer is too small/)
})

await test('no route at all is told apart from a refusal, and a failing search keeps its reason', async () => {
  assert.deepEqual(await size({ quote: () => Promise.resolve([]) }), {})
  await assert.rejects(size({ quote: () => Promise.reject(new Error('rate limited')) }), /rate limited/)
})

await test('a coin without a price, in a quote without a value, cannot be checked', async () => {
  const unpriced = { ...ARC_USDC, priceUsd: undefined }
  const quote = (amount: bigint) => Promise.resolve([{ legs: [quoteOf(requestOf(USDC, unpriced, amount), { toAmountUsd: undefined })] }])
  assert.match((await size({ native: unpriced, quote })).why ?? '', /^the price of USDC is unknown/)
})

await test('of several routes the first that delivers enough is taken', async () => {
  const [low, high] = [bridge(100_000n), bridge(0n)]
  const quote = async (a: bigint) => [...(await low.quote(a)), ...(await high.quote(a))]
  assert.deepEqual(await planned({ quote }), { sent: 156_000n, worst: 156_000n, expected: 156_000n })
})

await test('a coin with another price and other decimals than the token sent', async () => {
  const ETH = coin('bas', 'ETH', 2500)
  const quote = (amount: bigint) => Promise.resolve([{ legs: [quoteOf(requestOf(USDC, ETH, amount), { toAmount: (amount - 50_000n) * 400_000_000n, toAmountMin: (amount - 50_000n) * 398_000_000n })] }])
  // $1 of ETH at $2500 is 0.0004 ETH.
  assert.ok((await planned({ native: ETH, usd: 1, quote })).worst >= 400_000_000_000_000n)
})

const anyCase = (g: Gen) => ({ usd: g.float(0.01, 50), fee: g.bool() ? g.bigint(0n, 200_000n) : g.bigint(0n, 20_000_000n), share: g.float(0.9, 1), spendable: g.pick([10_000_000n, 100_000_000n, 1_000_000_000n]), mainAmount: g.pick([undefined, 20_000_000n, 1_000_000_000n]), limitUsd: g.pick([null, null, 10, 30]) })

await test('what is planned delivers the gas at worst and stays within every limit', async () => {
  let count = 0
  await forAll(anyCase, async ({ fee, share, ...c }) => {
    const { route } = await size({ ...c, quote: bridge(fee, share).quote })
    if (!route) return
    count++
    const leg = route.legs[0]!
    const sent = Number(leg.request.amount) / 1e6
    assert.ok(Number(leg.toAmountMin) / 1e6 >= c.usd, `${String(leg.toAmountMin)} for $${String(c.usd)}`)
    // Amounts are rounded up to the next base unit.
    assert.ok(sent <= Math.min(c.usd * MAX_SENT_PER_GAS, MAX_GAS_TOP_UP_USD, c.limitUsd ?? Infinity) + 1e-6)
    assert.ok(leg.request.amount <= c.spendable && (c.mainAmount === undefined || leg.request.amount * 2n <= c.mainAmount))
  })
  assert.ok(count > 20, `only ${String(count)} were planned`)
})

await test('a bridge that takes a tenth of every amount is made up for, without sending much too much', async () => {
  const { sent, worst } = await planned({ usd: 0.9, quote: bridge(0n, 0.8955).quote })
  assert.ok(worst >= 900_000n)
  assert.ok(sent < 1_020_000n, String(sent))
})
