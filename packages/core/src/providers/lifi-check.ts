import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
import { address, getAddressEncoder } from '@solana/kit'
import { pad, toHex, zeroAddress, type Hex } from 'viem'
import { readAccounts, readSolanaTx, simulateSolanaTx, type AccountState, type SolanaRpc } from '../chains/solana-tx.ts'
import { isNative } from '../tokens.ts'
import type { Chain, Quote } from '../types.ts'
import { isIntent, readBridgeCall, readSwapCall, type LifiBridgeCall, type LifiIntent, type Taken } from './lifi-data.ts'
import type { LifiStep } from './lifi.ts'
import { isTokenAccount, SYSTEM_PROGRAM, TOKEN_2022, tokenAccount, tokenControl, WSOL } from './raydium-check.ts'

/**
 * The checks between LI.FI's server and the wallet: what it returns is held against the transfer the user
 * confirmed. The contract addresses and coin prices used here come from LI.FI as well, so this finds
 * mistakes and mixed-up answers, but a server that lies consistently can still get past some of it.
 */
export interface LifiTerms {
  quote: Quote
  /** The least that must arrive, in the smallest unit of the token received. */
  least: bigint
  from: Chain
  to: Chain
}

export function refuse(reason: string): never {
  throw new Error(`LI.FI's transaction is refused, nothing was signed: ${reason}`)
}

/** Most that may be paid on top of the amount without having been shown, in USD: messaging fees, and deposits on Solana. */
const EXTRA_USD = 2

/** What the transaction may take on top of the amount, in the coin's smallest unit: twice the costs the quote showed, as they move, and a little more. */
function extraLimit(chain: Chain, shownUsd: number, decimals: number): bigint {
  // Test coins have no price, and nothing to lose.
  if (!chain.nativePriceUsd) return chain.testnet ? 10n ** BigInt(decimals) : 0n
  return BigInt(Math.floor(((2 * shownUsd + EXTRA_USD) / chain.nativePriceUsd) * 1e9)) * 10n ** BigInt(decimals - 9)
}

/** Letter case means nothing in EVM addresses, and something everywhere else. */
const sameOn = (chain: Chain, a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && (chain.family === 'evm' ? a.toLowerCase() === b.toLowerCase() : a === b)

/** The step LI.FI says it has built must be the one that was asked for. */
function checkAction({ action }: LifiStep, { quote: { request }, from, to }: LifiTerms): void {
  const facts: [string, boolean][] = [
    ['source chain', action.fromChainId === from.id],
    ['destination chain', action.toChainId === to.id],
    ['token to send', sameOn(from, action.fromToken.address, request.from.address)],
    ['token to receive', sameOn(to, action.toToken.address, request.to.address)],
    ['amount', String(action.fromAmount) === request.amount.toString()],
    ['sender', sameOn(from, action.fromAddress, request.fromAddress)],
    ['recipient', sameOn(to, action.toAddress, request.toAddress)],
  ]
  const wrong = facts.filter(([, right]) => !right).map(([what]) => what)
  if (wrong.length > 0) refuse(`it is for another transfer than the one confirmed (different: ${wrong.join(', ')})`)
}

/** The data as `read` understands it. A form that is not known says nothing about where the money goes. */
function readable<T>(read: (data: Hex) => T, data: string): T {
  try {
    return read(data as Hex)
  } catch (err) {
    return refuse(`its data cannot be read, so it is not known where the money goes (${((err as Error).message.split('\n')[0] ?? '').trim()})`)
  }
}

/** Only the token sent may be taken from the wallet, and no more of it than the amount. Coins are in `value`, which is checked. */
function checkTaken(taken: Taken[], { quote: { request }, from }: LifiTerms): void {
  let sum = 0n
  for (const { token, amount } of taken) {
    if (token === zeroAddress) continue
    if (!sameOn(from, token, request.from.address)) refuse(`it takes another token from the wallet (${token})`)
    sum += amount
  }
  if (sum > request.amount) refuse(`it takes ${String(sum)} units of the token; ${String(request.amount)} were agreed`)
}

/** An address as a bridge writes it into 32 bytes. */
const in32Bytes = (chain: Chain, a: string): Hex => (chain.family === 'solana' ? toHex(new Uint8Array(getAddressEncoder().encode(address(a)))) : pad(a.toLowerCase() as Hex, { size: 32 }))

/** An order names all that matters: who gets what, how much at least, and where the money goes back to. */
function checkIntent(order: LifiIntent, swapsOnArrival: boolean, { quote: { request }, least, from, to }: LifiTerms): void {
  if (!sameOn(from, order.refundTo, request.fromAddress)) refuse(`what comes back goes to ${order.refundTo}`)
  if (to.family !== 'evm' && to.family !== 'solana') return
  if (order.recipient !== in32Bytes(to, request.toAddress)) refuse('it pays another recipient')
  // With a swap on arrival the order is for the token before that swap. On one chain nothing needs that.
  if (swapsOnArrival && from.id !== to.id) return
  if (swapsOnArrival) refuse('it swaps once more after the order')
  if (order.outputToken !== in32Bytes(to, request.to.address)) refuse('it delivers another token')
  if (order.outputAmount < least) refuse(`it lets ${String(order.outputAmount)} units arrive; at least ${String(least)} were agreed`)
}

/** Polymer mints USDC on Solana into a token account that its contract cannot check. */
async function checkPolymer(own: NonNullable<LifiBridgeCall['polymer']>, { quote: { request }, from, to }: LifiTerms): Promise<void> {
  if (own.refundTo && !sameOn(from, own.refundTo, request.fromAddress)) refuse(`what is left over goes to ${own.refundTo}`)
  if (to.family !== 'solana') return
  const owner = address(request.toAddress)
  const [account] = await findAssociatedTokenPda({ owner, mint: address(request.to.address), tokenProgram: TOKEN_PROGRAM_ADDRESS })
  if (own.solanaReceiver !== in32Bytes(to, owner) || own.solanaAccount !== in32Bytes(to, account)) refuse('it pays another recipient')
}

/** What LI.FI's contract is told to do: for whom, where, and how much it takes. */
async function checkData(data: string, terms: LifiTerms): Promise<void> {
  const { quote: { request }, least, from, to } = terms
  const oneChain = from.id === to.id
  if (oneChain && !isIntent(data)) {
    const swap = readable(readSwapCall, data)
    if (!sameOn(to, swap.receiver, request.toAddress)) refuse(`it pays ${swap.receiver}, not the recipient`)
    if (swap.minAmountOut < least) refuse(`it lets ${String(swap.minAmountOut)} units arrive; at least ${String(least)} were agreed`)
    checkTaken(swap.taken, terms)
    return
  }
  const bridge = readable(readBridgeCall, data)
  if (bridge.destinationChainId !== BigInt(to.id)) refuse(`it goes to the chain ${String(bridge.destinationChainId)}, not to ${to.name}`)
  checkTaken(bridge.taken, terms)
  if (sameOn(from, bridge.sendingAssetId, request.from.address) && bridge.minAmount > request.amount) refuse(`it bridges ${String(bridge.minAmount)} units of the token; ${String(request.amount)} were agreed`)
  if (bridge.polymer) await checkPolymer(bridge.polymer, terms)
  if (bridge.intent) checkIntent(bridge.intent, bridge.hasDestinationCall, terms)
  // For other chains the field holds a placeholder, and the recipient is in the bridge's own data.
  if (to.family !== 'evm' || sameOn(to, bridge.receiver, request.toAddress)) return
  // With a swap on arrival it may name LI.FI's contract there, which passes the money on.
  const named = bridge.hasDestinationCall && data.toLowerCase().includes(request.toAddress.slice(2).toLowerCase())
  if (!named) refuse(`it pays ${bridge.receiver}, not the recipient`)
}

async function checkEvm({ estimate, transactionRequest: tx }: LifiStep, terms: LifiTerms): Promise<void> {
  const { quote, from } = terms
  const { request } = quote
  if (!tx) return
  if (tx.chainId !== undefined && tx.chainId !== from.id) refuse(`it is for the chain ${String(tx.chainId)}, not for ${from.name}`)
  if (tx.from !== undefined && !sameOn(from, tx.from, request.fromAddress)) refuse('it is for another wallet')
  if (from.lifiContract && !sameOn(from, tx.to, from.lifiContract)) refuse(`it goes to ${String(tx.to)}, not to LI.FI's contract on ${from.name} (${from.lifiContract})`)
  // A coin needs no approval that the address could be held against.
  if (!from.lifiContract && isNative(request.from)) refuse(`LI.FI lists no contract on ${from.name}, so it cannot be told whether ${String(tx.to)} is LI.FI's`)
  // Without an address in the chain list, the two must at least agree.
  if (!isNative(request.from) && !sameOn(from, estimate.approvalAddress, tx.to)) refuse(`it asks to let ${estimate.approvalAddress} spend the token, but goes to ${String(tx.to)}`)

  const extra = BigInt(tx.value ?? 0) - (isNative(request.from) ? request.amount : 0n)
  if (extra < 0n) refuse('it sends less than the amount')
  const shown = ((quote.raw as LifiStep).estimate.feeCosts ?? []).filter((c) => c.included === false).reduce((sum, c) => sum + Number(c.amountUSD ?? 0), 0)
  const limit = extraLimit(from, shown, 18)
  if (extra > limit) refuse(`it takes ${String(extra)} wei of ${from.nativeSymbol} on top of the amount; at most ${String(limit)} fit the fees shown`)
  await checkData(tx.data, terms)
}

/** Everything that can be read off LI.FI's answer itself. */
export async function checkLifiStep(step: LifiStep, terms: LifiTerms): Promise<void> {
  checkAction(step, terms)
  if (terms.from.family === 'evm') await checkEvm(step, terms)
  // The wallet holds the PSBT to this value, so the value must be held to the amount.
  const sent = step.transactionRequest?.value
  if (terms.from.family === 'bitcoin' && sent !== undefined && BigInt(sent) > terms.quote.request.amount) refuse(`it sends ${sent}, more than the amount`)
}

// ---- Solana: a test run ----

const STAKE_PROGRAM = 'Stake11111111111111111111111111111111111111'

interface Change {
  address: string
  before?: AccountState
  after?: AccountState
}
const total = <T>(items: T[], of: (item: T) => bigint) => items.reduce((sum, item) => sum + of(item), 0n)
const units = (state: AccountState | undefined) => (isTokenAccount(state) ? tokenAccount(state).amount : 0n)
const gainOf = (changes: Change[]) => total(changes, ({ before, after }) => units(after) - units(before))
const mintOf = ({ before, after }: Change) => [before, after].filter(isTokenAccount).map((s) => tokenAccount(s).mint as string)[0]
const isOwnedBy = (owner: string) => ({ before, after }: Change) => [before, after].some((s) => isTokenAccount(s) && tokenAccount(s).owner === owner)

/** Nobody else may have got a say over the wallet or one of its token accounts. */
function checkControl(wallet: Change, own: Change[]): void {
  if (wallet.after?.owner !== SYSTEM_PROGRAM || wallet.after.data.length > 0) refuse('the test run empties the wallet or hands it to a program')
  for (const { address: account, before, after } of own) {
    if (isTokenAccount(before) && after && (!isTokenAccount(after) || tokenControl(before) !== tokenControl(after))) refuse(`the test run changes who controls the wallet's token account ${account}`)
  }
}

/** No token may leave but the one sent, and of that no more than the amount. Wrapped SOL is counted as SOL. */
function checkTokensLeft(own: Change[], { quote: { request } }: LifiTerms): void {
  for (const mint of new Set(own.map(mintOf))) {
    if (!mint || mint === WSOL) continue
    const lost = -gainOf(own.filter((c) => mintOf(c) === mint))
    const agreed = mint === request.from.address ? request.amount : 0n
    if (lost > agreed) refuse(`in the test run ${String(lost)} units of the token ${mint} leave the wallet; ${String(agreed)} were agreed`)
  }
}

const isSol = (token: { address: string }) => isNative(token) || token.address === WSOL

/** SOL over the wallet and its token accounts together, and what has to arrive when the recipient is on Solana too. */
function checkSolAndArrival(wallet: Change, own: Change[], all: Change[], { quote, least, from, to }: LifiTerms): void {
  const { request } = quote
  const lamports = (changes: Change[]) => total(changes, ({ before, after }) => (after?.lamports ?? 0n) - (before?.lamports ?? 0n))
  const limit = extraLimit(from, quote.costUsd, 9)
  const gained = lamports([wallet, ...own])
  const agreed = (isSol(request.from) ? request.amount : 0n) + limit
  if (-gained > agreed) refuse(`in the test run the wallet loses ${String(-gained)} lamports; at most ${String(agreed)} fit the amount and the costs shown`)

  if (to.id !== from.id) return
  const toSelf = request.toAddress === wallet.address
  const theirs = all.filter(isOwnedBy(request.toAddress))
  let arrived: bigint
  if (!isSol(request.to)) arrived = gainOf(theirs.filter((c) => mintOf(c) === request.to.address))
  // The costs and deposits come out of the same coin.
  else if (toSelf) arrived = gained + limit
  else arrived = lamports([...all.filter((c) => c.address === request.toAddress), ...theirs])
  if (arrived < least) refuse(`in the test run ${String(arrived)} units arrive at the recipient; at least ${String(least)} were agreed`)
}

/** The accounts in which a token can arrive for the recipient, whichever token program it belongs to. */
async function arrivalAccounts({ quote: { request }, from, to }: LifiTerms): Promise<string[]> {
  if (to.id !== from.id) return []
  const mint = address(isSol(request.to) ? WSOL : request.to.address)
  const accounts = await Promise.all([TOKEN_PROGRAM_ADDRESS, address(TOKEN_2022)].map((tokenProgram) => findAssociatedTokenPda({ owner: address(request.toAddress), mint, tokenProgram })))
  return [request.toAddress, ...accounts.map(([account]) => account)]
}

/**
 * Runs the transaction on the user's node without sending it and compares the wallet before and after. It
 * names programs of many bridges, so which ones it calls is not checked. A program that behaves differently
 * when it is really run would not be noticed.
 */
export async function checkLifiSolana(rpc: SolanaRpc, transaction: string, terms: LifiTerms): Promise<void> {
  const owner = terms.quote.request.fromAddress
  const tx = await readSolanaTx(rpc, transaction, { legacy: true })
  const named = [...new Set(tx.accounts)]
  if (!named.slice(0, tx.signers).includes(owner)) refuse('it is for another wallet')
  const states = await readAccounts(rpc, named)
  if (states.some((s) => s?.owner === STAKE_PROGRAM)) refuse('it involves staked SOL')

  const arrivals = new Set(await arrivalAccounts(terms))
  const mine = (state: AccountState | undefined) => isTokenAccount(state) && tokenAccount(state).owner === owner
  const watched = named.filter((a, i) => a === owner || arrivals.has(a) || mine(states[i]))
  const after = await simulateSolanaTx(rpc, transaction, watched)
  const changes = watched.map((a, i): Change => ({ address: a, before: states[named.indexOf(a)], after: after[i] }))

  const wallet = changes.find((c) => c.address === owner) ?? refuse('it is for another wallet')
  const own = changes.filter((c) => c !== wallet && isOwnedBy(owner)(c))
  checkControl(wallet, own)
  checkTokensLeft(own, terms)
  checkSolAndArrival(wallet, own, changes, terms)
}
