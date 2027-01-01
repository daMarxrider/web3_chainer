/**
 * Rules the route sources must keep for every amount and fee level, checked against generated
 * inputs (testing/prop.ts): what a quote promises and what the transaction built from it moves
 * always add up.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeFunctionData, hexToString, parseAbi, type Hex } from 'viem'
import { jsonResponse, must, PRICED_GAS, urlOf, withGasNode, ZERO_ADDRESS } from '../../../testing/kit.ts'
import { forAll, type Gen } from '../../../testing/prop.ts'
import { cctpProvider, lifiAction, normalizeLifiStep, THORCHAIN, thorProvider, type Action, type Chain, type EvmTxAction, type LifiStep, type Quote, type QuoteRequest, type Token } from '../src/index.ts'

const evm = (key: string, id: number): Chain => ({ family: 'evm', key, id, name: key, nativeSymbol: 'ETH', rpcUrls: [], testnet: false })
const ME = '0x1111111111111111111111111111111111111111'
const FRIEND = '0x2222222222222222222222222222222222222222'

function evmTx(action: Action | undefined): EvmTxAction {
  if (action?.kind !== 'evm-tx') throw new Error(`Expected an EVM transaction, got ${String(action?.kind)}`)
  return action
}

// ---- Circle CCTP -------------------------------------------------------------

const BURN = parseAbi(['function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)'])
const CCTP_CHAINS = [evm('bas', 8453), evm('arb', 42161)].map((c) => ({ ...c, ...PRICED_GAS }))
const BASE_USDC: Token = { chainKey: 'bas', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC', decimals: 6 }
const ARB_USDC: Token = { chainKey: 'arb', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', symbol: 'USDC', decimals: 6 }

interface FeeCase {
  amount: bigint
  /** Circle's protocol fee for a fast transfer, in hundredths of a basis point. */
  feeHundredths: number
  forwardFee: { low: number; med: number; high: number }
}
function feeCase(g: Gen): FeeCase {
  const [low = 0, med = 0, high = 0] = g.list(3, 3, () => g.int(0, 3_000_000)).sort((a, b) => a - b)
  return { amount: g.bigint(1n, 10n ** 13n), feeHundredths: g.pick([0, 100, 130, g.int(0, 2000)]), forwardFee: { low, med, high } }
}

/** Circle's fee API answering with the generated fee levels. */
function cctpWith(c: FeeCase) {
  const fees = [
    { finalityThreshold: 1000, minimumFee: c.feeHundredths / 100, forwardFee: c.forwardFee },
    { finalityThreshold: 2000, minimumFee: 0, forwardFee: c.forwardFee },
  ]
  return cctpProvider(withGasNode(() => Promise.resolve(jsonResponse(fees))), CCTP_CHAINS)
}
const cctpRequest = (amount: bigint): QuoteRequest => ({ from: BASE_USDC, to: ARB_USDC, amount, fromAddress: ME, toAddress: FRIEND, slippage: 0.005 })

/** Every CCTP quote for a generated case, with the burn transaction built from it. */
async function cctpBurns(c: FeeCase) {
  const provider = cctpWith(c)
  const quotes = await provider.getQuotes(cctpRequest(c.amount), 'cheapest')
  return Promise.all(
    quotes.map(async (quote) => {
      const tx = evmTx((await provider.buildActions(quote))[0])
      return { quote, tx, args: decodeFunctionData({ abi: BURN, data: tx.data as Hex }).args }
    }),
  )
}

await test('CCTP: the amount burned is the amount asked for, and the approval is for exactly that', async () => {
  let checked = 0
  await forAll(feeCase, async (c) => {
    for (const { tx, args } of await cctpBurns(c)) {
      assert.equal(args[0], c.amount)
      assert.equal(tx.approval?.amount, c.amount)
      assert.equal(tx.value, 0n)
      checked++
    }
  })
  assert.ok(checked > 200, `only ${String(checked)} burns were checked`)
})

await test('CCTP: what the quote says will arrive plus the fee limit in the burn is exactly the amount burned', async () => {
  await forAll(feeCase, async (c) => {
    for (const { quote, args } of await cctpBurns(c)) assert.equal(quote.toAmount + args[5], c.amount)
  })
})

await test('CCTP: something always arrives, and the worst case is never above the expected amount nor the amount sent', async () => {
  await forAll(feeCase, async (c) => {
    for (const { quote } of await cctpBurns(c)) {
      assert.ok(quote.toAmountMin > 0n, 'worst case of nothing')
      assert.ok(quote.toAmountMin <= quote.toAmount, 'worst case above the expected amount')
      assert.ok(quote.toAmount <= c.amount, 'more arrives than was sent')
    }
  })
})

await test('CCTP: the fee limit of a fast burn covers Circle’s protocol fee with less than one base unit to spare', async () => {
  await forAll(feeCase, async (c) => {
    const fast = (await cctpBurns(c)).filter((b) => b.quote.tool === 'cctp-fast')
    for (const { args } of fast) {
      const forProtocol = args[5] - BigInt(c.forwardFee.med)
      // The fee is feeHundredths / 1 000 000 of the amount; compared as whole numbers.
      assert.ok(forProtocol * 1_000_000n >= c.amount * BigInt(c.feeHundredths), 'limit below the protocol fee')
      assert.ok((forProtocol - 1n) * 1_000_000n < c.amount * BigInt(c.feeHundredths), 'limit more than a base unit above the protocol fee')
    }
  })
})

// ---- THORChain and Maya ------------------------------------------------------

const ROUTER_ABI = parseAbi(['function depositWithExpiry(address vault, address asset, uint256 amount, string memo, uint256 expiration)'])
const VAULT = '0x0d15b57a5ba0a31a4774c03ddfacf79b289db9ce'
const ROUTER = '0xD37BbE5744D730a1d98d8DC97c42F0Ca46aD7146'
const IN_ADDRESS = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const OUT_ADDRESS = '0xdAC17F958D2ee523a2206206994597C13D831ec7'
const THOR_CHAINS = [{ ...evm('eth', 1), nativePriceUsd: 2000 }]

interface SwapCase {
  /** The chain's coin is sent, not a token. */
  coinIn: boolean
  inDecimals: number
  outDecimals: number
  amount: bigint
  /** What the node expects to pay out, in its own 8-decimal units. */
  out: bigint
  impactBps: number
  slippage: number
}
const swapCase = (g: Gen): SwapCase => ({
  coinIn: g.bool(),
  inDecimals: g.pick([6, 8, 18]),
  outDecimals: g.pick([0, 6, 8, 9, 18]),
  amount: g.bigint(1n, 10n ** 24n),
  out: g.bigint(1n, 10n ** 16n),
  impactBps: g.int(0, 1500),
  slippage: g.pick([0, 0.001, 0.005, 0.01, 0.05]),
})

/** A THORNode answering every quote with the generated payout. */
function nodeWith(c: SwapCase): typeof fetch {
  const answers: Record<string, unknown> = {
    pools: ['ETH.ETH', `ETH.IN-${IN_ADDRESS.toUpperCase()}`, `ETH.OUT-${OUT_ADDRESS.toUpperCase()}`].map((asset) => ({ asset, status: 'Available' })),
    inbound_addresses: [{ chain: 'ETH', address: VAULT, router: ROUTER, halted: false }],
    swap: { inbound_address: VAULT, router: ROUTER, expiry: 4102444800, memo: `=:ETH.OUT:${FRIEND}`, expected_amount_out: c.out.toString(), recommended_gas_rate: '15', gas_rate_units: 'gwei', fees: { total: '1', slippage_bps: c.impactBps } },
  }
  return (input) => Promise.resolve(jsonResponse(answers[must(urlOf(input).pathname.split('/').pop(), 'a path')]))
}

/** The quote for a generated swap and the deposit built from it, with the memo the network will read. */
async function thorDeposit(c: SwapCase) {
  const from: Token = c.coinIn ? { chainKey: 'eth', address: ZERO_ADDRESS, symbol: 'ETH', decimals: 18 } : { chainKey: 'eth', address: IN_ADDRESS, symbol: 'IN', decimals: c.inDecimals }
  const to: Token = { chainKey: 'eth', address: OUT_ADDRESS, symbol: 'OUT', decimals: c.outDecimals }
  const provider = thorProvider(nodeWith(c), THORCHAIN, THOR_CHAINS)
  const quote = must((await provider.getQuotes({ from, to, amount: c.amount, fromAddress: ME, toAddress: FRIEND, slippage: c.slippage }, 'cheapest'))[0], 'a quote')
  const tx = evmTx((await provider.buildActions(quote))[0])
  if (c.coinIn) return { quote, tx, moved: tx.value, vault: tx.to, memo: hexToString(tx.data as Hex) }
  const [vault, , moved, memo] = decodeFunctionData({ abi: ROUTER_ABI, data: tx.data as Hex }).args
  return { quote, tx, moved, vault, memo }
}

await test('THORChain: the worst case is never above the expected amount', async () => {
  await forAll(swapCase, async (c) => {
    const { quote } = await thorDeposit(c)
    assert.ok(quote.toAmountMin <= quote.toAmount)
  })
})

await test('THORChain: the deposit moves exactly the amount asked for, to the vault the node named', async () => {
  await forAll(swapCase, async (c) => {
    const { moved, vault } = await thorDeposit(c)
    assert.equal(moved, c.amount)
    assert.equal(vault.toLowerCase(), VAULT)
  })
})

await test('THORChain: a token deposit is approved for exactly the amount, a coin deposit for nothing', async () => {
  await forAll(swapCase, async (c) => {
    const { tx } = await thorDeposit(c)
    assert.equal(tx.approval?.amount, c.coinIn ? undefined : c.amount)
  })
})

await test('THORChain: the minimum payout written into the memo is the quote’s worst case, to within the network’s eighth decimal', async () => {
  await forAll(swapCase, async (c) => {
    const { quote, memo } = await thorDeposit(c)
    const limit = BigInt(must(memo.split(':')[3], 'a limit in the memo'))
    // The memo counts in 8 decimals and the token in outDecimals; both sides are scaled to compare whole numbers.
    const [inMemo, inQuote] = [10n ** BigInt(c.outDecimals), 10n ** 8n]
    assert.ok(limit * inMemo <= quote.toAmountMin * inQuote, 'the memo accepts less than the quote’s worst case allows for')
    assert.ok((limit + 1n) * inMemo > quote.toAmountMin * inQuote, 'the memo is more than one unit below the worst case')
  })
})

await test('THORChain: the payout address in the memo is the recipient asked for', async () => {
  await forAll(swapCase, async (c) => {
    const { memo } = await thorDeposit(c)
    assert.equal(memo.split(':')[2], FRIEND)
  })
})

// ---- LI.FI -------------------------------------------------------------------

/** A whole number of 1 to 78 digits (as large as a uint256) the way LI.FI writes amounts: as text. */
const digits = (g: Gen) => g.text('123456789', 1, 1) + g.text('0123456789', 0, 77)

function lifiStep(over: { toAmount?: string; toAmountMin?: string; value?: string }): LifiStep {
  const side = (t: Token, chainId: number) => ({ address: t.address, chainId, symbol: t.symbol, decimals: t.decimals })
  return {
    tool: 'across',
    action: { fromToken: side(BASE_USDC, 8453), toToken: side(ARB_USDC, 42161), fromChainId: 8453, toChainId: 42161 },
    estimate: { approvalAddress: '0x3333333333333333333333333333333333333333', toAmount: over.toAmount ?? '1', toAmountMin: over.toAmountMin ?? '1', executionDuration: 60 },
    transactionRequest: { to: '0x4444444444444444444444444444444444444444', data: '0xdead', value: over.value },
  }
}
const read = (step: LifiStep): Quote => normalizeLifiStep(step, cctpRequest(1n))

await test('LI.FI: an expected amount of any size is read without losing a digit', async () => {
  await forAll(digits, (text) => {
    assert.equal(read(lifiStep({ toAmount: text })).toAmount.toString(), text)
  })
})

await test('LI.FI: a worst-case amount of any size is read without losing a digit', async () => {
  await forAll(digits, (text) => {
    assert.equal(read(lifiStep({ toAmountMin: text })).toAmountMin.toString(), text)
  })
})

await test('LI.FI: the coin value of a transaction of any size is passed on without losing a digit', async () => {
  await forAll(digits, (text) => {
    assert.equal(evmTx(lifiAction(lifiStep({ value: text }), cctpRequest(1n))).value.toString(), text)
  })
})

await test('LI.FI: a token transfer is approved for exactly the amount sent, whatever its size', async () => {
  await forAll(
    (g) => g.bigint(1n, 2n ** 256n - 1n),
    (amount) => {
      assert.equal(evmTx(lifiAction(lifiStep({}), cctpRequest(amount))).approval?.amount, amount)
    },
  )
})
