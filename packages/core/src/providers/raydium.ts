import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
import { address } from '@solana/kit'
import { readAccounts, type SolanaRpc } from '../chains/solana-tx.ts'
import { solanaRpc } from '../chains/solana.ts'
import { fetchJson } from '../http.ts'
import { isAvoided, type Settings } from '../settings.ts'
import { isNative } from '../tokens.ts'
import type { Action, BridgeProvider, Chain, FetchFn, Quote, QuoteRequest, Token, TransferStatus } from '../types.ts'
import { checkSwapTransaction, SIGNATURE_FEE, TOKEN_2022, WSOL, type OwnAccount } from './raydium-check.ts'

/**
 * Raydium on Solana through its Trade API, which needs no key or account. Its server picks the
 * route and builds the transaction; raydium-check.ts holds that against the quote before the
 * wallet signs. Terms: see "Third-party terms" in docs/PLAN.md.
 */
const API = 'https://transaction-v1.raydium.io'

/** Bid for being included sooner, in lamports for the whole transaction (the API spreads it over 1.4 million compute units). */
const PRIORITY_FEE = 100_000n
/** Deposit for a new token account, in lamports. Some Token-2022 accounts need a little more. */
const ACCOUNT_DEPOSIT = 2_100_000n
/** A swap that loses more than this share of its value to a thin pool is refused. */
const MAX_LOSS = 0.2

/** Names of the tokens Raydium routes through most, for the avoid list; others go by their address. */
const SYMBOLS: Record<string, string> = {
  [WSOL]: 'SOL',
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC',
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT',
  '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R': 'RAY',
  USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB: 'USD1',
}

interface Route {
  swapType: string
  inputMint: string
  inputAmount: string
  outputMint: string
  outputAmount: string
  /** The least the swap may deliver. */
  otherAmountThreshold: string
  slippageBps: number
  /** In percent. */
  priceImpactPct: number
  referrerAmount?: string
  routePlan: { inputMint: string; outputMint: string }[]
}
interface Answer<T> {
  success: boolean
  msg?: string
  data?: T
}

const mintOf = (token: Token) => (isNative(token) ? WSOL : token.address)
const basisPoints = (slippage: number) => Math.floor(slippage * 10_000 + 1e-6)

/** The least that may arrive, worked out here and not taken from the server. */
const minimumOut = (amount: bigint, slippage: number) => (amount * BigInt(10_000 - basisPoints(slippage))) / 10_000n

/** The tokens the route passes through, first to last. Throws when the route is not one chain of pools between the two tokens asked for. */
function mintsOf(route: Route): string[] {
  const mints = [route.inputMint, ...route.routePlan.map((hop) => hop.outputMint)]
  const linked = route.routePlan.length > 0 && route.routePlan.every((hop, i) => hop.inputMint === mints[i]) && mints[mints.length - 1] === route.outputMint
  if (!linked || new Set(mints).size !== mints.length) throw new Error('Raydium answered with a route that does not lead from one token to the other')
  return mints
}

/** Makes sure the answer is about the swap that was asked for. */
function checkRoute(route: Route, request: QuoteRequest): void {
  const asked = ['BaseIn', mintOf(request.from), mintOf(request.to), request.amount.toString(), basisPoints(request.slippage)]
  const got = [route.swapType, route.inputMint, route.outputMint, route.inputAmount, route.slippageBps]
  if (asked.some((value, i) => value !== got[i])) throw new Error('Raydium answered with a quote for another swap')
  if ((route.referrerAmount ?? '0') !== '0') throw new Error('Raydium answered with a quote that pays a referrer')
  if (BigInt(route.otherAmountThreshold) < minimumOut(BigInt(route.outputAmount), request.slippage)) throw new Error('Raydium answered with a lower minimum than the slippage allows')
}

/** Asks for a quote; undefined when there is no route. The answer is checked to be about this swap. */
async function askRaydium(fetchFn: FetchFn, request: QuoteRequest): Promise<(Answer<Route> & { data: Route }) | undefined> {
  const query = new URLSearchParams({ inputMint: mintOf(request.from), outputMint: mintOf(request.to), amount: request.amount.toString(), slippageBps: String(basisPoints(request.slippage)), txVersion: 'V0' })
  const answer = await fetchJson<Answer<Route>>(fetchFn, `${API}/compute/swap-base-in?${query.toString()}`)
  if (!answer.success || !answer.data) {
    if (answer.msg === 'ROUTE_NOT_FOUND') return undefined
    throw new Error(`Raydium gave no quote: ${answer.msg ?? 'no reason given'}`)
  }
  checkRoute(answer.data, request)
  return { ...answer, data: answer.data }
}

/** The tokens a route stops over at, as the avoid list knows them. */
const middlesOf = (route: Route, chainKey: string) => mintsOf(route).slice(1, -1).map((mint) => ({ chainKey, address: mint, symbol: SYMBOLS[mint] ?? mint }))

/** How often a falling price is followed before the swap is given up. */
const REPRICE_TRIES = 3

/**
 * Raydium's answer with a minimum no lower than the quote's. The server writes its own minimum into the
 * transaction, worked out from the slippage, so a confirmed minimum above it needs a new answer with less
 * slippage. The transaction is still held against the confirmed minimum afterwards.
 */
async function keepMinimum(fetchFn: FetchFn, quote: Quote, settings: Pick<Settings, 'avoidTokens'>): Promise<Answer<Route> & { data: Route }> {
  const { request, toAmountMin: minimum } = quote
  const raw = quote.raw as Answer<Route>
  if (!raw.data) throw new Error('This quote does not come from Raydium')
  checkRoute(raw.data, request)
  let answer = raw as Answer<Route> & { data: Route }
  for (let tries = 0; BigInt(answer.data.otherAmountThreshold) < minimum; tries++) {
    const output = BigInt(answer.data.outputAmount)
    if (output < minimum) throw new Error("Raydium's price fell below the confirmed minimum; nothing was signed")
    if (tries === REPRICE_TRIES) throw new Error("Raydium's price keeps falling towards the confirmed minimum; nothing was signed. Try again in a moment.")
    // Rounded down, so the minimum that follows from it is never below the confirmed one; and never more than the user's slippage.
    const slippage = Math.min(Number(((output - minimum) * 10_000n) / output) / 10_000, request.slippage)
    const next = await askRaydium(fetchFn, { ...request, slippage })
    if (!next) throw new Error('Raydium no longer offers this swap; nothing was signed')
    if (middlesOf(next.data, request.from.chainKey).some((token) => isAvoided(settings, token))) throw new Error('Raydium now goes through a token on your avoid list; nothing was signed')
    answer = next
  }
  return answer
}

const valueUsd = (token: Token, amount: bigint) => (token.priceUsd === undefined ? undefined : (Number(amount) / 10 ** token.decimals) * token.priceUsd)

/** USD value of what arrives. Throws when most of the value would be lost, by the app's own prices or by Raydium's own word. */
function outputUsd(request: QuoteRequest, route: Route): number | undefined {
  const sent = valueUsd(request.from, request.amount)
  const received = valueUsd(request.to, BigInt(route.outputAmount))
  const loss = Math.max(sent && received !== undefined ? 1 - received / sent : 0, route.priceImpactPct / 100)
  if (Number.isNaN(loss) || loss > MAX_LOSS) throw new Error(`the pools are too small for this amount: about ${String(Math.min(100, Math.round(loss * 100)))} % of its value would be lost`)
  return received
}

/** The wallet's own account for each token: the only accounts a swap may use. */
async function ownAccounts(rpc: SolanaRpc, wallet: string, mints: string[]): Promise<OwnAccount[]> {
  const states = await readAccounts(rpc, mints)
  return Promise.all(
    mints.map(async (mint, i) => {
      const program = states[i]?.owner
      if (program !== TOKEN_PROGRAM_ADDRESS && program !== TOKEN_2022) throw new Error(`${mint} is not a token on Solana`)
      const [account] = await findAssociatedTokenPda({ owner: address(wallet), mint: address(mint), tokenProgram: address(program) })
      return { mint, program, address: account }
    }),
  )
}

/** Network fee, and the deposit for each token account the wallet does not have yet (it stays in that account). */
async function costUsd(rpc: SolanaRpc, chain: Chain, request: QuoteRequest, mints: string[]): Promise<number> {
  if (!chain.nativePriceUsd) throw new Error(`the network fee on ${chain.name} is unknown, so the swap cannot be compared: the price of ${chain.nativeSymbol} is unknown`)
  const own = await ownAccounts(rpc, request.fromAddress, mints)
  // The wrapped SOL account at either end is closed again, and the one the user pays from exists.
  const kept = own.slice(1).filter((a, i) => !(isNative(request.to) && i === own.length - 2))
  const missing = (await readAccounts(rpc, kept.map((a) => a.address))).filter((state) => !state).length
  return (Number(SIGNATURE_FEE + PRIORITY_FEE + ACCOUNT_DEPOSIT * BigInt(missing)) / 1e9) * chain.nativePriceUsd
}

async function buildSwap(rpc: SolanaRpc, fetchFn: FetchFn, quote: Quote, settings: Pick<Settings, 'avoidTokens'>): Promise<Action[]> {
  const { request } = quote
  if (request.fromAddress !== request.toAddress) throw new Error('A Raydium swap can only be paid out to the wallet that sends it')
  const answer = await keepMinimum(fetchFn, quote, settings)
  const accounts = await ownAccounts(rpc, request.fromAddress, mintsOf(answer.data))
  const [paysSol, getsSol] = [isNative(request.from), isNative(request.to)]
  const built = await fetchJson<Answer<{ transaction: string }[]>>(fetchFn, `${API}/transaction/swap-base-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      computeUnitPriceMicroLamports: PRIORITY_FEE.toString(),
      swapResponse: answer,
      txVersion: 'V0',
      wallet: request.fromAddress,
      wrapSol: paysSol,
      unwrapSol: getsSol,
      ...(paysSol ? {} : { inputAccount: accounts[0].address }),
    }),
  })
  if (!built.success || !built.data) throw new Error(`Raydium could not build the swap: ${built.msg ?? 'no reason given'}. The tokens have to be in the wallet's main account for ${request.from.symbol} (${accounts[0].address})`)
  if (built.data.length !== 1) throw new Error(`Raydium wants ${String(built.data.length)} transactions for this swap; only a single one is supported`)
  const [{ transaction }] = built.data
  await checkSwapTransaction(rpc, transaction, { wallet: request.fromAddress, amount: request.amount, minimum: quote.toAmountMin, accounts, paysSol, getsSol })
  return [{ kind: 'solana-tx', chainKey: request.from.chainKey, transaction }]
}

interface TokenBalance {
  accountIndex: number
  mint: string
  owner?: string
  uiTokenAmount: { amount: string }
}
interface Meta {
  err: unknown
  fee: number
  preBalances: number[]
  postBalances: number[]
  preTokenBalances?: TokenBalance[] | null
  postTokenBalances?: TokenBalance[] | null
}

/** What the wallet got: the change of its token balance, or of its SOL over all its accounts plus the fee it paid. */
function receivedIn(meta: Meta, wallet: string, mint: string): bigint | undefined {
  const [pre, post] = [meta.preTokenBalances ?? [], meta.postTokenBalances ?? []].map((list) => list.filter((b) => b.owner === wallet))
  if (mint) {
    const units = (list: TokenBalance[]) => list.filter((b) => b.mint === mint).reduce((sum, b) => sum + BigInt(b.uiTokenAmount.amount), 0n)
    const gained = units(post) - units(pre)
    return gained > 0n ? gained : undefined
  }
  // The fee payer is the first account.
  const mine = [...new Set([0, ...pre.map((b) => b.accountIndex), ...post.map((b) => b.accountIndex)])]
  const gained = mine.reduce((sum, i) => sum + BigInt(meta.postBalances[i]) - BigInt(meta.preBalances[i]), BigInt(meta.fee))
  return gained > 0n ? gained : undefined
}

/** A swap is one transaction: confirmed means finished. */
async function swapStatus(rpc: SolanaRpc, txId: string, ref: Quote['statusRef']): Promise<TransferStatus> {
  let meta: Meta | null | undefined
  try {
    meta = (await rpc<{ meta: Meta | null } | null>('getTransaction', [txId, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]))?.meta
  } catch (err) {
    return { state: 'pending', detail: `Could not read the swap (${(err as Error).message}); trying again` }
  }
  if (!meta) return { state: 'pending', detail: 'Waiting for the swap to be confirmed' }
  if (meta.err) return { state: 'failed', detail: 'The swap failed on-chain; the tokens did not leave the wallet' }
  return { state: 'done', detail: 'Swapped', receivedAmount: receivedIn(meta, String(ref.wallet), String(ref.mint)), destTxId: txId }
}

export function raydiumProvider(fetchFn: FetchFn, chains: Chain[], settings: Pick<Settings, 'avoidTokens'>): BridgeProvider {
  // The API only knows Solana's main network.
  const find = (key: string) => chains.find((c) => c.key === key && c.family === 'solana' && !c.testnet)

  return {
    name: 'raydium',
    traits: { nonCustodial: true, needsApiKey: false },

    async getQuotes(request): Promise<Quote[]> {
      const chain = find(request.from.chainKey)
      const [from, to] = [mintOf(request.from), mintOf(request.to)]
      if (chain?.key !== request.to.chainKey || from === to || request.amount <= 0n) return []
      // Paying out to somebody else would need more than the checks here can vouch for.
      if (request.fromAddress !== request.toAddress) return []
      const answer = await askRaydium(fetchFn, request)
      if (!answer) return []
      const route = answer.data
      const mints = mintsOf(route)
      const middles = middlesOf(route, chain.key)
      if (middles.some((token) => isAvoided(settings, token))) return []
      return [
        {
          provider: 'raydium',
          tool: 'raydium',
          request,
          toAmount: BigInt(route.outputAmount),
          toAmountMin: BigInt(route.otherAmountThreshold),
          toAmountUsd: outputUsd(request, route),
          costUsd: await costUsd(solanaRpc(chain.rpcUrls, fetchFn), chain, request, mints),
          etaSeconds: 20,
          viaSymbols: middles.map((token) => token.symbol),
          raw: answer,
          statusRef: { chainKey: chain.key, wallet: request.fromAddress, mint: isNative(request.to) ? '' : to },
        },
      ]
    },

    buildActions(quote) {
      const chain = find(quote.request.from.chainKey)
      if (!chain) throw new Error(`Chain "${quote.request.from.chainKey}" is no longer listed`)
      return buildSwap(solanaRpc(chain.rpcUrls, fetchFn), fetchFn, quote, settings)
    },

    getStatus(txId, ref) {
      const chain = find(String(ref.chainKey))
      if (!chain) throw new Error(`Chain "${String(ref.chainKey)}" is no longer listed`)
      return swapStatus(solanaRpc(chain.rpcUrls, fetchFn), txId, ref)
    },
  }
}
