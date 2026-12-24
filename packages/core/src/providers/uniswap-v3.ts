import { concatHex, decodeFunctionResult, encodeFunctionData, numberToHex, parseAbi, zeroAddress, type Address, type Hex, type PublicClient } from 'viem'
import { evmReader, readMany } from '../chains/evm-read.ts'
import { estimateGasUsd } from '../gastopup.ts'
import { isAvoided, type Settings } from '../settings.ts'
import { isNative } from '../tokens.ts'
import type { Action, BridgeProvider, Chain, FetchFn, Quote } from '../types.ts'
import { findEvmChain, minimumOut, outputUsd, requireRecipient, sameAddress, SWAP_VALID_SECONDS, swapStatus, swapStatusRef, traded, type CoinHandling, type DexToken } from './dex.ts'

/**
 * Uniswap v3, called directly: the price comes from the QuoterV2 contract through the chain's own
 * RPC endpoint and the swap goes to SwapRouter02. No API, key or account. Terms: see
 * "Third-party terms" in docs/PLAN.md.
 */
export interface V3Chain extends CoinHandling {
  /** EVM chain id. */
  id: number
  factory: string
  quoter: string
  router: string
  /** Fee tiers in hundredths of a basis point. */
  fees: number[]
  /** Tokens worth going through besides the wrapped coin. */
  via: DexToken[]
}

export interface V3Exchange {
  /** Provider name, also the name to switch it off by. */
  name: string
  tool: string
  chains: V3Chain[]
}

const factoryAbi = parseAbi(['function getPool(address, address, uint24) view returns (address)'])
const peripheryAbi = parseAbi(['function factory() view returns (address)', 'function WETH9() view returns (address)'])
const poolAbi = parseAbi(['function liquidity() view returns (uint128)'])
const quoterAbi = parseAbi(['function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)'])
const routerAbi = parseAbi([
  'struct ExactInputParams { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }',
  'function exactInput(ExactInputParams params) payable returns (uint256)',
  'function unwrapWETH9(uint256 amountMinimum, address recipient) payable',
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])',
])

/** The router reads this recipient as itself: it keeps the wrapped coin so it can unwrap it. */
const ROUTER_ITSELF: Address = '0x0000000000000000000000000000000000000002'
/** On top of the pools' own gas: the transaction, the router and, for a token, its approval. */
const BASE_GAS = 80_000n
const APPROVAL_GAS = 55_000n
/** Pools tried per pair of tokens, deepest first. */
const POOLS_PER_PAIR = 2

interface Pair {
  from: string
  to: string
}
interface Pool extends Pair {
  fee: number
  liquidity: bigint
}
interface Path {
  hops: Pool[]
  via?: DexToken
}
interface Priced extends Path {
  amountOut: bigint
  gas: bigint
}
interface RawQuote {
  path: Hex
  router: string
  /** The token to approve; absent when the chain's coin is sent along and wrapped by the router. */
  pays?: string
  /** The router unwraps the coin for the recipient. */
  unwrap: boolean
}

const encodePath = (hops: Pool[]): Hex => concatHex([hops[0].from as Hex, ...hops.flatMap((h) => [numberToHex(h.fee, { size: 3 }), h.to as Hex])])

/**
 * Makes sure the router and the quoter are the contracts they should be. A call to an address
 * without a contract succeeds and keeps the coins sent with it, so a wrong address would lose them.
 */
async function checkContracts(client: PublicClient, chain: Chain, dex: V3Chain): Promise<void> {
  const reads = [dex.router, dex.quoter].flatMap((to) => [
    { to, functionName: 'factory', expected: dex.factory } as const,
    ...(dex.wrapped ? [{ to, functionName: 'WETH9', expected: dex.wrapped.address } as const] : []),
  ])
  const answers = await readMany(client, chain, reads.map((r) => ({ to: r.to, data: encodeFunctionData({ abi: peripheryAbi, functionName: r.functionName }) })))
  reads.forEach((r, i) => {
    const data = answers[i]
    if (!data || !sameAddress(decodeFunctionResult({ abi: peripheryAbi, functionName: r.functionName, data }), r.expected)) {
      throw new Error(`the exchange contract ${r.to} on ${chain.name} is not the expected one, so it is not used`)
    }
  })
}

/** The pools of each pair that hold liquidity, deepest first. */
async function poolsOf(client: PublicClient, chain: Chain, dex: V3Chain, pairs: Pair[]): Promise<Pool[][]> {
  const wanted = pairs.flatMap((pair, index) => dex.fees.map((fee) => ({ ...pair, index, fee })))
  const found = await readMany(client, chain, wanted.map((w) => ({ to: dex.factory, data: encodeFunctionData({ abi: factoryAbi, functionName: 'getPool', args: [w.from as Address, w.to as Address, w.fee] }) })))
  const existing = wanted.flatMap((w, i) => {
    const data = found[i]
    const address = data && decodeFunctionResult({ abi: factoryAbi, functionName: 'getPool', data })
    return address && address !== zeroAddress ? [{ ...w, address }] : []
  })
  const depth = await readMany(client, chain, existing.map((p) => ({ to: p.address, data: encodeFunctionData({ abi: poolAbi, functionName: 'liquidity' }) })))
  const pools = existing.map(({ from, to, fee, index }, i) => {
    const data = depth[i]
    return { from, to, fee, index, liquidity: data ? decodeFunctionResult({ abi: poolAbi, functionName: 'liquidity', data }) : 0n }
  })
  return pairs.map((_, index) =>
    pools
      .filter((p) => p.index === index && p.liquidity > 0n)
      .sort((a, b) => Number(b.liquidity > a.liquidity) - Number(b.liquidity < a.liquidity))
      .slice(0, POOLS_PER_PAIR),
  )
}

/** Direct pools and paths through one other token. */
async function pathsBetween(client: PublicClient, chain: Chain, dex: V3Chain, ends: Pair & { middles: DexToken[] }): Promise<Path[]> {
  const { from, to, middles } = ends
  const [direct, ...legs] = await poolsOf(client, chain, dex, [{ from, to }, ...middles.flatMap((m) => [{ from, to: m.address }, { from: m.address, to }])])
  const through = middles.flatMap((via, i) => legs[2 * i].flatMap((first) => legs[2 * i + 1].map((second) => ({ hops: [first, second], via }))))
  return [...direct.map((pool) => ({ hops: [pool] })), ...through]
}

/** Asks the quoter for every path and keeps the one that delivers most. */
async function bestPath(client: PublicClient, chain: Chain, dex: V3Chain, ask: { paths: Path[]; amount: bigint }): Promise<Priced | undefined> {
  const answers = await readMany(client, chain, ask.paths.map((p) => ({ to: dex.quoter, data: encodeFunctionData({ abi: quoterAbi, functionName: 'quoteExactInput', args: [encodePath(p.hops), ask.amount] }) })))
  let best: Priced | undefined
  ask.paths.forEach((path, i) => {
    const data = answers[i]
    if (!data) return // This path cannot take the amount.
    const [amountOut, , , gas] = decodeFunctionResult({ abi: quoterAbi, functionName: 'quoteExactInput', data })
    if (amountOut > (best?.amountOut ?? 0n)) best = { ...path, amountOut, gas }
  })
  return best
}

function swapCall(quote: Quote): Hex {
  const { request } = quote
  const { path, unwrap } = quote.raw as RawQuote
  const recipient = requireRecipient(request.toAddress)
  const swap = encodeFunctionData({
    abi: routerAbi,
    functionName: 'exactInput',
    args: [{ path, recipient: unwrap ? ROUTER_ITSELF : recipient, amountIn: request.amount, amountOutMinimum: quote.toAmountMin }],
  })
  const calls = unwrap ? [swap, encodeFunctionData({ abi: routerAbi, functionName: 'unwrapWETH9', args: [quote.toAmountMin, recipient] })] : [swap]
  const deadline = BigInt(Math.floor(Date.now() / 1000) + SWAP_VALID_SECONDS)
  return encodeFunctionData({ abi: routerAbi, functionName: 'multicall', args: [deadline, calls] })
}

type DexSettings = Pick<Settings, 'rpc' | 'avoidTokens'>

async function gasCostUsd(chain: Chain, fetchFn: FetchFn, units: bigint): Promise<number> {
  const { usd, why } = await estimateGasUsd(chain, fetchFn, units)
  if (usd !== undefined) return usd
  // Test coins are worth nothing; on a real chain an unknown cost must not look like a free swap.
  if (chain.testnet) return 0
  throw new Error(`the gas cost on ${chain.name} is unknown, so the swap cannot be compared: ${why}`)
}

function swapActions(quote: Quote): Action[] {
  const { request } = quote
  const { router, pays } = quote.raw as RawQuote
  const approval = pays ? { token: pays, spender: router, amount: request.amount } : undefined
  return [{ kind: 'evm-tx', chainKey: request.from.chainKey, to: router, data: swapCall(quote), value: pays ? 0n : request.amount, approval }]
}

export function v3Provider(exchange: V3Exchange, fetchFn: FetchFn, chains: Chain[], settings: DexSettings): BridgeProvider {
  return {
    name: exchange.name,
    traits: { nonCustodial: true, needsApiKey: false },

    async getQuotes(request): Promise<Quote[]> {
      const chain = findEvmChain(chains, request.from.chainKey)
      const dex = chain && exchange.chains.find((c) => c.id === chain.id)
      if (!dex || request.to.chainKey !== chain.key || request.amount <= 0n) return []
      const from = traded(request.from, dex)
      const to = traded(request.to, dex)
      if (!from || !to || sameAddress(from, to)) return []

      const middles = [...(dex.wrapped ? [dex.wrapped] : []), ...dex.via].filter((t) => !sameAddress(t.address, from) && !sameAddress(t.address, to) && !isAvoided(settings, { ...t, chainKey: chain.key }))
      const client = evmReader(chain, fetchFn, settings)
      const [paths] = await Promise.all([pathsBetween(client, chain, dex, { from, to, middles }), checkContracts(client, chain, dex)])
      const best = await bestPath(client, chain, dex, { paths, amount: request.amount })
      if (!best) return []
      const pays = dex.wrapped && isNative(request.from) ? undefined : from
      const unwrap = dex.wrapped !== undefined && isNative(request.to)
      return [
        {
          provider: exchange.name,
          tool: exchange.tool,
          request,
          toAmount: best.amountOut,
          toAmountMin: minimumOut(best.amountOut, request.slippage),
          toAmountUsd: outputUsd(request, best.amountOut),
          costUsd: await gasCostUsd(chain, fetchFn, best.gas + BASE_GAS + (pays ? APPROVAL_GAS : 0n)),
          etaSeconds: 30,
          viaSymbols: best.via ? [best.via.symbol] : [],
          raw: { path: encodePath(best.hops), router: dex.router, pays, unwrap } satisfies RawQuote,
          statusRef: swapStatusRef(request, unwrap ? '' : to, dex.router),
        },
      ]
    },

    buildActions: (quote) => Promise.resolve(swapActions(quote)),

    getStatus(txId, ref) {
      const chain = findEvmChain(chains, String(ref.chainKey))
      if (!chain) throw new Error(`Chain "${String(ref.chainKey)}" is no longer listed`)
      return swapStatus(evmReader(chain, fetchFn, settings), txId, ref)
    },
  }
}
