import { formatUnits } from 'viem'
import { BUILTIN_CHAINS, builtinTokens, UTXO_COINS } from '../chains/utxo-coins.ts'
import { solanaRpc } from '../chains/solana.ts'
import { fetchJson } from '../http.ts'
import { defaultRpcUrls } from '../rpc.ts'
import type { Settings } from '../settings.ts'
import { isNative } from '../tokens.ts'
import type { Action, BridgeProvider, Chain, ChainFamily, FetchFn, Quote, QuoteRequest, Token, TransferStatus } from '../types.ts'
import { checkLifiSolana, checkLifiStep } from './lifi-check.ts'

const API = 'https://li.quest/v1'

interface LifiToken {
  address: string
  chainId: number
  symbol: string
  decimals: number
  priceUSD?: string
  name?: string
  verificationStatus?: string
}
interface LifiChain {
  chainType: 'EVM' | 'SVM' | 'UTXO' | 'MVM' | 'TVM'
  key: string
  id: number
  name: string
  mainnet: boolean
  multicallAddress?: string
  diamondAddress?: string
  nativeToken: LifiToken
  metamask: { rpcUrls: string[] }
}
interface LifiCost {
  name?: string
  amount?: string
  amountUSD?: string
  token?: Partial<LifiToken>
  included?: boolean
}
/** One step of a LI.FI route: a single transaction on the source chain. */
export interface LifiStep {
  tool: string
  action: { fromToken: LifiToken; toToken: LifiToken; fromChainId: number; toChainId: number; fromAmount?: string; fromAddress?: string; toAddress?: string; slippage?: number }
  estimate: {
    approvalAddress: string
    toAmount: string
    toAmountMin: string
    toAmountUSD?: string
    executionDuration: number
    feeCosts?: LifiCost[]
    gasCosts?: LifiCost[]
  }
  includedSteps?: { action: { fromToken: LifiToken; toToken: LifiToken; slippage?: number } }[]
  transactionRequest?: { from?: string; chainId?: number; to?: string; data: string; value?: string; gasLimit?: string; svmTransactionVersion?: string }
}

const toToken = (t: LifiToken, chainKey: string): Token => ({
  chainKey,
  address: t.address,
  symbol: t.symbol,
  decimals: t.decimals,
  priceUsd: t.priceUSD ? Number(t.priceUSD) : undefined,
  name: t.name,
  screening: t.verificationStatus === 'verified' || t.verificationStatus === 'flagged' || t.verificationStatus === 'unverified' ? t.verificationStatus : undefined,
})

const FAMILY: Partial<Record<LifiChain['chainType'], ChainFamily>> = { EVM: 'evm', SVM: 'solana', UTXO: 'bitcoin' }

/** Keys of the Bitcoin-family chains LI.FI listed on the last call to lifiChains. */
const lifiKnows = new Set<string>()

/** The tokens of a chain LI.FI does not list (Litecoin, Dogecoin, Dash, Bitcoin Cash, Solana Devnet); empty when LI.FI has to be asked. */
const ownTokens = (chain: Chain) => (chain.family === 'evm' || lifiKnows.has(chain.key) ? [] : builtinTokens(chain.key))

/** The chains LI.FI can route that this app has an adapter for (EVM, Solana, Bitcoin), mainnets and testnets. */
export async function lifiChains(fetchFn: FetchFn): Promise<Chain[]> {
  const { chains } = await fetchJson<{ chains: LifiChain[] }>(fetchFn, `${API}/chains?chainTypes=EVM,SVM,UTXO`)
  for (const c of chains) if (c.chainType === 'UTXO') lifiKnows.add(c.key)
  return chains.flatMap((c): Chain[] => {
    const family = FAMILY[c.chainType]
    // UTXO chains need a coin definition here (address format, key path); others are left out.
    if (!family || (family === 'bitcoin' && !UTXO_COINS[c.key])) return []
    // LI.FI lists JSON-RPC nodes for UTXO chains; this app reads them through Esplora instead.
    const rpcUrls = family === 'bitcoin' ? UTXO_COINS[c.key]!.endpoints : defaultRpcUrls({ family, id: c.id }, c.metamask.rpcUrls)
    return [
      {
        family,
        key: c.key,
        id: c.id,
        name: c.name,
        nativeSymbol: c.nativeToken.symbol,
        nativePriceUsd: c.nativeToken.priceUSD ? Number(c.nativeToken.priceUSD) : undefined,
        rpcUrls,
        multicall: c.multicallAddress,
        lifiContract: c.diamondAddress,
        testnet: !c.mainnet,
      },
    ]
  })
}

/** Every chain of the app: LI.FI's and the built-in ones, with the user's own RPC node (setting `rpc`) in place of the default endpoints. */
export async function appChains(fetchFn: FetchFn, ownRpc: Record<string, string>): Promise<Chain[]> {
  const found = await lifiChains(fetchFn)
  const all = [...found, ...BUILTIN_CHAINS.filter((t) => !found.some((c) => c.key === t.key))]
  return all.map((c) => (ownRpc[c.key] ? { ...c, rpcUrls: [ownRpc[c.key]] } : c))
}

/** Looks a token up by symbol or contract address. */
export async function lifiToken(fetchFn: FetchFn, chain: Chain, symbolOrAddress: string): Promise<Token> {
  const own = ownTokens(chain)
  if (own.length > 0) {
    const found = own.find((t) => t.symbol.toLowerCase() === symbolOrAddress.toLowerCase() || t.address === symbolOrAddress)
    const names = own.map((t) => t.symbol).join(' and ')
    if (!found) throw new Error(`${chain.name} only has ${own.length === 1 ? `its own coin (${names})` : names} here`)
    return found
  }
  const t = await fetchJson<LifiToken>(fetchFn, `${API}/token?chain=${chain.id}&token=${encodeURIComponent(symbolOrAddress)}`)
  return toToken(t, chain.key)
}

/** Every token LI.FI can route on a chain, or the app's own list for a chain it does not know. */
export async function lifiTokens(fetchFn: FetchFn, chain: Chain): Promise<Token[]> {
  const own = ownTokens(chain)
  if (own.length > 0) return own
  const { tokens } = await fetchJson<{ tokens: Record<string, LifiToken[]> }>(fetchFn, `${API}/tokens?chains=${chain.id}`)
  return (tokens[chain.id] ?? []).map((t) => toToken(t, chain.key))
}

/** A cost without a USD value is an error: as 0 it would make the route look cheaper than it is and win the ranking. */
function costUsd(cost: LifiCost, tool: string, testnet: boolean): number {
  const usd = Number(cost.amountUSD ?? Number.NaN)
  const something = Number(cost.amount ?? 0) > 0
  if (Number.isFinite(usd) && (usd !== 0 || !something || testnet)) return usd
  if (cost.amount === '0') return 0
  // LI.FI rounds to four decimals, so "0" can be a tiny cost or a missing price: the coin's own price tells.
  const { priceUSD, decimals } = cost.token ?? {}
  if (usd === 0 && Number(priceUSD) > 0 && decimals !== undefined) return (Number(cost.amount) / 10 ** decimals) * Number(priceUSD)
  throw new Error(`LI.FI gives no USD value for a cost of the route over ${tool}${cost.name ? ` (${cost.name})` : ''}, so the route is not offered`)
}

/** Converts a LI.FI step into the common Quote shape. Coins of test networks have no price, so their costs may be 0. Exported for tests. */
export function normalizeLifiStep(step: LifiStep, request: QuoteRequest, testnet = false): Quote {
  const sumUsd = (costs: LifiCost[] | undefined) => (costs ?? []).reduce((sum, c) => sum + costUsd(c, step.tool, testnet), 0)
  const via = new Set<string>()
  for (const part of step.includedSteps ?? []) {
    via.add(part.action.fromToken.symbol)
    via.add(part.action.toToken.symbol)
  }
  return {
    provider: 'lifi',
    tool: step.tool,
    request,
    toAmount: BigInt(step.estimate.toAmount),
    toAmountMin: BigInt(step.estimate.toAmountMin),
    toAmountUsd: step.estimate.toAmountUSD ? Number(step.estimate.toAmountUSD) : undefined,
    // Gas is always extra; fees marked "included" are already taken out of toAmount.
    costUsd: sumUsd(step.estimate.gasCosts) + sumUsd(step.estimate.feeCosts?.filter((c) => c.included === false)),
    etaSeconds: step.estimate.executionDuration,
    viaSymbols: [...via],
    raw: step,
    statusRef: { tool: step.tool, fromChain: step.action.fromChainId, toChain: step.action.toChainId, toToken: request.to.address },
  }
}

/** Builds the transaction to sign from a step that LI.FI has filled in with transaction data. Exported for tests. */
export function lifiAction(step: LifiStep, request: QuoteRequest, family: ChainFamily = 'evm'): Action {
  const tx = step.transactionRequest
  if (!tx) throw new Error('LI.FI returned no transaction for this route')
  const chainKey = request.from.chainKey
  if (family === 'solana') return { kind: 'solana-tx', chainKey, transaction: tx.data }
  if (family === 'bitcoin') {
    if (!tx.to || tx.value === undefined) throw new Error('LI.FI returned a Bitcoin transaction without a recipient or amount')
    return { kind: 'utxo-psbt', chainKey, psbt: tx.data, to: tx.to, amount: BigInt(tx.value) }
  }
  if (!tx.to) throw new Error('LI.FI returned an EVM transaction without a recipient')
  return {
    kind: 'evm-tx',
    chainKey,
    to: tx.to,
    data: tx.data,
    value: BigInt(tx.value ?? 0),
    gasLimit: tx.gasLimit ? BigInt(tx.gasLimit) : undefined,
    approval: isNative(request.from) ? undefined : { token: request.from.address, spender: step.estimate.approvalAddress, amount: request.amount },
  }
}

/** How often a step is asked for again with less slippage before giving up. */
const TIGHTEN_TRIES = 3
/** Below this share of the quoted slippage the transaction would most likely revert or be refunded, so it is not sent. */
const LEAST_SLIPPAGE_SHARE = 0.1

/** The same step with another slippage; LI.FI builds from the one in the included steps. */
const withSlippage = (step: LifiStep, slippage: number): LifiStep => ({
  ...step,
  action: { ...step.action, slippage },
  includedSteps: step.includedSteps?.map((s) => ({ ...s, action: { ...s.action, slippage } })),
})

/** The slippage at which a step's worst case would lie just above `least`. */
function slippageFor({ estimate }: LifiStep, current: number, least: bigint): number {
  const expected = Number(estimate.toAmount)
  const allowed = expected - Number(least)
  const used = expected - Number(estimate.toAmountMin)
  // A tenth is kept back, as the price can move again before the next answer.
  return Math.floor(((current * allowed) / used) * 0.9 * 1e6) / 1e6
}

/** The least a transaction may promise: what the user confirmed, or for a leg nobody saw a quote of, the quote less the slippage. */
function leastOf(quote: Quote): bigint {
  if (quote.confirmedMin !== undefined) return quote.confirmedMin
  const slipped = (quote.toAmount * BigInt(Math.round((1 - quote.request.slippage) * 1e6))) / 1_000_000n
  return slipped < quote.toAmountMin ? slipped : quote.toAmountMin
}

/**
 * Has LI.FI fill in the transaction. LI.FI prices the step anew for it, so its worst case can be lower than
 * the one confirmed; then less slippage is asked for until the transaction itself holds the confirmed one.
 */
async function buildStep(build: (step: LifiStep) => Promise<LifiStep>, quote: Quote): Promise<LifiStep> {
  const quoted = quote.request.slippage
  const least = leastOf(quote)
  let slippage = quoted
  let step = await build(quote.raw as LifiStep)
  for (let i = 0; i < TIGHTEN_TRIES && BigInt(step.estimate.toAmountMin) < least; i++) {
    slippage = slippageFor(step, slippage, least)
    if (slippage < quoted * LEAST_SLIPPAGE_SHARE) break
    step = await build(withSlippage(quote.raw as LifiStep, slippage))
  }
  if (BigInt(step.estimate.toAmountMin) < least) throw new Error('The rate moved below the minimum since the quote; nothing was sent')
  return step
}

interface LifiStatus {
  status: 'NOT_FOUND' | 'INVALID' | 'PENDING' | 'DONE' | 'FAILED'
  substatus?: string
  substatusMessage?: string
  sending?: { token?: { address?: string } }
  receiving?: { amount?: string; txHash?: string; chainId?: number; token?: Partial<LifiToken> }
}

const sameAddress = (a: string | undefined, b: string | undefined) => a !== undefined && a.toLowerCase() === b?.toLowerCase()

/**
 * A refund counts as "back in the wallet" only when LI.FI shows it on the source chain in the token that
 * was sent: after a swap at the start, a bridge refunds the token it was given instead.
 */
const refunded = ({ sending, receiving }: LifiStatus, ref: Quote['statusRef']): TransferStatus => ({
  state: 'failed',
  detail: 'The bridge refunded the transfer to the sender',
  returned: String(receiving?.chainId) === String(ref.fromChain) && sameAddress(receiving?.token?.address, sending?.token?.address),
})

/** PARTIAL: the bridge delivered, but the swap after it failed, so another token arrived than the one asked for. */
function otherToken({ receiving }: LifiStatus): TransferStatus {
  const { symbol, address, decimals } = receiving?.token ?? {}
  const amount = receiving?.amount !== undefined && decimals !== undefined ? `${formatUnits(BigInt(receiving.amount), decimals)} ` : ''
  const what = address ? `${amount}${symbol ?? 'of an unnamed token'} (${address})` : 'LI.FI does not say which one'
  return { state: 'failed', detail: `Another token than the one asked for arrived at the recipient: ${what}. The last swap of the route failed`, destTxId: receiving?.txHash }
}

/** What a transfer LI.FI calls finished really came to. */
function finished(s: LifiStatus, ref: Quote['statusRef']): TransferStatus {
  if (s.substatus === 'REFUNDED') return refunded(s, ref)
  if (s.substatus === 'PARTIAL' && !sameAddress(s.receiving?.token?.address, String(ref.toToken))) return otherToken(s)
  return {
    state: 'done',
    detail: s.substatusMessage ?? s.substatus,
    receivedAmount: s.receiving?.amount ? BigInt(s.receiving.amount) : undefined,
    destTxId: s.receiving?.txHash,
  }
}

const postJson = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

export function lifiProvider(fetchFn: FetchFn, chains: Chain[], settings: Pick<Settings, 'lifi'>): BridgeProvider {
  const chainOf = (key: string) => {
    const chain = chains.find((c) => c.key === key)
    if (!chain) throw new Error(`LI.FI does not know chain "${key}"`)
    return chain
  }
  const chainId = (key: string) => chainOf(key).id

  return {
    name: 'lifi',
    traits: { nonCustodial: true, needsApiKey: false },

    // One request returns every bridge LI.FI can use for the pair, which keeps well inside its
    // limit of 75 route searches per two hours.
    async getQuotes(request, prefer) {
      const { allowBridges, denyBridges } = settings.lifi
      const { routes } = await fetchJson<{ routes: { steps: LifiStep[] }[] }>(
        fetchFn,
        `${API}/advanced/routes`,
        postJson({
          fromChainId: chainId(request.from.chainKey),
          toChainId: chainId(request.to.chainKey),
          fromTokenAddress: request.from.address,
          toTokenAddress: request.to.address,
          fromAmount: request.amount.toString(),
          fromAddress: request.fromAddress,
          toAddress: request.toAddress,
          options: {
            slippage: request.slippage,
            order: prefer === 'fastest' ? 'FASTEST' : 'CHEAPEST',
            // Only routes that are a single transaction on the source chain.
            allowSwitchChain: false,
            bridges: { allow: allowBridges.length ? allowBridges : undefined, deny: denyBridges.length ? denyBridges : undefined },
          },
        }),
      )
      // A route that cannot be used is left out; the reason is only told when no other one remains.
      const problems: Error[] = []
      const quotes = routes.filter((r) => r.steps.length === 1).flatMap((r) => {
        try {
          return [normalizeLifiStep(r.steps[0]!, request, chains.find((c) => c.key === request.from.chainKey)?.testnet)]
        } catch (err) {
          problems.push(err as Error)
          return []
        }
      })
      if (quotes.length === 0 && problems[0]) throw problems[0]
      return quotes
    },

    async buildActions(quote) {
      const step = await buildStep((s) => fetchJson<LifiStep>(fetchFn, `${API}/advanced/stepTransaction`, postJson(s)), quote)
      const from = chainOf(quote.request.from.chainKey)
      const action = lifiAction(step, quote.request, from.family)
      const terms = { quote, least: leastOf(quote), from, to: chainOf(quote.request.to.chainKey) }
      await checkLifiStep(step, terms)
      if (action.kind === 'solana-tx') await checkLifiSolana(solanaRpc(from.rpcUrls, fetchFn), action.transaction, terms)
      return [action]
    },

    async getStatus(txId, ref): Promise<TransferStatus> {
      const params = new URLSearchParams({ txHash: txId, fromChain: String(ref.fromChain), toChain: String(ref.toChain) })
      if (ref.fromChain !== ref.toChain) params.set('bridge', String(ref.tool))
      let s: LifiStatus
      try {
        s = await fetchJson<LifiStatus>(fetchFn, `${API}/status?${params}`)
      } catch (err) {
        // Right after broadcast LI.FI may not have indexed the transaction yet.
        return { state: 'pending', detail: (err as Error).message }
      }
      if (s.status === 'DONE') return finished(s, ref)
      const detail = s.substatusMessage ?? s.substatus
      if (s.status === 'FAILED') return s.substatus === 'REFUNDED' ? refunded(s, ref) : { state: 'failed', detail }
      // INVALID: LI.FI does not tie the transaction to this bridge (yet). That says nothing about the money, so it is no end.
      return { state: 'pending', detail: s.status === 'INVALID' ? (detail ?? 'LI.FI cannot match the transaction to the bridge yet') : detail }
    },
  }
}
