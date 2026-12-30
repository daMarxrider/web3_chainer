import { createPublicClient, decodeFunctionResult, encodeFunctionData, fallback, http, multicall3Abi, type Address, type Hex, type PublicClient } from 'viem'
import type { Settings } from '../settings.ts'
import type { Chain, FetchFn } from '../types.ts'

/** Multicall3 sits at this address on nearly every EVM chain; used when the chain list names none. */
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11'

/** A read-only client that tries the user's own endpoint, or else the chain's endpoints in order. */
export function evmReader(chain: Chain, fetchFn: FetchFn, settings: Pick<Settings, 'rpc'>): PublicClient {
  const own = settings.rpc[chain.key]
  const urls = own ? [own] : chain.rpcUrls
  if (urls.length === 0) throw new Error(`No RPC endpoint known for ${chain.name}`)
  return createPublicClient({ transport: fallback(urls.map((url) => http(url, { fetchFn }))) })
}

export interface ReadCall {
  to: string
  data: Hex
}

/**
 * Runs many contract reads in one request. A read that reverts gives undefined; a node that
 * cannot be reached throws, so "no such pool" and "no answer" are never confused.
 */
export async function readMany(client: PublicClient, chain: Chain, calls: ReadCall[]): Promise<(Hex | undefined)[]> {
  if (calls.length === 0) return []
  const args = [calls.map((c) => ({ target: c.to as Address, allowFailure: true, callData: c.data }))] as const
  const to = (chain.multicall ?? MULTICALL3) as Address
  const { data } = await client.call({ to, data: encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args }) })
  if (!data) throw new Error(`${chain.name} has no Multicall3 contract at ${to}`)
  const results = decodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', data })
  return results.map((r) => (r.success && r.returnData !== '0x' ? r.returnData : undefined))
}
