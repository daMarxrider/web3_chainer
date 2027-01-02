import { zeroAddress } from 'viem'
import type { Chain, Token } from './types.ts'

/** Addresses that stand for a chain's own coin: EVM zero address, Solana system program, LI.FI's names for UTXO coins. */
const NATIVE_ADDRESSES = new Set([zeroAddress, '11111111111111111111111111111111', 'bitcoin', 'litecoin', 'zcash', 'dogecoin', 'bitcoincash', 'dash'])

export const isNative = (token: Pick<Token, 'address'>) => NATIVE_ADDRESSES.has(token.address.toLowerCase())

/**
 * Whether the chain's gas is paid with this token: its own coin, or on chains like Arc the token that is the
 * coin under another address (USDC). Sending all of it would leave nothing to pay for the transaction.
 */
export const isGasCoin = (token: Pick<Token, 'address' | 'symbol'>, chain: Pick<Chain, 'nativeSymbol'>) => isNative(token) || token.symbol.toLowerCase() === chain.nativeSymbol.toLowerCase()

/** USD value of an amount, or undefined when nobody knows it: price lists leave such a price out or write 0. */
export const knownUsd = (token: Pick<Token, 'decimals' | 'priceUsd'>, amount: bigint): number | undefined => (token.priceUsd ? (Number(amount) / 10 ** token.decimals) * token.priceUsd : undefined)
