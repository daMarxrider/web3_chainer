import { isNative } from './tokens.ts'
import type { ChainAdapter, ChainFamily, Quote, Token } from './types.ts'

/** Decimals in which a chain counts its gas. On Arc they differ from those of USDC, the token that pays for it. */
const GAS_DECIMALS: Record<ChainFamily, number> = { evm: 18, solana: 9, bitcoin: 8 }

/** An amount of the chain's gas in the smallest units of the token that pays for it, rounded up. */
function inUnitsOf(token: Token, gas: bigint, family: ChainFamily): bigint {
  const extra = GAS_DECIMALS[family] - token.decimals
  if (isNative(token) || extra === 0) return gas
  if (extra < 0) return gas * 10n ** BigInt(-extra)
  const unit = 10n ** BigInt(extra)
  return (gas + unit - 1n) / unit
}

/**
 * How much of a chain's gas coin to keep back when all of it is sent. The larger of two numbers, as each
 * misses something: twice the quoted cost (the quote does not know how many coins a Bitcoin wallet has to
 * combine, or that a Solana account must keep a minimum), and the chain's own estimate for this address with
 * half again on top (it does not know the bridge's fees). Without a quoted cost, twice the chain's estimate.
 */
export async function gasReserve(quote: Quote, adapter: ChainAdapter): Promise<bigint> {
  const { from, fromAddress } = quote.request
  let estimate: bigint
  try {
    estimate = inUnitsOf(from, await adapter.sendCost(fromAddress), adapter.chain.family)
  } catch (err) {
    throw new Error(`The gas to keep back for sending all ${from.symbol} could not be worked out, so nothing was sent: ${(err as Error).message}`, { cause: err })
  }
  if (!from.priceUsd || quote.costUsd <= 0) return 2n * estimate
  const quoted = BigInt(Math.ceil(((quote.costUsd * 2) / from.priceUsd) * 10 ** from.decimals))
  const own = (estimate * 3n) / 2n
  return quoted > own ? quoted : own
}

/** What is sent when the whole `balance` of a chain's gas coin goes: the balance less the gas to keep back. */
export async function lessGas(quote: Quote, adapter: ChainAdapter, balance: bigint): Promise<bigint> {
  const amount = balance - (await gasReserve(quote, adapter))
  if (amount <= 0n) throw new Error(`The ${quote.request.from.symbol} balance is too small to cover gas for this leg`)
  return amount
}
