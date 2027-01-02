import { getTokenDecoder, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
import { readAccounts, readSolanaTx, simulateSolanaTx, type AccountState, type ReadTransaction, type SolanaInstruction, type SolanaRpc } from '../chains/solana-tx.ts'

/**
 * The checks between Raydium's server and the wallet. The server builds the transaction and is not
 * trusted: whatever is not recognised here is refused, never skipped. Trusted are the programs
 * named below, as they are deployed, and the user's Solana node.
 */

export const WSOL = 'So11111111111111111111111111111111111111112'
export const SYSTEM_PROGRAM = '11111111111111111111111111111111'
export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
export const ASSOCIATED_TOKEN_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
export const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111'
export const RAYDIUM_ROUTER = 'routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS'
/** Raydium's pool programs: concentrated liquidity, constant product and the older AMM v4. */
export const RAYDIUM_POOLS = ['CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK', 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8']
const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'

/** A program can only be called when it is among the transaction's accounts, so these are all that can ever run. */
const PROGRAMS = new Set<string>([SYSTEM_PROGRAM, TOKEN_PROGRAM_ADDRESS, TOKEN_2022, ASSOCIATED_TOKEN_PROGRAM, COMPUTE_BUDGET, RAYDIUM_ROUTER, MEMO_PROGRAM, ...RAYDIUM_POOLS])

export const SIGNATURE_FEE = 5000n
/** Most the transaction may bid for being included sooner, in lamports. */
export const MAX_PRIORITY_FEE = 200_000n
/** Both token programs start an account with these 165 bytes; Token-2022 may add more. */
const TOKEN_ACCOUNT_BYTES = 165

/** The user's own account for one token on the route. */
export interface OwnAccount {
  mint: string
  /** The token program the mint belongs to. */
  program: string
  address: string
}

/** What the user agreed to: the transaction is held against this. */
export interface SwapTerms {
  wallet: string
  amount: bigint
  minimum: bigint
  /** The tokens of the route in order, the first paid and the last received; SOL as wrapped SOL. */
  accounts: OwnAccount[]
  /** SOL itself is paid, so it has to be wrapped first. */
  paysSol: boolean
  /** SOL itself is received, so it has to be unwrapped at the end. */
  getsSol: boolean
}

export function refuse(reason: string): never {
  throw new Error(`Raydium's transaction is refused, nothing was signed: ${reason}`)
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i])
const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength)
const ownWsol = (terms: SwapTerms) => terms.accounts.find((a) => a.mint === WSOL)?.address

// ---- the instructions ----

type Kind = 'limit' | 'price' | 'create' | 'wrap' | 'sync' | 'close' | 'swap'
type Check = (ix: SolanaInstruction, terms: SwapTerms) => Kind

const checkBudget: Check = ({ data }) => {
  if (data[0] === 2 && data.length === 5) return 'limit'
  if (data[0] === 3 && data.length === 9) return 'price'
  return refuse('it has an unknown compute budget instruction')
}

/** Creating a token account is fine when it is the user's own, for a token of the route. */
const checkCreate: Check = ({ data, accounts }, { wallet, accounts: own }) => {
  if (data.length > 1 || data.some((kind) => kind > 1)) refuse('it has an unknown instruction for creating a token account')
  if (!own.some((a) => same(accounts, [wallet, a.address, wallet, a.mint, SYSTEM_PROGRAM, a.program]))) refuse("it creates a token account that is not the user's own for this swap")
  return 'create'
}

/** The only plain SOL transfer allowed is the wrapping: exactly the amount, into the user's own wrapped SOL account. */
const checkWrap: Check = ({ data, accounts }, terms) => {
  if (data.length !== 12 || view(data).getUint32(0, true) !== 2) refuse('it has a system instruction that is not a transfer')
  const to = ownWsol(terms)
  if (!terms.paysSol || !to || !same(accounts, [terms.wallet, to])) refuse('it sends SOL somewhere else')
  const lamports = view(data).getBigUint64(4, true)
  if (lamports !== terms.amount) refuse(`it wraps ${String(lamports)} lamports instead of ${String(terms.amount)}`)
  return 'wrap'
}

/** Of the token program only two instructions: count the wrapped SOL, and unwrap it back to the user. */
const checkToken: Check = ({ data, accounts }, terms) => {
  const own = ownWsol(terms)
  if (data.length !== 1 || !own || !(terms.paysSol || terms.getsSol)) refuse('it has a token instruction that is not part of a swap (a transfer, approval or change of authority)')
  if (data[0] === 17 && same(accounts, [own])) return 'sync'
  if (data[0] === 9 && same(accounts, [own, terms.wallet, terms.wallet])) return 'close'
  return refuse("it has a token instruction that is not wrapping or unwrapping the user's own SOL")
}

/**
 * One pool after another. Each block names the pool program, the user's account that receives, the
 * token paid and the token received, and then the pool's own accounts.
 */
function checkHops(blocks: string[], { wallet, accounts: own }: SwapTerms): void {
  const starts = blocks.flatMap((a, i) => (RAYDIUM_POOLS.includes(a) ? [i] : []))
  if (starts[0] !== 0 || starts.length !== own.length - 1) refuse('it does not go through the pools of the quote')
  const mine = new Set([wallet, ...own.map((a) => a.address)])
  starts.forEach((start, hop) => {
    const [receives, pays, gets, ...pool] = blocks.slice(start + 1, starts[hop + 1])
    if (receives !== own[hop + 1].address || pays !== own[hop].mint || gets !== own[hop + 1].mint) refuse("a pool would not deliver the route's token to the user's own account")
    if (pool.some((a) => mine.has(a))) refuse("it uses one of the user's accounts as part of a pool")
  })
}

const checkSwap: Check = ({ data, accounts }, terms) => {
  if (data.length !== 17 || data[0] !== 0) refuse('it calls the router with an unknown instruction')
  const amount = view(data).getBigUint64(1, true)
  const minimum = view(data).getBigUint64(9, true)
  if (amount !== terms.amount) refuse(`it swaps ${String(amount)} units instead of ${String(terms.amount)}`)
  if (minimum < terms.minimum) refuse(`it accepts ${String(minimum)} units, less than the minimum of ${String(terms.minimum)}`)
  const [first, last] = [terms.accounts[0], terms.accounts[terms.accounts.length - 1]]
  if (!same(accounts.slice(0, 5), [TOKEN_PROGRAM_ADDRESS, TOKEN_2022, ASSOCIATED_TOKEN_PROGRAM, SYSTEM_PROGRAM, terms.wallet])) refuse('the router gets other programs or another wallet than expected')
  if (accounts[5] !== first.address) refuse("it pays from another account than the user's own for this token")
  if (accounts[6] !== last.address) refuse('it delivers to another account than the recipient’s own')
  checkHops(accounts.slice(7), terms)
  return 'swap'
}

const CHECKS = new Map<string, Check>([
  [COMPUTE_BUDGET, checkBudget],
  [ASSOCIATED_TOKEN_PROGRAM, checkCreate],
  [SYSTEM_PROGRAM, checkWrap],
  [TOKEN_PROGRAM_ADDRESS, checkToken],
  [RAYDIUM_ROUTER, checkSwap],
])

/** What the transaction pays the network at most, in lamports. */
function networkFee(instructions: SolanaInstruction[], kinds: Kind[]): bigint {
  const data = (kind: Kind) => view(instructions[kinds.indexOf(kind)].data)
  const priority = (BigInt(data('limit').getUint32(1, true)) * data('price').getBigUint64(1, true) + 999_999n) / 1_000_000n
  if (priority > MAX_PRIORITY_FEE) refuse(`it bids ${String(priority)} lamports to be included sooner, more than ${String(MAX_PRIORITY_FEE)}`)
  return SIGNATURE_FEE + priority
}

/** Checks everything that can be read off the transaction itself; returns its highest network fee. */
export function checkInstructions(tx: ReadTransaction, terms: SwapTerms): bigint {
  if (tx.feePayer !== terms.wallet) refuse('another wallet is the fee payer')
  if (tx.signers !== 1) refuse(`it asks for ${String(tx.signers)} signatures instead of the user's alone`)
  const kinds = tx.instructions.map((ix) => (CHECKS.get(ix.program) ?? refuse(`it calls the program ${ix.program}, which has no part in a swap`))(ix, terms))
  const exactly: [Kind, number][] = [['limit', 1], ['price', 1], ['swap', 1], ['wrap', terms.paysSol ? 1 : 0]]
  for (const [kind, wanted] of exactly) {
    const found = kinds.filter((k) => k === kind).length
    if (found !== wanted) refuse(`it has ${String(found)} instructions of the kind "${kind}" instead of ${String(wanted)}`)
  }
  if (terms.getsSol && kinds.lastIndexOf('close') < kinds.indexOf('swap')) refuse('it does not unwrap the SOL at the end')
  return networkFee(tx.instructions, kinds)
}

// ---- the accounts on-chain ----

export const tokenAccount = (state: AccountState) => getTokenDecoder().decode(state.data.subarray(0, TOKEN_ACCOUNT_BYTES))
export const isTokenAccount = (state: AccountState | undefined): state is AccountState => state !== undefined && (state.owner === TOKEN_PROGRAM_ADDRESS || state.owner === TOKEN_2022) && state.data.length >= TOKEN_ACCOUNT_BYTES

/** Looks at every account that is not explained yet: no unknown program, and nothing else that belongs to the user. */
export async function checkOtherAccounts(rpc: SolanaRpc, tx: ReadTransaction, terms: SwapTerms): Promise<void> {
  const known = new Set([terms.wallet, ...PROGRAMS, ...terms.accounts.flatMap((a) => [a.address, a.mint])])
  const others = [...new Set(tx.accounts)].filter((a) => !known.has(a))
  const states = await readAccounts(rpc, others)
  states.forEach((state, i) => {
    if (state?.executable) refuse(`it could call the program ${others[i]}, which has no part in a swap`)
    if (isTokenAccount(state) && tokenAccount(state).owner === terms.wallet) refuse(`it involves ${others[i]}, another token account of the user`)
  })
}

// ---- the test run ----

/** Who controls a token account besides its balance; must be the same before and after. */
export function tokenControl(state: AccountState): string {
  const { mint, owner, delegate, delegatedAmount, state: status, closeAuthority } = tokenAccount(state)
  return JSON.stringify([state.owner, mint, owner, delegate, String(delegatedAmount), status, closeAuthority])
}

/** Whether an account the transaction creates is the user's alone. */
function isFresh(state: AccountState, own: OwnAccount, wallet: string): boolean {
  const { mint, owner, delegate, closeAuthority } = tokenAccount(state)
  return state.owner === own.program && mint === own.mint && owner === wallet && delegate.__option === 'None' && closeAuthority.__option === 'None'
}

interface Change {
  own: OwnAccount
  before?: AccountState
  after?: AccountState
}

function checkControl({ own, before, after }: Change, terms: SwapTerms): void {
  // Only wrapped SOL may be closed, and only when SOL itself is swapped; the lamports are counted separately.
  if (!after) {
    if (isTokenAccount(before) && !(own.mint === WSOL && (terms.paysSol || terms.getsSol))) refuse(`the test run closes the user's account ${own.address}`)
    return
  }
  // Somebody may have sent SOL to the address before the account was made: that is not a token account yet.
  const kept = isTokenAccount(after) && (isTokenAccount(before) ? tokenControl(before) === tokenControl(after) : isFresh(after, own, terms.wallet))
  if (!kept) refuse(`the test run changes who controls the user's account ${own.address}`)
}

function checkTokens(change: Change, terms: SwapTerms): void {
  const { own, before, after } = change
  if (!after) {
    // Only SOL may arrive without a token account; it is counted in checkSol.
    if (own === terms.accounts[terms.accounts.length - 1] && !terms.getsSol) refuse(`the test run leaves no account ${own.address} that holds what was bought`)
    return
  }
  const units = (state?: AccountState) => (isTokenAccount(state) ? tokenAccount(state).amount : 0n)
  const gained = units(after) - units(before)
  const paid = own === terms.accounts[0] ? terms.amount : 0n
  const wanted = own === terms.accounts[terms.accounts.length - 1] ? terms.minimum : 0n
  if (gained < wanted - paid) refuse(`in the test run ${own.address} changes by ${String(gained)} units; at least ${String(wanted - paid)} was agreed`)
}

/** SOL over the wallet and its token accounts together, so that wrapping and new accounts' deposits cancel out. */
function checkSol(before: (AccountState | undefined)[], after: (AccountState | undefined)[], terms: SwapTerms & { fee: bigint }): void {
  const sum = (states: (AccountState | undefined)[]) => states.reduce((total, s) => total + (s?.lamports ?? 0n), 0n)
  const paid = terms.accounts[0].mint === WSOL ? terms.amount : 0n
  const wanted = terms.accounts[terms.accounts.length - 1].mint === WSOL ? terms.minimum : 0n
  const gained = sum(after) - sum(before)
  const least = wanted - paid - terms.fee
  if (gained < least) refuse(`in the test run the wallet's SOL changes by ${String(gained)} lamports; at least ${String(least)} was agreed`)
}

/** Compares the user's wallet and token accounts before and after the test run. */
export function checkOutcome(before: (AccountState | undefined)[], after: (AccountState | undefined)[], terms: SwapTerms & { fee: bigint }): void {
  const wallet = after[0]
  if (wallet?.owner !== SYSTEM_PROGRAM || wallet.data.length > 0) refuse('the test run empties the wallet or hands it to a program')
  terms.accounts.forEach((own, i) => {
    const change = { own, before: before[i + 1], after: after[i + 1] }
    checkControl(change, terms)
    checkTokens(change, terms)
  })
  checkSol(before, after, terms)
}

/** All checks. Resolves only when the transaction does the agreed swap and nothing else. */
export async function checkSwapTransaction(rpc: SolanaRpc, transaction: string, terms: SwapTerms): Promise<void> {
  const tx = await readSolanaTx(rpc, transaction)
  const fee = checkInstructions(tx, terms)
  const own = [terms.wallet, ...terms.accounts.map((a) => a.address)]
  const [before] = await Promise.all([readAccounts(rpc, own), checkOtherAccounts(rpc, tx, terms)])
  checkOutcome(before, await simulateSolanaTx(rpc, transaction, own), { ...terms, fee })
}
