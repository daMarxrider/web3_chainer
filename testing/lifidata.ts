/** Transaction data as LI.FI's contract takes it, for made-up answers of LI.FI. */
import { concat, encodeAbiParameters, zeroAddress, zeroHash, type Hex } from 'viem'
import { BRIDGE_ONLY, ONE_SWAP, ONE_SWAP_SELECTORS, SWAP_AND_BRIDGE } from '../packages/core/src/providers/lifi-data.ts'

interface Step {
  action: { fromToken: { address: string }; toToken: { address: string }; fromChainId: number; toChainId: number; fromAmount?: string; toAddress?: string }
  estimate: { toAmountMin: string }
}
type Bridge = Parameters<typeof encodeAbiParameters<typeof SWAP_AND_BRIDGE>>[1][0]
type Swap = Parameters<typeof encodeAbiParameters<typeof SWAP_AND_BRIDGE>>[1][1][number]

/** What the contract takes as the recipient when the other chain is no EVM chain. */
const ELSEWHERE = '0x11f111f111f111F111f111f111F111f111f111F1'

export interface Changes {
  bridge?: Partial<Bridge>
  /** Swaps before the bridge, or the one swap on a single chain. */
  swaps?: Partial<Swap>[]
  receiver?: Hex
  minAmountOut?: bigint
}

/** The data for a step: a swap when both chains are the same, otherwise a bridge. */
export function lifiData({ action, estimate }: Step, { bridge = {}, swaps, receiver, minAmountOut }: Changes = {}): Hex {
  const [token, amount, to] = [action.fromToken.address as Hex, BigInt(action.fromAmount ?? 0), action.toAddress as Hex]
  const swapOf = (over: Partial<Swap>): Swap => ({ callTo: zeroAddress, approveTo: zeroAddress, sendingAssetId: token, receivingAssetId: action.toToken.address as Hex, fromAmount: amount, callData: '0x12345678', requiresDeposit: true, ...over })
  if (action.fromChainId === action.toChainId) {
    return concat([ONE_SWAP_SELECTORS[0] ?? '0x', encodeAbiParameters(ONE_SWAP, [zeroHash, 'test', '', receiver ?? to, minAmountOut ?? BigInt(estimate.toAmountMin), swapOf(swaps?.[0] ?? {})])])
  }
  const data: Bridge = { transactionId: zeroHash, bridge: 'test', integrator: 'test', referrer: zeroAddress, sendingAssetId: token, receiver: receiver ?? (/^0x/.test(to) ? to : ELSEWHERE), minAmount: amount, destinationChainId: BigInt(action.toChainId), hasSourceSwaps: !!swaps, hasDestinationCall: false, ...bridge }
  return concat(['0xdeadbeef', swaps ? encodeAbiParameters(SWAP_AND_BRIDGE, [data, swaps.map(swapOf)]) : encodeAbiParameters(BRIDGE_ONLY, [data])])
}
