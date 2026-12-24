import { decodeAbiParameters, parseAbiParameters, zeroAddress, type Hex, type PublicClient } from 'viem'
import { evmReader, readMany } from '../chains/evm-read.ts'
import { isAvoided } from '../settings.ts'
import { isNative } from '../tokens.ts'
import type { Action, BridgeProvider, Chain, FetchFn, Quote } from '../types.ts'
import { APPROVAL_GAS, BASE_GAS, findEvmChain, gasCostUsd, minimumOut, outputUsd, requireRecipient, sameAddress, swapStatus, swapStatusRef, traded, type DexSettings, type DexToken } from './dex.ts'
import { canQuote, encodePath, identityReads, poolCall, quoteCall, readQuote, swapCall, type Pool, type V3Chain } from './v3-contracts.ts'

/**
 * Uniswap v3 and exchanges built like it, called directly: the price comes from the exchange's quoter
 * contract through the chain's own RPC endpoint and the swap goes to its router. No API, key or
 * account. Terms: see "Third-party terms" in docs/PLAN.md.
 */
export interface V3Exchange {
  /** Provider name, also the name to switch it off by. */
  name: string
  tool: string
  chains: V3Chain[]
}

/** Pools tried per pair of tokens, deepest first. */
const POOLS_PER_PAIR = 2

interface Pair {
  from: string
  to: string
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
  style: Pick<V3Chain, 'deadlineInSwap' | 'wrappedName'>
  /** The token to approve; absent when the chain's coin is sent along and wrapped by the router. */
  pays?: string
  /** The router unwraps the coin for the recipient. */
  unwrap: boolean
}

const asAddress = (data: Hex) => decodeAbiParameters(parseAbiParameters('address'), data)[0]
const asNumber = (data: Hex) => decodeAbiParameters(parseAbiParameters('uint256'), data)[0]
/** `liquidity()` */
const LIQUIDITY = '0x1a686502'

/**
 * Makes sure the router and the quoter are the contracts they should be. A call to an address
 * without a contract succeeds and keeps the coins sent with it, so a wrong address would lose them.
 */
async function checkContracts(client: PublicClient, chain: Chain, dex: V3Chain): Promise<void> {
  const reads = identityReads(dex)
  const answers = await readMany(client, chain, reads)
  reads.forEach((r, i) => {
    const data = answers[i]
    if (!data || !sameAddress(asAddress(data), r.expected)) throw new Error(`the exchange contract ${r.to} on ${chain.name} is not the expected one, so it is not used`)
  })
}

/** The pools of each pair that hold liquidity, deepest first. */
async function poolsOf(client: PublicClient, chain: Chain, dex: V3Chain, pairs: Pair[]): Promise<Pool[][]> {
  const wanted = pairs.flatMap((pair, index) => dex.fees.map((fee) => ({ ...pair, index, fee })))
  const found = await readMany(client, chain, wanted.map((w) => poolCall(dex, w.from, w.to, w.fee)))
  const existing = wanted.flatMap((w, i) => {
    const data = found[i]
    const address = data && asAddress(data)
    return address && address !== zeroAddress ? [{ ...w, address }] : []
  })
  const depth = await readMany(client, chain, existing.map((p) => ({ to: p.address, data: LIQUIDITY })))
  const pools = existing.map((p, i) => {
    const data = depth[i]
    return { ...p, liquidity: data ? asNumber(data) : 0n }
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
  return [...direct.map((pool) => ({ hops: [pool] })), ...through].filter((p) => canQuote(dex, p.hops))
}

/** Asks the quoter for every path and keeps the one that delivers most. */
async function bestPath(client: PublicClient, chain: Chain, dex: V3Chain, ask: { paths: Path[]; amount: bigint }): Promise<Priced | undefined> {
  const answers = await readMany(client, chain, ask.paths.map((p) => quoteCall(dex, p.hops, ask.amount)))
  let best: Priced | undefined
  ask.paths.forEach((path, i) => {
    const data = answers[i]
    if (!data) return // This path cannot take the amount.
    const quote = readQuote(dex, path.hops, data)
    if (quote.amountOut > (best?.amountOut ?? 0n)) best = { ...path, ...quote }
  })
  return best
}

function swapActions(quote: Quote): Action[] {
  const { request } = quote
  const { router, pays, path, style, unwrap } = quote.raw as RawQuote
  const data = swapCall(style, { path, unwrap, amountIn: request.amount, minimum: quote.toAmountMin, recipient: requireRecipient(request.toAddress) })
  const approval = pays ? { token: pays, spender: router, amount: request.amount } : undefined
  return [{ kind: 'evm-tx', chainKey: request.from.chainKey, to: router, data, value: pays ? 0n : request.amount, approval }]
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
          raw: { path: encodePath(best.hops), router: dex.router, style: { deadlineInSwap: dex.deadlineInSwap, wrappedName: dex.wrappedName }, pays, unwrap } satisfies RawQuote,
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
