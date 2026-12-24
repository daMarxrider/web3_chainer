import type { Settings } from '../settings.ts'
import type { BridgeProvider, Chain, FetchFn } from '../types.ts'
import { UNISWAP_V3 } from './uniswap-chains.ts'
import { v3Provider } from './uniswap-v3.ts'

/** Exchanges the app calls itself for swaps on one chain, without going through LI.FI. */
export const DIRECT_SWAPS = [UNISWAP_V3]

export const directSwapProviders = (fetchFn: FetchFn, chains: Chain[], settings: Pick<Settings, 'rpc' | 'avoidTokens'>): BridgeProvider[] => DIRECT_SWAPS.map((exchange) => v3Provider(exchange, fetchFn, chains, settings))
