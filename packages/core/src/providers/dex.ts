import { erc20Abi, parseAbi, parseEventLogs, TransactionReceiptNotFoundError, zeroAddress, type Address, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { estimateGasUsd } from '../gastopup.ts'
import type { Settings } from '../settings.ts'
import { isNative } from '../tokens.ts'
import type { Chain, FetchFn, Quote, QuoteRequest, Token, TransferStatus } from '../types.ts'

/** What the exchanges that are called directly (no API, no key) have in common. */

export interface DexToken {
  address: string
  symbol: string
}

/** How long a signed swap stays valid. Long enough for the approval before it, short enough not to run at a stale price. */
export const SWAP_VALID_SECONDS = 1800

/** A swap that loses more than this share of its value to a thin pool is refused. */
const MAX_LOSS = 0.2

const wethAbi = parseAbi(['event Withdrawal(address indexed src, uint256 wad)'])

export const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** How an exchange handles the chain's own coin; with neither, only tokens can be swapped there. */
export interface CoinHandling {
  /** The wrapped coin its router wraps to and unwraps from. */
  wrapped?: DexToken
  /** Celo: the coin is itself a token at this address and is approved and swapped like one. */
  coinIsToken?: string
}

/** The token contract an exchange trades for a token, if it can trade it. */
export const traded = (token: Token, dex: CoinHandling): string | undefined => (isNative(token) ? (dex.wrapped?.address ?? dex.coinIsToken) : token.address)

/** The least the swap may deliver, rounded down. */
export const minimumOut = (amount: bigint, slippage: number) => (amount * BigInt(1_000_000 - Math.round(slippage * 1_000_000))) / 1_000_000n

const valueUsd = (token: Token, amount: bigint) => (token.priceUsd === undefined ? undefined : (Number(amount) / 10 ** token.decimals) * token.priceUsd)

/** USD value of what arrives. Throws when the pool is so small that most of the value would be lost. */
export function outputUsd(request: QuoteRequest, toAmount: bigint): number | undefined {
  const sent = valueUsd(request.from, request.amount)
  const received = valueUsd(request.to, toAmount)
  if (sent && received !== undefined && received < sent * (1 - MAX_LOSS)) {
    throw new Error(`the pools are too small for this amount: about ${String(Math.round((1 - received / sent) * 100))} % of its value would be lost`)
  }
  return received
}

export function requireRecipient(address: string): Address {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || sameAddress(address, zeroAddress)) throw new Error('The recipient of the swap must be an EVM address')
  // Routers read these two as "the sender" and "the router itself".
  if (BigInt(address) <= 2n) throw new Error('The recipient of the swap is a reserved address')
  return address as Address
}

/** `token` is what arrives as a token transfer; empty when the router unwraps the coin instead. */
export const swapStatusRef = (request: QuoteRequest, token: string, router: string): Quote['statusRef'] => ({ chainKey: request.from.chainKey, token, recipient: request.toAddress, router })

/** What the recipient got, from the receipt: token transfers to them, or the coin the router unwrapped for them. */
function receivedIn(receipt: TransactionReceipt, ref: Quote['statusRef']): bigint | undefined {
  const token = String(ref.token)
  const amounts = token
    ? parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: receipt.logs })
        .filter((l) => sameAddress(l.address, token) && sameAddress(l.args.to, String(ref.recipient)))
        .map((l) => l.args.value)
    : parseEventLogs({ abi: wethAbi, eventName: 'Withdrawal', logs: receipt.logs })
        .filter((l) => sameAddress(l.args.src, String(ref.router)))
        .map((l) => l.args.wad)
  return amounts.length === 0 ? undefined : amounts.reduce((sum, n) => sum + n, 0n)
}

export type DexSettings = Pick<Settings, 'rpc' | 'avoidTokens'>

/** On top of the pools' own gas: the transaction, the router and, for a token, its approval. */
export const BASE_GAS = 80_000n
export const APPROVAL_GAS = 55_000n

export async function gasCostUsd(chain: Chain, fetchFn: FetchFn, units: bigint): Promise<number> {
  const { usd, why } = await estimateGasUsd(chain, fetchFn, units)
  if (usd !== undefined) return usd
  // Test coins are worth nothing; on a real chain an unknown cost must not look like a free swap.
  if (chain.testnet) return 0
  throw new Error(`the gas cost on ${chain.name} is unknown, so the swap cannot be compared: ${why}`)
}

/** A swap is one transaction: mined means finished. */
export async function swapStatus(client: PublicClient, txId: string, ref: Quote['statusRef']): Promise<TransferStatus> {
  try {
    const receipt = await client.getTransactionReceipt({ hash: txId as Hex })
    if (receipt.status !== 'success') return { state: 'failed', detail: 'The swap reverted; the tokens did not leave the wallet' }
    return { state: 'done', detail: 'Swapped', receivedAmount: receivedIn(receipt, ref), destTxId: txId }
  } catch (err) {
    const detail = err instanceof TransactionReceiptNotFoundError ? 'Waiting for the swap to be mined' : `Could not read the swap's receipt (${(err as Error).message}); trying again`
    return { state: 'pending', detail }
  }
}

export function findEvmChain(chains: Chain[], key: string): Chain | undefined {
  return chains.find((c) => c.key === key && c.family === 'evm')
}
