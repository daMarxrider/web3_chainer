import type { BridgeProvider, Chain, FetchFn } from '../types.ts'
import type { DexSettings } from './dex.ts'
import { V2_EXCHANGES, V3_EXCHANGES } from './exchange-chains.ts'
import { UNISWAP_V3 } from './uniswap-chains.ts'
import { v2Provider } from './uniswap-v2.ts'
import { v3Provider } from './uniswap-v3.ts'

/** Exchanges the app calls itself for swaps on one chain, without going through LI.FI. */
export const DIRECT_V3 = [UNISWAP_V3, ...V3_EXCHANGES]
export const DIRECT_V2 = V2_EXCHANGES
export const DIRECT_SWAPS = [...DIRECT_V3, ...DIRECT_V2]

export const directSwapProviders = (fetchFn: FetchFn, chains: Chain[], settings: DexSettings): BridgeProvider[] => [
  ...DIRECT_V3.map((exchange) => v3Provider(exchange, fetchFn, chains, settings)),
  ...DIRECT_V2.map((exchange) => v2Provider(exchange, fetchFn, chains, settings)),
]
