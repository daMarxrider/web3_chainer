/** A Raydium swap as its server builds it, taken apart so that a test can change one piece. */
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
import { address } from '@solana/kit'
import { raydiumProvider, type Chain, type FetchFn, type Quote, type QuoteRequest, type Token } from '../packages/core/src/index.ts'
import { ASSOCIATED_TOKEN_PROGRAM, COMPUTE_BUDGET, RAYDIUM_POOLS, RAYDIUM_ROUTER, TOKEN_2022, WSOL } from '../packages/core/src/providers/raydium-check.ts'
import { bodyText, jsonResponse, urlOf } from './kit.ts'
import { DEPOSIT, mintAccount, programAccount, solanaAddress, solanaAnswer, SYSTEM, tableAccount, tokenAccountOf, unsignedTransaction, walletAccount, type Accounts, type FakeSolana, type Step, type Tables } from './solananode.ts'

export const WALLET = solanaAddress('wallet')
export const STRANGER = solanaAddress('stranger')
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
export const TABLE = solanaAddress('table')
/** Network fee of the transactions below. */
export const FEE = 105_000

export const ownAccount = async (mint: string, owner = WALLET, program: string = TOKEN_PROGRAM_ADDRESS): Promise<string> => (await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: address(program) }))[0]
export const [MY_WSOL, MY_USDC, MY_USDT, THEIR_USDC] = await Promise.all([ownAccount(WSOL), ownAccount(USDC), ownAccount(USDT), ownAccount(USDC, STRANGER)])

export const SOLANA: Chain = { family: 'solana', key: 'sol', id: 1151111081099710, name: 'Solana', nativeSymbol: 'SOL', nativePriceUsd: 100, rpcUrls: ['https://sol.node'], testnet: false }
export const SOL_COIN: Token = { chainKey: 'sol', address: SYSTEM, symbol: 'SOL', decimals: 9, priceUsd: 100 }
export const USDC_TOKEN: Token = { chainKey: 'sol', address: USDC, symbol: 'USDC', decimals: 6, priceUsd: 1 }

export const u64 = (n: bigint) => {
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setBigUint64(0, n, true)
  return bytes
}
export const bytes = (...parts: (number | Uint8Array)[]) => new Uint8Array(parts.flatMap((p) => (typeof p === 'number' ? [p] : [...p])))
export const computeLimit = (units: number) => bytes(2, units & 255, (units >> 8) & 255, (units >> 16) & 255, units >> 24)

/** The pool accounts of a hop; what they are does not matter to the checks as long as they are nobody's of interest. */
const poolAccounts = (name: string) => ['config', 'state', 'vaultA', 'vaultB', 'ticks'].map((part, i) => (i === 0 ? '' : 'w:') + solanaAddress(name + part))

const [CONCENTRATED, CONSTANT] = RAYDIUM_POOLS
export const swapStep = (amount: bigint, minimum: bigint, ends: { from: string; to: string }, hops: string[][]): Step => ({
  program: RAYDIUM_ROUTER,
  accounts: [TOKEN_PROGRAM_ADDRESS, TOKEN_2022, ASSOCIATED_TOKEN_PROGRAM, SYSTEM, `s:${WALLET}`, `w:${ends.from}`, `w:${ends.to}`, ...hops.flat()],
  data: bytes(0, u64(amount), u64(minimum)),
})
/** A fresh copy each time, since tests change the steps. */
const budget = (): Step[] => [
  { program: COMPUTE_BUDGET, accounts: [], data: bytes(3, u64(71_428n)) },
  { program: COMPUTE_BUDGET, accounts: [], data: computeLimit(1_400_000) },
]
export const createStep = (account: string, owner: string, mint: string): Step => ({ program: ASSOCIATED_TOKEN_PROGRAM, accounts: [`s:${WALLET}`, `w:${account}`, owner, mint, SYSTEM, TOKEN_PROGRAM_ADDRESS], data: bytes(1) })
export const transferStep = (to: string, lamports: bigint): Step => ({ program: SYSTEM, accounts: [`s:${WALLET}`, `w:${to}`], data: bytes(2, 0, 0, 0, u64(lamports)) })
export const tokenStep = (kind: number, accounts: string[], data: Uint8Array = bytes()): Step => ({ program: TOKEN_PROGRAM_ADDRESS, accounts, data: bytes(kind, data) })
const closeStep = () => tokenStep(9, [`w:${MY_WSOL}`, `w:${WALLET}`, `s:${WALLET}`])

/** Everything about one swap that a test may want to change. */
export interface Swap {
  request: QuoteRequest
  route: Record<string, unknown>
  /** Fee payer. */
  payer: string
  steps: Step[]
  /** Which addresses the message leaves to lookup tables. */
  tables: Tables
  node: FakeSolana
}

const requestFor = (from: Token, to: Token, amount: bigint): QuoteRequest => ({ from, to, amount, fromAddress: WALLET, toAddress: WALLET, slippage: 0.005 })
const routeFor = (mints: string[], amounts: { sent: bigint; received: bigint; minimum: bigint }) => ({
  swapType: 'BaseIn',
  inputMint: mints[0],
  inputAmount: amounts.sent.toString(),
  outputMint: mints[mints.length - 1],
  outputAmount: amounts.received.toString(),
  otherAmountThreshold: amounts.minimum.toString(),
  slippageBps: 50,
  priceImpactPct: 0.01,
  referrerAmount: '0',
  routePlan: mints.slice(1).map((mint, i) => ({ inputMint: mints[i], outputMint: mint })),
})
const pools = () => Object.fromEntries([...poolAccounts('one'), ...poolAccounts('two')].map((a): [string, ReturnType<typeof walletAccount>] => [a.replace('w:', ''), walletAccount(1, RAYDIUM_POOLS[0])]))
const mints = (): Accounts => ({ [WSOL]: mintAccount(), [USDC]: mintAccount(), [USDT]: mintAccount() })

/** 1 SOL to at least 99.5 USDC by way of USDT; the wallet holds SOL only. */
export function solToUsdc(): Swap {
  const [amount, minimum] = [1_000_000_000n, 99_500_000n]
  const hops = [
    [CONCENTRATED, `w:${MY_USDT}`, WSOL, USDT, ...poolAccounts('one')],
    [CONSTANT, `w:${MY_USDC}`, USDT, USDC, ...poolAccounts('two')],
  ]
  return {
    request: requestFor(SOL_COIN, USDC_TOKEN, amount),
    route: routeFor([WSOL, USDT, USDC], { sent: amount, received: 100_000_000n, minimum }),
    payer: WALLET,
    steps: [
      createStep(MY_WSOL, WALLET, WSOL),
      transferStep(MY_WSOL, amount),
      tokenStep(17, [`w:${MY_WSOL}`]),
      createStep(MY_USDT, WALLET, USDT),
      createStep(MY_USDC, WALLET, USDC),
      swapStep(amount, minimum, { from: MY_WSOL, to: MY_USDC }, hops),
      closeStep(),
      ...budget(),
    ],
    tables: { [TABLE]: [...poolAccounts('one'), ...poolAccounts('two')].map((a) => a.replace('w:', '')) },
    node: {
      accounts: { ...mints(), ...pools(), [WALLET]: walletAccount(5_000_000_000) },
      after: {
        [WALLET]: walletAccount(4_000_000_000 - FEE - 2 * DEPOSIT),
        [MY_USDT]: tokenAccountOf({ mint: USDT, owner: WALLET, amount: 0n }),
        [MY_USDC]: tokenAccountOf({ mint: USDC, owner: WALLET, amount: 99_900_000n }),
      },
    },
  }
}

/** 100 USDC to at least 0.995 SOL through one pool; the wallet holds 250 USDC. */
export function usdcToSol(): Swap {
  const [amount, minimum] = [100_000_000n, 995_000_000n]
  return {
    request: requestFor(USDC_TOKEN, SOL_COIN, amount),
    route: routeFor([USDC, WSOL], { sent: amount, received: 1_000_000_000n, minimum }),
    payer: WALLET,
    steps: [createStep(MY_WSOL, WALLET, WSOL), swapStep(amount, minimum, { from: MY_USDC, to: MY_WSOL }, [[CONCENTRATED, `w:${MY_WSOL}`, USDC, WSOL, ...poolAccounts('one')]]), closeStep(), ...budget()],
    tables: { [TABLE]: poolAccounts('one').map((a) => a.replace('w:', '')) },
    node: {
      accounts: { ...mints(), ...pools(), [WALLET]: walletAccount(1_000_000_000), [MY_USDC]: tokenAccountOf({ mint: USDC, owner: WALLET, amount: 250_000_000n }) },
      after: { [WALLET]: walletAccount(1_999_000_000 - FEE), [MY_USDC]: tokenAccountOf({ mint: USDC, owner: WALLET, amount: 150_000_000n }) },
    },
  }
}

export interface Sent {
  url: URL
  body: string
}

/** Raydium's API and a Solana node that both play the given swap. `quote` and `built` replace its answers, as they are or worked out from the request. */
export function raydiumWorld(swap: Swap, over: { quote?: unknown; built?: unknown; avoidTokens?: string[]; chain?: Partial<Chain> } = {}) {
  const sent: Sent[] = []
  const transaction = () => unsignedTransaction(swap.payer, swap.steps, swap.tables)
  const tables = Object.fromEntries(Object.entries(swap.tables).map(([table, list]) => [table, tableAccount(list)]))
  const node = { ...swap.node, accounts: { ...tables, ...swap.node.accounts } }
  const fetchFn: FetchFn = (input, init) => {
    const url = urlOf(input)
    const body = bodyText(init)
    sent.push({ url, body })
    if (url.pathname.startsWith('/compute/')) return Promise.resolve(jsonResponse((typeof over.quote === 'function' ? (over.quote as (url: URL) => unknown)(url) : over.quote) ?? { id: 'q', success: true, data: swap.route }))
    if (url.pathname.startsWith('/transaction/')) return Promise.resolve(jsonResponse((typeof over.built === 'function' ? (over.built as (body: string) => unknown)(body) : over.built) ?? { success: true, data: [{ transaction: transaction() }] }))
    const call = JSON.parse(body) as { method: string; params: unknown[] }
    return Promise.resolve(jsonResponse({ result: solanaAnswer(node, call.method, call.params) }))
  }
  const provider = raydiumProvider(fetchFn, [{ ...SOLANA, ...over.chain }], { avoidTokens: over.avoidTokens ?? [] })
  return { provider, sent, transaction, quotes: () => provider.getQuotes(swap.request, 'cheapest') }
}

/** Quotes the swap and builds it, as happens before the wallet signs. */
export async function buildSwap(swap: Swap): Promise<Awaited<ReturnType<ReturnType<typeof raydiumProvider>['buildActions']>>> {
  const world = raydiumWorld(swap)
  const [quote] = (await world.quotes()) as (Quote | undefined)[]
  if (!quote) throw new Error('The test swap got no quote')
  return world.provider.buildActions(quote)
}

export { mintAccount, programAccount, tableAccount, tokenAccountOf, walletAccount }
