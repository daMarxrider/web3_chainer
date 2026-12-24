import { concatHex, decodeFunctionResult, encodeFunctionData, numberToHex, parseAbi, type Address, type Hex } from 'viem'
import type { ReadCall } from '../chains/evm-read.ts'
import { SWAP_VALID_SECONDS, type CoinHandling, type DexToken } from './dex.ts'

/** The calls of Uniswap v3 and of the exchanges built like it, whose contracts differ in small ways. */
export interface V3Chain extends CoinHandling {
  /** EVM chain id. */
  id: number
  factory: string
  quoter: string
  router: string
  /** What tells the pools of one pair apart: fee tiers in hundredths of a basis point, or tick spacings (Aero). */
  fees: number[]
  /** Tokens worth going through besides the wrapped coin. */
  via: DexToken[]
  /** The router takes the deadline with the swap itself instead of with the whole call. */
  deadlineInSwap?: boolean
  /** The router's own names for the wrapped coin, where they are not WETH9 and unwrapWETH9. */
  wrappedName?: 'WMNT' | 'WSEI'
  /** The first quoter (returns the amount only) or Aero's (asked pool by pool) instead of QuoterV2. */
  quoterKind?: 'v1' | 'aero'
}

export interface Pool {
  from: string
  to: string
  fee: number
  address: string
  liquidity: bigint
}

const factoryAbi = parseAbi(['function getPool(address, address, uint24) view returns (address)'])
const spacingFactoryAbi = parseAbi(['function getPool(address, address, int24) view returns (address)'])
const quoterAbi = parseAbi(['function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)'])
const quoterV1Abi = parseAbi(['function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut)'])
const aeroQuoterAbi = parseAbi(['function quoteExactInputSingleV3(address pool, address tokenIn, uint256 amountIn, uint160 sqrtPriceLimitX96) returns (uint256 amountOut, uint160, uint32)'])
const routerAbi = parseAbi([
  'struct ExactInputParams { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }',
  'function exactInput(ExactInputParams params) payable returns (uint256)',
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])',
])
const deadlineRouterAbi = parseAbi([
  'struct ExactInputParams { bytes path; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; }',
  'function exactInput(ExactInputParams params) payable returns (uint256)',
  'function multicall(bytes[] data) payable returns (bytes[])',
])
const unwrapAbi = parseAbi(['function unwrapWETH9(uint256, address) payable', 'function unwrapWMNT(uint256, address) payable', 'function unwrapWSEI(uint256, address) payable'])
const peripheryAbi = parseAbi(['function factory() view returns (address)', 'function WETH9() view returns (address)', 'function WMNT() view returns (address)', 'function WSEI() view returns (address)'])

/** Where a quoter does not say how much gas a swap takes: a generous guess per pool. */
const GAS_PER_POOL = 150_000n

export const encodePath = (hops: Pool[]): Hex => concatHex([hops[0].from as Hex, ...hops.flatMap((h) => [numberToHex(h.fee, { size: 3 }), h.to as Hex])])

export function poolCall(dex: V3Chain, from: string, to: string, fee: number): ReadCall {
  const args = [from as Address, to as Address, fee] as const
  const data = dex.quoterKind === 'aero' ? encodeFunctionData({ abi: spacingFactoryAbi, functionName: 'getPool', args }) : encodeFunctionData({ abi: factoryAbi, functionName: 'getPool', args })
  return { to: dex.factory, data }
}

/** Aero's quoter knows single pools only, so paths through another token are not offered there. */
export const canQuote = (dex: V3Chain, hops: Pool[]) => dex.quoterKind !== 'aero' || hops.length === 1

export function quoteCall(dex: V3Chain, hops: Pool[], amount: bigint): ReadCall {
  const [first] = hops
  if (dex.quoterKind === 'aero') return { to: dex.quoter, data: encodeFunctionData({ abi: aeroQuoterAbi, functionName: 'quoteExactInputSingleV3', args: [first.address as Address, first.from as Address, amount, 0n] }) }
  return { to: dex.quoter, data: encodeFunctionData({ abi: quoterAbi, functionName: 'quoteExactInput', args: [encodePath(hops), amount] }) }
}

export function readQuote(dex: V3Chain, hops: Pool[], data: Hex): { amountOut: bigint; gas: bigint } {
  const gas = GAS_PER_POOL * BigInt(hops.length)
  if (dex.quoterKind === 'aero') return { amountOut: decodeFunctionResult({ abi: aeroQuoterAbi, functionName: 'quoteExactInputSingleV3', data })[0], gas }
  if (dex.quoterKind === 'v1') return { amountOut: decodeFunctionResult({ abi: quoterV1Abi, functionName: 'quoteExactInput', data }), gas }
  const [amountOut, , , measured] = decodeFunctionResult({ abi: quoterAbi, functionName: 'quoteExactInput', data })
  return { amountOut, gas: measured }
}

/** What the router (and the quoter, where it has these) must answer to be the expected contract. */
export function identityReads(dex: V3Chain): (ReadCall & { expected: string })[] {
  const targets = dex.quoterKind === 'aero' ? [dex.router] : [dex.router, dex.quoter]
  return targets.flatMap((to) => {
    const getter = to === dex.router ? (dex.wrappedName ?? 'WETH9') : 'WETH9'
    const wrapped = dex.wrapped && (to === dex.router || !dex.wrappedName) ? [{ to, data: encodeFunctionData({ abi: peripheryAbi, functionName: getter }), expected: dex.wrapped.address }] : []
    return [{ to, data: encodeFunctionData({ abi: peripheryAbi, functionName: 'factory' }), expected: dex.factory }, ...wrapped]
  })
}

export interface SwapOrder {
  path: Hex
  amountIn: bigint
  minimum: bigint
  recipient: Address
  unwrap: boolean
}

/** Routers built like the first Uniswap one read the zero address as themselves; SwapRouter02 reads address 2 that way. */
const ITSELF = { deadlineInSwap: '0x0000000000000000000000000000000000000000', plain: '0x0000000000000000000000000000000000000002' } as const

/** The router call of a swap: the swap itself and, for the chain's coin, its unwrapping, both with the minimum. */
export function swapCall(dex: Pick<V3Chain, 'deadlineInSwap' | 'wrappedName'>, order: SwapOrder): Hex {
  const { path, amountIn, minimum: amountOutMinimum, unwrap } = order
  const deadline = BigInt(Math.floor(Date.now() / 1000) + SWAP_VALID_SECONDS)
  const itself = dex.deadlineInSwap ? ITSELF.deadlineInSwap : ITSELF.plain
  const recipient = unwrap ? itself : order.recipient
  const unwrapCalls = unwrap ? [encodeFunctionData({ abi: unwrapAbi, functionName: `unwrap${dex.wrappedName ?? 'WETH9'}`, args: [amountOutMinimum, order.recipient] })] : []
  if (dex.deadlineInSwap) {
    const swap = encodeFunctionData({ abi: deadlineRouterAbi, functionName: 'exactInput', args: [{ path, recipient, deadline, amountIn, amountOutMinimum }] })
    return encodeFunctionData({ abi: deadlineRouterAbi, functionName: 'multicall', args: [[swap, ...unwrapCalls]] })
  }
  const swap = encodeFunctionData({ abi: routerAbi, functionName: 'exactInput', args: [{ path, recipient, amountIn, amountOutMinimum }] })
  return encodeFunctionData({ abi: routerAbi, functionName: 'multicall', args: [deadline, [swap, ...unwrapCalls]] })
}
