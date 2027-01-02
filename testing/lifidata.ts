/** Transaction data as LI.FI's contract takes it, for made-up answers of LI.FI. */
import { concat, encodeAbiParameters, zeroAddress, zeroHash, type Hex } from 'viem'
import { KNOWN_CALLS } from '../packages/core/src/providers/lifi-data.ts'

interface Step {
  action: { fromToken: { address: string }; toToken: { address: string }; fromChainId: number; toChainId: number; fromAmount?: string; toAddress?: string }
  estimate: { toAmountMin: string }
}
interface Bridge {
  transactionId: Hex
  bridge: string
  integrator: string
  referrer: Hex
  sendingAssetId: Hex
  receiver: Hex
  minAmount: bigint
  destinationChainId: bigint
  hasSourceSwaps: boolean
  hasDestinationCall: boolean
}
interface Swap {
  callTo: Hex
  approveTo: Hex
  sendingAssetId: Hex
  receivingAssetId: Hex
  fromAmount: bigint
  callData: Hex
  requiresDeposit: boolean
}

/** What the contract takes as the recipient when the other chain is no EVM chain. */
const ELSEWHERE = '0x11f111f111f111F111f111f111F111f111f111F1'

export interface Changes {
  bridge?: Partial<Bridge>
  /** Swaps before the bridge, or the one swap on a single chain. */
  swaps?: Partial<Swap>[]
  receiver?: Hex
  minAmountOut?: bigint
}

/** A call of one of the contract's functions. */
export function callOf(name: string, values: unknown[]): Hex {
  const [selector, { params }] = [...KNOWN_CALLS].find(([, c]) => c.name === name) ?? (() => { throw new Error(`no function ${name}`) })()
  return concat([selector, encodeAbiParameters(params, values)])
}

/** The data for a step: a swap when both chains are the same, otherwise a bridge. */
export function lifiData({ action, estimate }: Step, { bridge = {}, swaps, receiver, minAmountOut }: Changes = {}): Hex {
  const [token, amount, to] = [action.fromToken.address as Hex, BigInt(action.fromAmount ?? 0), action.toAddress as Hex]
  const swapOf = (over: Partial<Swap>): Swap => ({ callTo: zeroAddress, approveTo: zeroAddress, sendingAssetId: token, receivingAssetId: action.toToken.address as Hex, fromAmount: amount, callData: '0x12345678', requiresDeposit: true, ...over })
  if (action.fromChainId === action.toChainId) {
    return callOf('swapTokensSingleV3ERC20ToERC20', [zeroHash, 'test', '', receiver ?? to, minAmountOut ?? BigInt(estimate.toAmountMin), swapOf(swaps?.[0] ?? {})])
  }
  const data: Bridge = { transactionId: zeroHash, bridge: 'test', integrator: 'test', referrer: zeroAddress, sendingAssetId: token, receiver: receiver ?? (/^0x/.test(to) ? to : ELSEWHERE), minAmount: amount, destinationChainId: BigInt(action.toChainId), hasSourceSwaps: !!swaps, hasDestinationCall: false, ...bridge }
  return swaps ? callOf('swapAndStartBridgeTokensViaGnosisBridge', [data, swaps.map(swapOf)]) : callOf('startBridgeTokensViaGnosisBridge', [data])
}
