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

/** The chain's own estimate of what one transfer from an address costs, in units of `coin`. */
async function ownEstimate(address: string, adapter: ChainAdapter, coin: Token, what: string): Promise<bigint> {
  try {
    return inUnitsOf(coin, await adapter.sendCost(address), adapter.chain.family)
  } catch (err) {
    throw new Error(`${what} could not be worked out, so nothing was sent: ${(err as Error).message}`, { cause: err })
  }
}

/** A USD value in the smallest units of a token with a price, rounded up. */
const worth = (usd: number, token: Token) => BigInt(Math.ceil((usd / token.priceUsd!) * 10 ** token.decimals))

/**
 * What one transfer takes on its source chain on top of its amount, in units of `coin`, which pays for gas
 * there: the larger of the quoted gas and fees and the chain's own estimate. Without the margin that
 * gasReserve adds, as this decides whether a transfer can go at all.
 */
export async function networkFee(quote: Pick<Quote, 'request' | 'costUsd'>, adapter: ChainAdapter, coin: Token): Promise<bigint> {
  const estimate = await ownEstimate(quote.request.fromAddress, adapter, coin, `The network fee on ${adapter.chain.name}`)
  const quoted = coin.priceUsd ? worth(quote.costUsd, coin) : 0n
  return quoted > estimate ? quoted : estimate
}

/**
 * How much of a chain's gas coin to keep back when all of it is sent. The larger of two numbers, as each
 * misses something: twice the quoted cost (the quote does not know how many coins a Bitcoin wallet has to
 * combine, or that a Solana account must keep a minimum), and the chain's own estimate for this address with
 * half again on top (it does not know the bridge's fees). Without a quoted cost, twice the chain's estimate.
 */
export async function gasReserve(quote: Quote, adapter: ChainAdapter): Promise<bigint> {
  const { from, fromAddress } = quote.request
  const estimate = await ownEstimate(fromAddress, adapter, from, `The gas to keep back for sending all ${from.symbol}`)
  if (!from.priceUsd || quote.costUsd <= 0) return 2n * estimate
  const quoted = worth(quote.costUsd * 2, from)
  const own = (estimate * 3n) / 2n
  return quoted > own ? quoted : own
}

/** What is sent when the whole `balance` of a chain's gas coin goes: the balance less the gas to keep back. */
export async function lessGas(quote: Quote, adapter: ChainAdapter, balance: bigint): Promise<bigint> {
  const amount = balance - (await gasReserve(quote, adapter))
  if (amount <= 0n) throw new Error(`The ${quote.request.from.symbol} balance is too small to cover gas for this leg`)
  return amount
}
