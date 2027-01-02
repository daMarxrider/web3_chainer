import { encodeFunctionData, stringToHex, type Address } from 'viem'
import { UTXO_COINS } from '../chains/utxo-coins.ts'
import { fetchJson } from '../http.ts'
import { isNative } from '../tokens.ts'
import type { Action, BridgeProvider, Chain, FetchFn, Quote, QuoteRequest, Token, TransferStatus } from '../types.ts'
import { swapMemo } from './thor-memo.ts'

/** What differs between THORChain and Maya Protocol, which share one node API. */
export interface ThorConfig {
  name: 'thorchain' | 'maya'
  /** Node API root, ending in the module name ("…/thorchain"). */
  api: string
  /** LI.FI chain key -> the network's chain code. */
  chainCodes: Record<string, string>
  /** LI.FI chain key -> the native asset on that chain. */
  nativeAssets: Record<string, string>
  /** The network's short codes for assets in memos, each for one asset. */
  shortAssets: Record<string, string>
}

// Public node run for public use (THORChain developer docs name this gateway); no key, 50 000 requests per day per IP.
export const THORCHAIN: ThorConfig = {
  name: 'thorchain',
  api: 'https://gateway.liquify.com/chain/thorchain_api/thorchain',
  chainCodes: { eth: 'ETH', bas: 'BASE', ava: 'AVAX', bsc: 'BSC', btc: 'BTC', ltc: 'LTC', doge: 'DOGE', bch: 'BCH', sol: 'SOL' },
  nativeAssets: { eth: 'ETH.ETH', bas: 'BASE.ETH', ava: 'AVAX.AVAX', bsc: 'BSC.BNB', btc: 'BTC.BTC', ltc: 'LTC.LTC', doge: 'DOGE.DOGE', bch: 'BCH.BCH', sol: 'SOL.SOL' },
  // From ShortCode() in the network's common/asset.go.
  shortAssets: { e: 'ETH.ETH', f: 'BASE.ETH', a: 'AVAX.AVAX', s: 'BSC.BNB', b: 'BTC.BTC', l: 'LTC.LTC', d: 'DOGE.DOGE', c: 'BCH.BCH', o: 'SOL.SOL' },
}
export const MAYA: ThorConfig = {
  name: 'maya',
  api: 'https://mayanode.mayachain.info/mayachain',
  chainCodes: { eth: 'ETH', arb: 'ARB', btc: 'BTC', dash: 'DASH' },
  nativeAssets: { eth: 'ETH.ETH', arb: 'ARB.ETH', btc: 'BTC.BTC', dash: 'DASH.DASH' },
  // From ShortCode() and TwoLetterShortCode() in the network's common/asset.go.
  shortAssets: {
    e: 'ETH.ETH',
    ee: 'ETH.ETH',
    a: 'ARB.ETH',
    ae: 'ARB.ETH',
    b: 'BTC.BTC',
    bb: 'BTC.BTC',
    d: 'DASH.DASH',
    dd: 'DASH.DASH',
    et: 'ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7',
    ec: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48',
    ep: 'ETH.PEPE-0X6982508145454CE325DDBE47A25D4EC3D2311933',
    ew: 'ETH.WSTETH-0X7F39C581F595B53C5CB19BD0B3F8DA6C935E2CA0',
    at: 'ARB.USDT-0XFD086BC7CD5C481DCC9C85EBE478A1C0B69FCBB9',
    ac: 'ARB.USDC-0XAF88D065E77C8CC2239327C5EDB3A432268E5831',
    ad: 'ARB.DAI-0XDA10009CBD5D07DD0CECC66161FC93D7C9000DA1',
    ap: 'ARB.PEPE-0X25D887CE7A35172C62FEBFD67A1856F20FAEBB00',
    aw: 'ARB.WSTETH-0X5979D7B546E38E414F7E9822514BE443A4800529',
    ab: 'ARB.WBTC-0X2F2A2543B76A4166549F7AAB2E75BEF0AEFC5B0F',
  },
}

/** Quotes whose own price impact exceeds this are not offered at all. */
const MAX_IMPACT_BPS = 1500

/** Both networks count every asset with 8 decimals. */
const NORMAL = 8
/** The networks write Bitcoin Cash addresses without the "bitcoincash:" prefix, whose colon would also break the memo. */
const destinationOf = (request: QuoteRequest) => request.toAddress.replace(/^bitcoincash:/i, '')
/** Room for a memo in a Bitcoin-family transaction. */
const UTXO_MEMO_BYTES = 80
const rescale = (amount: bigint, from: number, to: number) => (to >= from ? amount * 10n ** BigInt(to - from) : amount / 10n ** BigInt(from - to))

interface NodeQuote {
  inbound_address?: string
  router?: string
  expiry: number
  memo: string
  expected_amount_out: string
  recommended_min_amount_in?: string
  recommended_gas_rate?: string
  gas_rate_units?: string
  total_swap_seconds?: number
  inbound_confirmation_seconds?: number
  outbound_delay_seconds?: number
  fees: { total: string; slippage_bps?: number }
}
interface Inbound {
  chain: string
  address: string
  router?: string
  halted: boolean
  chain_trading_paused?: boolean
  global_trading_paused?: boolean
}
interface TxStatus {
  planned_out_txs?: { refund: boolean }[]
  out_txs?: { id: string; coins: { asset: string; amount: string }[] }[]
  stages: {
    inbound_observed?: { completed: boolean }
    inbound_finalised?: { completed: boolean }
    swap_status?: { pending: boolean }
    swap_finalised?: { completed: boolean }
    outbound_signed?: { completed: boolean }
  }
}

const routerAbi = [
  {
    type: 'function',
    name: 'depositWithExpiry',
    stateMutability: 'payable',
    inputs: [
      { name: 'vault', type: 'address' },
      { name: 'asset', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'memo', type: 'string' },
      { name: 'expiration', type: 'uint256' },
    ],
    outputs: [],
  },
] as const

/** Wei (or smallest unit) per gas unit for the rate units the nodes report. */
const GAS_UNIT: Record<string, number> = { gwei: 1e9, nAVAX: 1e9, mwei: 1e6, centigwei: 1e7, satsperbyte: 1, lamport: 1 }

interface Pool {
  asset: string
  status: string
  /** THORChain only: price in USD with 8 decimals. */
  asset_tor_price?: string
  /** Maya only: both sides of the pool. */
  balance_cacao?: string
  balance_asset?: string
}

/** CACAO per unit of the asset, as the pool's two sides give it. */
const cacaoPrice = (p: Pool) => Number(p.balance_cacao ?? 0) / Number(p.balance_asset ?? 0)

/**
 * USD price of each pool's asset, where the network's own numbers give one. THORChain states it. Maya does
 * not, so the asset is compared with the deepest USDC or USDT pool there.
 */
function poolPrices(pools: Pool[]): Map<string, number> {
  const depth = (p: Pool) => Number(p.balance_cacao ?? 0)
  const dollars = pools.filter((p) => /\.USD[CT]-/.test(p.asset) && depth(p) > 0).sort((a, b) => depth(b) - depth(a))[0]
  const priceOf = (p: Pool) => (p.asset_tor_price !== undefined ? Number(p.asset_tor_price) / 1e8 : dollars && cacaoPrice(p) / cacaoPrice(dollars))
  return new Map(pools.flatMap((p): [string, number][] => {
    const price = priceOf(p)
    return price !== undefined && Number.isFinite(price) && price > 0 ? [[p.asset, price]] : []
  }))
}

/** Rough cost of the deposit transaction in USD. Unknown is an error: as 0 it would make the swap look free and win the ranking. */
function depositGasUsd(name: string, family: Chain['family'], price: number | undefined, native: boolean, q: NodeQuote): number {
  const unit = q.gas_rate_units ? GAS_UNIT[q.gas_rate_units] : undefined
  const rate = Number(q.recommended_gas_rate)
  if (!price) throw new Error(`What the ${name} deposit costs is unknown, as its coin has no price; the swap is not offered`)
  if (!unit || !(rate > 0)) throw new Error(`What the ${name} deposit costs is unknown, as the network gives no usable fee rate (${q.recommended_gas_rate ?? 'none'} ${q.gas_rate_units ?? ''}); the swap is not offered`)
  if (family === 'bitcoin') return ((rate * 220) / 1e8) * price
  if (family === 'solana') return ((rate * unit) / 1e9) * price
  return ((rate * unit * (native ? 45_000 : 110_000)) / 1e18) * price
}

export function thorProvider(fetchFn: FetchFn, config: ThorConfig, chains: Chain[] = []): BridgeProvider {
  let poolCache: { at: number; assets: string[]; prices: Map<string, number> } | undefined
  const pools = async () => {
    if (poolCache && Date.now() - poolCache.at < 5 * 60_000) return poolCache
    const list = (await fetchJson<Pool[]>(fetchFn, `${config.api}/pools`)).filter((p) => p.status === 'Available')
    poolCache = { at: Date.now(), assets: list.map((p) => p.asset), prices: poolPrices(list) }
    return poolCache
  }

  let inboundCache: { at: number; list: Inbound[] } | undefined
  /** Vaults and halt flags per chain. `fresh` asks again: right before a deposit nothing older than now will do. */
  const inbounds = async (fresh = false): Promise<Inbound[]> => {
    if (!fresh && inboundCache && Date.now() - inboundCache.at < 60_000) return inboundCache.list
    inboundCache = { at: Date.now(), list: await fetchJson<Inbound[]>(fetchFn, `${config.api}/inbound_addresses`) }
    return inboundCache.list
  }

  /** Why the network does not swap through a chain right now, or undefined when it does. */
  const pausedReason = (list: Inbound[], code: string): string | undefined => {
    const entry = list.find((i) => i.chain === code)
    if (!entry) return `${config.name} lists no vault for ${code} right now`
    if (entry.global_trading_paused) return `${config.name} has paused all trading right now`
    return entry.halted || entry.chain_trading_paused ? `${config.name} has paused ${code} right now` : undefined
  }
  /**
   * Refuses a swap when the network has halted the chain it starts from or the one it pays out
   * on. A deposit into a halted chain is not seen, and a payout on one waits until it resumes.
   */
  const refusePaused = (list: Inbound[], request: QuoteRequest): void => {
    const codes = new Set([config.chainCodes[request.from.chainKey]!, config.chainCodes[request.to.chainKey]!])
    for (const code of codes) {
      const why = pausedReason(list, code)
      if (why) throw new Error(`${why}; no swap through it is offered until it resumes`)
    }
  }

  /** The network's name for a token, or undefined if it does not trade here. */
  const assetOf = (token: Token, available: string[]): string | undefined => {
    const code = config.chainCodes[token.chainKey]
    if (!code) return undefined
    if (isNative(token)) {
      const native = config.nativeAssets[token.chainKey]
      return native && available.includes(native) ? native : undefined
    }
    return available.find((a) => a.startsWith(`${code}.`) && a.split('-')[1]?.toLowerCase() === token.address.toLowerCase())
  }

  async function nodeQuote(request: QuoteRequest, fromAsset: string, toAsset: string): Promise<NodeQuote> {
    const params = new URLSearchParams({
      from_asset: fromAsset,
      to_asset: toAsset,
      amount: rescale(request.amount, request.from.decimals, NORMAL).toString(),
      destination: destinationOf(request),
    })
    // A refund address goes into the memo, which Bitcoin-family deposits have only 80 bytes for; their vaults refund to the sending address anyway.
    if (!UTXO_COINS[request.from.chainKey]) params.set('refund_address', request.fromAddress)
    return fetchJson<NodeQuote>(fetchFn, `${config.api}/quote/swap?${params}`)
  }

  const outAmount = (q: NodeQuote, to: Token) => {
    // The node answers without an amount when the swap would pay out less than the outbound fee.
    if (!q.expected_amount_out) throw new Error('This amount is too small to swap: the payout would not cover the network fee')
    return rescale(BigInt(q.expected_amount_out), NORMAL, to.decimals)
  }

  return {
    name: config.name,
    traits: { nonCustodial: true, needsApiKey: false },

    async getQuotes(request) {
      const { assets: available, prices } = await pools()
      const [fromAsset, toAsset] = [assetOf(request.from, available), assetOf(request.to, available)]
      if (!fromAsset || !toAsset || fromAsset === toAsset) return []
      // A halted chain gives no quote, so it is never ranked, chosen or saved as a route.
      refusePaused(await inbounds(), request)

      let q: NodeQuote
      try {
        q = await nodeQuote(request, fromAsset, toAsset)
      } catch (err) {
        // Bitcoin-family deposits carry the memo in a data output of at most 80 bytes; long destination addresses do not fit.
        if (/memo too long/.test((err as Error).message)) return []
        // The node's own refusal for a halt the flags did not show yet, in the app's words.
        if (/trading is (halted|paused)/i.test((err as Error).message)) throw new Error(`${config.name} has paused trading for this swap right now; it is not offered until trading resumes`)
        throw err
      }
      const normalised = rescale(request.amount, request.from.decimals, NORMAL)
      if (q.recommended_min_amount_in && normalised < BigInt(q.recommended_min_amount_in)) {
        throw new Error(`${request.amount} is below the ${config.name} minimum for this swap; amounts this small are usually lost to fees`)
      }
      const toAmount = outAmount(q, request.to)
      // Thin pools: the price impact of the swap itself is already in the quote, but a pool that moves
      // this much between quote and settlement can move further. A tenth of the impact is added to the
      // worst case and counted as expected loss, so deep pools win over shallow ones at similar quotes.
      const impactBps = q.fees.slippage_bps ?? 0
      if (impactBps > MAX_IMPACT_BPS) throw new Error(`The ${config.name} pool is too thin for this amount (${(impactBps / 100).toFixed(1)} % price impact)`)
      const riskBps = Math.ceil(impactBps / 10)
      const bps = BigInt(Math.round(request.slippage * 10_000) + riskBps)
      const outPrice = request.to.priceUsd ?? prices.get(toAsset) ?? 0
      const outUsd = (Number(toAmount) / 10 ** request.to.decimals) * outPrice
      const chain = chains.find((c) => c.key === request.from.chainKey)
      // Litecoin, Dogecoin, Dash and Bitcoin Cash have no price in the chain list; the network's pools have one.
      const coinPrice = chain?.nativePriceUsd ?? prices.get(config.nativeAssets[request.from.chainKey]!)
      return [
        {
          provider: config.name,
          tool: config.name,
          request,
          toAmount,
          toAmountMin: (toAmount * (10_000n - bps)) / 10_000n,
          // Pool and outbound fees are already taken from the output; this is the fee for the deposit transaction itself.
          riskUsd: (outUsd * riskBps) / 10_000,
          costUsd: depositGasUsd(config.name, UTXO_COINS[request.from.chainKey] ? 'bitcoin' : (chain?.family ?? 'evm'), coinPrice, isNative(request.from), q),
          etaSeconds: q.total_swap_seconds ?? (q.inbound_confirmation_seconds ?? 0) + (q.outbound_delay_seconds ?? 0) + 6,
          viaSymbols: [request.from.symbol, request.to.symbol],
          raw: { fromAsset, toAsset },
          statusRef: { toDecimals: request.to.decimals },
        } satisfies Quote,
      ]
    },

    async buildActions(quote): Promise<Action[]> {
      const { request } = quote
      const { fromAsset, toAsset } = quote.raw as { fromAsset: string; toAsset: string }
      // Vault addresses change and quotes expire after about ten minutes, so ask again right before sending.
      const q = await nodeQuote(request, fromAsset, toAsset)
      if (outAmount(q, request.to) < quote.toAmountMin) throw new Error(`The ${config.name} rate moved below your minimum since the quote; nothing was sent`)

      const code = config.chainCodes[request.from.chainKey]!
      // Asked again, not taken from the quote: a chain can be halted between the quote and the deposit.
      const list = await inbounds(true)
      try {
        refusePaused(list, request)
      } catch (err) {
        throw new Error(`${(err as Error).message}. Nothing was sent.`)
      }
      const inbound = list.find((i) => i.chain === code)!
      if (!q.inbound_address || q.inbound_address !== inbound.address) throw new Error(`${config.name} returned inconsistent deposit addresses; refusing to send`)

      const chainKey = request.from.chainKey
      // The node's own tolerance parameter is not used for the limit: it rejects small tolerances that are fine in practice.
      const memo = swapMemo(q.memo, {
        network: config.name,
        shortAssets: config.shortAssets,
        asset: toAsset,
        destination: destinationOf(request),
        refund: request.fromAddress,
        limit: rescale(quote.toAmountMin, request.to.decimals, NORMAL),
        maxBytes: UTXO_COINS[chainKey] ? UTXO_MEMO_BYTES : undefined,
      })
      const vault = inbound.address
      const native = isNative(request.from)
      if (UTXO_COINS[chainKey]) return [{ kind: 'utxo-send', chainKey, to: vault, amount: request.amount, memo }]
      if (chainKey === 'sol') return [{ kind: 'solana-transfer', chainKey, to: vault, amount: request.amount, mint: native ? undefined : request.from.address, memo }]
      if (native) return [{ kind: 'evm-tx', chainKey, to: vault, data: stringToHex(memo), value: request.amount }]

      if (!inbound.router) throw new Error(`${config.name} lists no router for ${code}`)
      const data = encodeFunctionData({
        abi: routerAbi,
        functionName: 'depositWithExpiry',
        args: [vault as Address, request.from.address as Address, request.amount, memo, BigInt(Math.floor(Date.now() / 1000) + 3600)],
      })
      return [{ kind: 'evm-tx', chainKey, to: inbound.router, data, value: 0n, approval: { token: request.from.address, spender: inbound.router, amount: request.amount } }]
    },

    async getStatus(txId, ref): Promise<TransferStatus> {
      const id = txId.replace(/^0x/i, '').toUpperCase()
      let s: TxStatus
      try {
        s = await fetchJson<TxStatus>(fetchFn, `${config.api}/tx/status/${/^[0-9A-F]{64}$/.test(id) ? id : txId}`)
      } catch (err) {
        // A 404 means the network has not seen the deposit yet; anything else is the node failing, said as such.
        const text = (err as Error).message
        return { state: 'pending', detail: /responded 404\b/.test(text) ? 'Waiting for the network to see the deposit' : `Could not reach ${config.name} (${text}); trying again` }
      }
      const { stages } = s
      if (!stages.inbound_observed?.completed) return { state: 'pending', detail: 'Waiting for the network to see the deposit' }
      if (!stages.inbound_finalised?.completed) return { state: 'pending', detail: 'Deposit seen, waiting for confirmations' }
      if (stages.swap_status?.pending || !stages.swap_finalised?.completed) return { state: 'pending', detail: 'Swapping' }
      const out = s.out_txs?.[0]
      const finished = stages.outbound_signed ? stages.outbound_signed.completed : !!out
      if (!finished) return { state: 'pending', detail: 'Swap done, sending the payout' }
      const planned = s.planned_out_txs ?? []
      // A swap can also be refunded in part; only a full refund puts the money back in the wallet.
      if (planned.length > 0 && planned.every((p) => p.refund)) return { state: 'failed', detail: `${config.name} refunded the deposit to the sender`, returned: true }
      if (planned.some((p) => p.refund)) return { state: 'failed', detail: `${config.name} refunded only a part of the deposit to the sender and swapped the rest`, returned: false }
      return {
        state: 'done',
        receivedAmount: out?.coins[0] ? rescale(BigInt(out.coins[0].amount), NORMAL, Number(ref.toDecimals)) : undefined,
        destTxId: out?.id,
      }
    },
  }
}

export const thorchainProvider = (fetchFn: FetchFn, chains: Chain[] = []) => thorProvider(fetchFn, THORCHAIN, chains)
export const mayaProvider = (fetchFn: FetchFn, chains: Chain[] = []) => thorProvider(fetchFn, MAYA, chains)
