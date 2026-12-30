import { decodeFunctionResult, encodeFunctionData, parseAbi, type Address, type Hex, type PublicClient } from 'viem'
import { evmReader, readMany } from '../chains/evm-read.ts'
import { isAvoided } from '../settings.ts'
import { isNative } from '../tokens.ts'
import type { Action, BridgeProvider, Chain, FetchFn, Quote } from '../types.ts'
import { APPROVAL_GAS, BASE_GAS, findEvmChain, gasCostUsd, minimumOut, outputUsd, requireRecipient, sameAddress, SWAP_VALID_SECONDS, swapStatus, swapStatusRef, traded, type DexSettings, type DexToken } from './dex.ts'

/** Uniswap v2 and exchanges with the same router, called directly like the v3 ones (uniswap-v3.ts). */
export interface V2Chain {
  /** EVM chain id. */
  id: number
  factory: string
  router: string
  wrapped: DexToken
  /** Tokens worth going through besides the wrapped coin. */
  via: DexToken[]
  /** What the router calls the chain's coin in its method names. */
  coin: 'ETH' | 'AVAX' | 'Metis'
}

export interface V2Exchange {
  /** Provider name, also the name to switch it off by. */
  name: string
  tool: string
  chains: V2Chain[]
}

const abi = parseAbi([
  'function factory() view returns (address)',
  'function WETH() view returns (address)',
  'function WAVAX() view returns (address)',
  'function Metis() view returns (address)',
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[])',
  'function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])',
  'function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[])',
  'function swapExactAVAXForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[])',
  'function swapExactMetisForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[])',
  'function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])',
  'function swapExactTokensForAVAX(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])',
  'function swapExactTokensForMetis(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])',
])
const WRAPPED_GETTER = { ETH: 'WETH', AVAX: 'WAVAX', Metis: 'Metis' } as const
const GAS_PER_POOL = 90_000n

interface RawQuote {
  path: string[]
  router: string
  coin: V2Chain['coin']
}

/** The best path's output, and proof that the router is the expected contract, in one request. */
async function bestPath(client: PublicClient, chain: Chain, dex: V2Chain, ask: { paths: string[][]; amount: bigint }) {
  const to = dex.router
  const [factory, wrapped, ...answers] = await readMany(client, chain, [
    { to, data: encodeFunctionData({ abi, functionName: 'factory' }) },
    { to, data: encodeFunctionData({ abi, functionName: WRAPPED_GETTER[dex.coin] }) },
    ...ask.paths.map((path) => ({ to, data: encodeFunctionData({ abi, functionName: 'getAmountsOut', args: [ask.amount, path as Address[]] }) })),
  ])
  const is = (data: Hex | undefined, expected: string) => data !== undefined && sameAddress(decodeFunctionResult({ abi, functionName: 'factory', data }), expected)
  if (!is(factory, dex.factory) || !is(wrapped, dex.wrapped.address)) throw new Error(`the exchange contract ${to} on ${chain.name} is not the expected one, so it is not used`)
  let best: { path: string[]; amountOut: bigint } | undefined
  ask.paths.forEach((path, i) => {
    const data = answers[i]
    const amountOut = data ? (decodeFunctionResult({ abi, functionName: 'getAmountsOut', data }).at(-1) ?? 0n) : 0n
    if (amountOut > (best?.amountOut ?? 0n)) best = { path, amountOut }
  })
  return best
}

function swapData(quote: Quote): Hex {
  const { request, toAmountMin: minimum } = quote
  const { path, coin } = quote.raw as RawQuote
  const deadline = BigInt(Math.floor(Date.now() / 1000) + SWAP_VALID_SECONDS)
  const rest = [path as Address[], requireRecipient(request.toAddress), deadline] as const
  if (isNative(request.from)) return encodeFunctionData({ abi, functionName: `swapExact${coin}ForTokens`, args: [minimum, ...rest] })
  if (isNative(request.to)) return encodeFunctionData({ abi, functionName: `swapExactTokensFor${coin}`, args: [request.amount, minimum, ...rest] })
  return encodeFunctionData({ abi, functionName: 'swapExactTokensForTokens', args: [request.amount, minimum, ...rest] })
}

function swapActions(quote: Quote): Action[] {
  const { from, amount } = quote.request
  const { router } = quote.raw as RawQuote
  const native = isNative(from)
  return [{ kind: 'evm-tx', chainKey: from.chainKey, to: router, data: swapData(quote), value: native ? amount : 0n, approval: native ? undefined : { token: from.address, spender: router, amount } }]
}

export function v2Provider(exchange: V2Exchange, fetchFn: FetchFn, chains: Chain[], settings: DexSettings): BridgeProvider {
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

      const middles = [dex.wrapped, ...dex.via].filter((t) => !sameAddress(t.address, from) && !sameAddress(t.address, to) && !isAvoided(settings, { ...t, chainKey: chain.key }))
      const paths = [[from, to], ...middles.map((m) => [from, m.address, to])]
      const best = await bestPath(evmReader(chain, fetchFn, settings), chain, dex, { paths, amount: request.amount })
      if (!best) return []
      const via = middles.find((m) => m.address === best.path[1] && best.path.length === 3)
      return [
        {
          provider: exchange.name,
          tool: exchange.tool,
          request,
          toAmount: best.amountOut,
          toAmountMin: minimumOut(best.amountOut, request.slippage),
          toAmountUsd: outputUsd(request, best.amountOut),
          costUsd: await gasCostUsd(chain, fetchFn, GAS_PER_POOL * BigInt(best.path.length - 1) + BASE_GAS + (isNative(request.from) ? 0n : APPROVAL_GAS)),
          etaSeconds: 30,
          viaSymbols: via ? [via.symbol] : [],
          raw: { path: best.path, router: dex.router, coin: dex.coin } satisfies RawQuote,
          statusRef: swapStatusRef(request, isNative(request.to) ? '' : to, dex.router),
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
