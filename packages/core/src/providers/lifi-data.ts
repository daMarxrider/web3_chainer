import { decodeAbiParameters, encodeAbiParameters, parseAbiParameters, slice, toFunctionSelector, type AbiParameter, type Address, type Hex } from 'viem'

/**
 * Reads the calls of LI.FI's contract, as published in https://github.com/lifinance/contracts (src/Facets).
 * Every bridge has its own function, but all of them start with the same `BridgeData`, and those that swap
 * first go on with the list of swaps. What follows is the bridge's own, and is read for Polymer (CCTP) and for
 * LI.FI's own intents only, which also swap on one chain.
 */

const BRIDGE = 'bytes32 transactionId, string bridge, string integrator, address referrer, address sendingAssetId, address receiver, uint256 minAmount, uint256 destinationChainId, bool hasSourceSwaps, bool hasDestinationCall'
const SWAP = 'address callTo, address approveTo, address sendingAssetId, address receivingAssetId, uint256 fromAmount, bytes callData, bool requiresDeposit'
const POLYMER = 'uint256 polymerTokenFee, uint256 maxCCTPFee, bytes32 nonEVMReceiver, bytes32 solanaReceiverATA, uint32 minFinalityThreshold, address refundRecipient, bytes hookData'
const INTENT = `bytes32 dstCallReceiver, bytes32 recipient, address depositAndRefundAddress, uint256 nonce, uint32 expires, uint32 fillDeadline, address inputOracle, bytes32 outputOracle, bytes32 outputSettler, bytes32 outputToken, uint128 outputAmountMultiplier, (${SWAP})[] dstCallSwapData, bytes outputContext`
const TEXTS = 'bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut'

/** The fields as types only, as they stand in a function's signature. */
const bare = (fields: string) => `(${fields.replace(/ \w+(?=[,)]|$)/g, '')})`.replaceAll(' ', '')

/**
 * The bridges' own data, by the name in `startBridgeTokensVia…` and `swapAndStartBridgeTokensVia…`; empty for
 * those without any. From LI.FI's source of 23 December 2026 (commit a145ac6). Left out, as they have another form:
 * Across' "Packed" and "Min" functions, and `startBridgeAttested`.
 */
const OWN_DATA: Record<string, string> = {
  AcrossV4: '(bytes32,bytes32,bytes32,bytes32,uint256,uint128,bytes32,uint32,uint32,uint32,bytes)',
  AcrossV4Swap: '(uint8,bytes,bytes)',
  AllBridge: '(bytes32,uint256,bytes32,uint256,uint8,bool)',
  ArbitrumBridge: '(uint256,uint256,uint256)',
  CelerCircleBridge: '(uint256,uint32)',
  Centrifuge: '(uint256,address)',
  Chainflip: `(bytes,uint32,address,${bare(SWAP)}[],uint256,bytes)`,
  DeBridgeDln: '(bytes,bytes,bytes,uint256)',
  Eco: '(bytes,address,uint64,uint64,bytes,bytes32,address,uint256,bytes)',
  Frax: '(address,uint32,uint256,address,bytes32)',
  Garden: '(address,address,uint256,bytes32,bytes32)',
  GasZip: '(bytes32,uint256)',
  Glacis: '(bytes32,address,uint256,bytes32)',
  GnosisBridge: '',
  LayerSwap: '(bytes32,address,address,bytes32,bytes,uint256)',
  M0: '(bytes32,address,address,bytes32,bytes32,uint128,uint32)',
  Mayan: '(bytes32,address,bytes,address,bytes,address,uint256,address,uint256)',
  MegaETHBridge: '(address,uint32,bool)',
  NEARIntents: '(bytes32,bytes32,address,bytes32,uint256,uint256,address,bytes)',
  OmniBridge: '',
  OptimismBridge: '(address,uint32,bool)',
  PaxosTransit: '(((uint32,address,address),uint256,address,uint256,uint256,address,bytes32,uint256,bytes32),bytes,uint256,address)',
  PolygonBridge: '',
  RelayDepository: '(bytes32,address)',
  Squid: '(uint8,string,string,string,address,(uint8,address,uint256,bytes,bytes)[],bytes,uint256,bool)',
  Stargate: '(uint16,(uint32,bytes32,uint256,uint256,bytes,bytes,bytes),(uint256,uint256),address)',
  Superset: '(bytes,uint256,address,address,uint256,uint32,bytes,uint256)',
  Symbiosis: '(address,bytes32,bytes,bytes,address,address,address[],address,bytes,bool,address,address,bytes,uint256,uint256,bytes)',
  ThorSwap: '(address,string,uint256)',
  Unit: '(address,bytes,uint256)',
  PolymerCCTP: `(${POLYMER}) polymer`,
  LiFiIntentEscrowV2: `(${INTENT}) intent`,
}

interface KnownCall {
  name: string
  kind: 'bridge' | 'swap-and-bridge' | 'one-swap' | 'swaps'
  params: readonly AbiParameter[]
}
/** Every function of LI.FI's contract that this app lets a wallet call, by selector. */
export const KNOWN_CALLS = new Map<Hex, KnownCall>()
const know = (name: string, types: string[], kind: KnownCall['kind'], params: string[]) =>
  KNOWN_CALLS.set(toFunctionSelector(`${name}(${types.filter(Boolean).join(',')})`), { name, kind, params: parseAbiParameters(params.filter(Boolean).join(', ')) as readonly AbiParameter[] })

for (const [name, own] of Object.entries(OWN_DATA)) {
  const types = own.includes(' ') ? bare(own.replace(/^\(|\) \w+$/g, '')) : own
  know(`startBridgeTokensVia${name}`, [bare(BRIDGE), types], 'bridge', [`(${BRIDGE}) bridge`, own])
  know(`swapAndStartBridgeTokensVia${name}`, [bare(BRIDGE), `${bare(SWAP)}[]`, types], 'swap-and-bridge', [`(${BRIDGE}) bridge`, `(${SWAP})[] swaps`, own])
}
for (const tokens of ['ERC20ToERC20', 'ERC20ToNative', 'NativeToERC20']) {
  const texts = bare(TEXTS).slice(1, -1)
  know(`swapTokensSingleV3${tokens}`, [texts, bare(SWAP)], 'one-swap', [TEXTS, `(${SWAP}) swap`])
  know(`swapTokensMultipleV3${tokens}`, [texts, `${bare(SWAP)}[]`], 'swaps', [TEXTS, `(${SWAP})[] swaps`])
}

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
  intent?: LifiIntent
}
/** An order that somebody else fills: what the recipient must get for it. */
export interface LifiIntent {
  recipient: Hex
  refundTo: Address
  outputToken: Hex
  /** What must arrive at least, for the least the swaps before may give. */
  outputAmount: bigint
}
export interface LifiSwapCall {
  receiver: Address
  minAmountOut: bigint
  taken: Taken[]
}

interface Bridge {
  sendingAssetId: Address
  receiver: Address
  minAmount: bigint
  destinationChainId: bigint
  hasSourceSwaps: boolean
  hasDestinationCall: boolean
}
interface Swap {
  sendingAssetId: Address
  fromAmount: bigint
  requiresDeposit: boolean
}
interface Polymer {
  nonEVMReceiver: Hex
  solanaReceiverATA: Hex
  refundRecipient: Address
}
interface Intent {
  recipient: Hex
  depositAndRefundAddress: Address
  outputToken: Hex
  outputAmountMultiplier: bigint
}

/** The call by its function and arguments. Only the one way in which LI.FI writes it is accepted. */
function readCall(data: Hex): { kind: KnownCall['kind']; args: Record<string, unknown> } {
  const selector = slice(data, 0, 4).toLowerCase() as Hex
  const known = KNOWN_CALLS.get(selector)
  if (!known) throw new Error(`unknown function ${selector}`)
  const given = slice(data, 4).toLowerCase()
  const values = decodeAbiParameters(known.params, given as Hex)
  if (encodeAbiParameters(known.params, values) !== given) throw new Error('unusual layout')
  return { kind: known.kind, args: Object.fromEntries(known.params.map((p, i) => [p.name ?? 'own', values[i]])) }
}

const deposits = (swaps: readonly Swap[]): Taken[] => swaps.filter((s) => s.requiresDeposit).map((s) => ({ token: s.sendingAssetId, amount: s.fromAmount }))

/** A call that bridges; throws for any other one. */
export function readBridgeCall(data: Hex): LifiBridgeCall {
  const { kind, args } = readCall(data)
  if (kind !== 'bridge' && kind !== 'swap-and-bridge') throw new Error('it is no transfer to another chain')
  const { bridge, swaps, polymer, intent } = args as { bridge: Bridge; swaps?: Swap[]; polymer?: Polymer; intent?: Intent }
  if (bridge.hasSourceSwaps !== (swaps !== undefined)) throw new Error('unclear whether it swaps first')
  return {
    ...bridge,
    taken: swaps ? deposits(swaps) : [{ token: bridge.sendingAssetId, amount: bridge.minAmount }],
    // Without a swap nothing is left over.
    polymer: polymer && { solanaReceiver: polymer.nonEVMReceiver, solanaAccount: polymer.solanaReceiverATA, refundTo: swaps && polymer.refundRecipient },
    intent: intent && { recipient: intent.recipient, refundTo: intent.depositAndRefundAddress, outputToken: intent.outputToken, outputAmount: (bridge.minAmount * intent.outputAmountMultiplier) / 10n ** 18n },
  }
}

/** A call that swaps on one chain; throws for any other one. */
export function readSwapCall(data: Hex): LifiSwapCall {
  const { kind, args } = readCall(data)
  if (kind !== 'one-swap' && kind !== 'swaps') throw new Error('it is no swap on one chain')
  const { receiver, minAmountOut, swap, swaps = [] } = args as { receiver: Address; minAmountOut: bigint; swap?: Swap; swaps?: Swap[] }
  // The functions for one swap take the token without looking at `requiresDeposit`.
  return { receiver, minAmountOut, taken: deposits(swap ? [{ ...swap, requiresDeposit: true }] : swaps) }
}

/** Whether the data is an order of LI.FI's intents, which can be for one chain as well. */
export const isIntent = (data: string) => !!KNOWN_CALLS.get(data.slice(0, 10).toLowerCase() as Hex)?.name.endsWith('LiFiIntentEscrowV2')
