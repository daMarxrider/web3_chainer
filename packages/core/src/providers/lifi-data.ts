import { decodeAbiParameters, parseAbiParameters, slice, toFunctionSelector, type Address, type Hex } from 'viem'

/**
 * Reads the calls of LI.FI's contract, as published in https://github.com/lifinance/contracts (src/Facets).
 * Every bridge has its own function, but all of them start with the same `BridgeData`, and those that swap
 * first go on with the list of swaps. What follows is the bridge's own, and is read for Polymer (CCTP) only.
 */

const BRIDGE = 'bytes32 transactionId, string bridge, string integrator, address referrer, address sendingAssetId, address receiver, uint256 minAmount, uint256 destinationChainId, bool hasSourceSwaps, bool hasDestinationCall'
const SWAP = 'address callTo, address approveTo, address sendingAssetId, address receivingAssetId, uint256 fromAmount, bytes callData, bool requiresDeposit'
const POLYMER = 'uint256 polymerTokenFee, uint256 maxCCTPFee, bytes32 nonEVMReceiver, bytes32 solanaReceiverATA, uint32 minFinalityThreshold, address refundRecipient, bytes hookData'
const TEXTS = 'bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut'

export const BRIDGE_ONLY = parseAbiParameters(`(${BRIDGE}) bridge`)
export const SWAP_AND_BRIDGE = parseAbiParameters(`(${BRIDGE}) bridge, (${SWAP})[] swaps`)
export const POLYMER_ONLY = parseAbiParameters(`(${BRIDGE}) bridge, (${POLYMER}) polymer`)
export const SWAP_AND_POLYMER = parseAbiParameters(`(${BRIDGE}) bridge, (${SWAP})[] swaps, (${POLYMER}) polymer`)
export const ONE_SWAP = parseAbiParameters(`${TEXTS}, (${SWAP}) swap`)
export const MANY_SWAPS = parseAbiParameters(`${TEXTS}, (${SWAP})[] swaps`)

const bare = (fields: string) => `(${fields.replace(/ \w+(?=,|$)/g, '')})`
const selectorOf = (name: string, ...types: string[]) => toFunctionSelector(`${name}(${types.join(',')})`.replaceAll(' ', ''))
const textTypes = bare(TEXTS).slice(1, -1)

export const POLYMER_SELECTOR = selectorOf('startBridgeTokensViaPolymerCCTP', bare(BRIDGE), bare(POLYMER))
export const SWAP_POLYMER_SELECTOR = selectorOf('swapAndStartBridgeTokensViaPolymerCCTP', bare(BRIDGE), `${bare(SWAP)}[]`, bare(POLYMER))
export const ONE_SWAP_SELECTORS = ['ERC20ToERC20', 'ERC20ToNative', 'NativeToERC20'].map((kind) => selectorOf(`swapTokensSingleV3${kind}`, textTypes, bare(SWAP)))
export const MANY_SWAPS_SELECTORS = ['swapTokensGeneric', ...['ERC20ToERC20', 'ERC20ToNative', 'NativeToERC20'].map((kind) => `swapTokensMultipleV3${kind}`)].map((name) => selectorOf(name, textTypes, `${bare(SWAP)}[]`))

/** What a call takes out of the wallet: a token and how much of it. */
export interface Taken {
  token: Address
  amount: bigint
}
export interface LifiBridgeCall {
  sendingAssetId: Address
  receiver: Address
  minAmount: bigint
  destinationChainId: bigint
  hasDestinationCall: boolean
  taken: Taken[]
  polymer?: { solanaReceiver: Hex; solanaAccount: Hex; /** Who gets what the swap leaves over. */ refundTo?: Address }
}
export interface LifiSwapCall {
  receiver: Address
  minAmountOut: bigint
  taken: Taken[]
}

const deposits = (swaps: readonly { sendingAssetId: Address; fromAmount: bigint; requiresDeposit: boolean }[]): Taken[] => swaps.filter((s) => s.requiresDeposit).map((s) => ({ token: s.sendingAssetId, amount: s.fromAmount }))

/** A call that bridges; throws when the data has another form. */
export function readBridgeCall(data: Hex): LifiBridgeCall {
  const [selector, args] = [slice(data, 0, 4), slice(data, 4)]
  const [bridge] = decodeAbiParameters(BRIDGE_ONLY, args)
  const taken = bridge.hasSourceSwaps ? deposits(decodeAbiParameters(SWAP_AND_BRIDGE, args)[1]) : [{ token: bridge.sendingAssetId, amount: bridge.minAmount }]
  const call: LifiBridgeCall = { ...bridge, taken }
  if (selector === SWAP_POLYMER_SELECTOR) {
    const own = decodeAbiParameters(SWAP_AND_POLYMER, args)[2]
    call.polymer = { solanaReceiver: own.nonEVMReceiver, solanaAccount: own.solanaReceiverATA, refundTo: own.refundRecipient }
  }
  if (selector === POLYMER_SELECTOR) {
    const own = decodeAbiParameters(POLYMER_ONLY, args)[1]
    call.polymer = { solanaReceiver: own.nonEVMReceiver, solanaAccount: own.solanaReceiverATA }
  }
  return call
}

/** A call that swaps on one chain; throws when the function is unknown or the data has another form. */
export function readSwapCall(data: Hex): LifiSwapCall {
  const [selector, args] = [slice(data, 0, 4), slice(data, 4)]
  if (ONE_SWAP_SELECTORS.includes(selector)) {
    const [, , , receiver, minAmountOut, swap] = decodeAbiParameters(ONE_SWAP, args)
    // These functions take the token without looking at `requiresDeposit`.
    return { receiver, minAmountOut, taken: deposits([{ ...swap, requiresDeposit: true }]) }
  }
  if (!MANY_SWAPS_SELECTORS.includes(selector)) throw new Error(`unknown function ${selector}`)
  const [, , , receiver, minAmountOut, swaps] = decodeAbiParameters(MANY_SWAPS, args)
  return { receiver, minAmountOut, taken: deposits(swaps) }
}
