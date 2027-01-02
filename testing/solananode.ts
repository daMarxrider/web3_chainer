/** Building Solana transactions and playing the node that answers for them, to test what the wallet refuses to sign. */
import { AccountState, getTokenEncoder, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit'
import type { RawAccount } from '../packages/core/src/chains/solana-tx.ts'

export const SYSTEM = '11111111111111111111111111111111'
const TABLE_PROGRAM = 'AddressLookupTab1e1111111111111111111111111'
/** Deposit of a token account, in lamports. */
export const DEPOSIT = 2_039_280

/** A made-up address that is the same on every run. */
export function solanaAddress(name: string): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
  const letters = Array.from(name).filter((c) => alphabet.includes(c)).join('')
  // 43 characters starting with "A" are always 32 bytes.
  return `A${letters}${'z'.repeat(42 - letters.length)}`
}

export interface Step {
  program: string
  /** "w:" in front marks a writable account, "s:" a signer (also writable). */
  accounts: string[]
  data: Uint8Array
}

export type Tables = Record<string, string[]>

const ROLES: Record<string, AccountRole> = { 'w:': AccountRole.WRITABLE, 's:': AccountRole.WRITABLE_SIGNER }
const plain = (account: string) => account.replace(/^[ws]:/, '')

export function unsignedTransaction(payer: string, steps: Step[], tables: Tables = {}): string {
  const instructions = steps.map((s) => ({
    programAddress: address(s.program),
    accounts: s.accounts.map((a) => ({ address: address(plain(a)), role: ROLES[a.slice(0, 2)] ?? AccountRole.READONLY })),
    data: s.data,
  }))
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(payer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash(solanaAddress('blockhash')), lastValidBlockHeight: 1n }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => compressTransactionMessageUsingAddressLookupTables(m, Object.fromEntries(Object.entries(tables).map(([table, list]) => [table, list.map((a) => address(a))]))),
  )
  return getBase64EncodedWireTransaction(compileTransaction(message))
}

const base64 = (data: Uint8Array): [string, string] => [Buffer.from(data).toString('base64'), 'base64']

export const walletAccount = (lamports: number, owner = SYSTEM): RawAccount => ({ lamports, owner, executable: false, data: ['', 'base64'] })
export const programAccount = (): RawAccount => ({ lamports: 1, owner: 'BPFLoaderUpgradeab1e11111111111111111111111', executable: true, data: ['', 'base64'] })
export const mintAccount = (program: string = TOKEN_PROGRAM_ADDRESS): RawAccount => ({ lamports: 1, owner: program, executable: false, data: base64(new Uint8Array(82)) })

/** A lookup table account: 56 bytes of header, then the addresses. */
export function tableAccount(addresses: string[], owner = TABLE_PROGRAM): RawAccount {
  const data = new Uint8Array(56 + addresses.length * 32)
  addresses.forEach((a, i) => {
    data.set(getAddressEncoder().encode(address(a)), 56 + i * 32)
  })
  return { lamports: 1, owner, executable: false, data: base64(data) }
}

export interface TokenHolding {
  mint: string
  owner: string
  amount: bigint
  delegate?: string
  delegatedAmount?: bigint
  closeAuthority?: string
  program?: string
  lamports?: number
}
export function tokenAccountOf(h: TokenHolding): RawAccount {
  const data = getTokenEncoder().encode({
    mint: address(h.mint),
    owner: address(h.owner),
    amount: h.amount,
    delegate: h.delegate ? address(h.delegate) : null,
    state: AccountState.Initialized,
    isNative: null,
    delegatedAmount: h.delegatedAmount ?? 0n,
    closeAuthority: h.closeAuthority ? address(h.closeAuthority) : null,
  })
  return { lamports: h.lamports ?? DEPOSIT, owner: h.program ?? TOKEN_PROGRAM_ADDRESS, executable: false, data: base64(new Uint8Array(data)) }
}

export type Accounts = Record<string, RawAccount>
export interface FakeSolana {
  accounts: Accounts
  /** What the test run changes; null stands for an account that is closed. */
  after?: Record<string, RawAccount | null>
  /** The test run fails with this. */
  fails?: { err: unknown; logs: string[] }
  /** The answer to getTransaction. */
  transaction?: unknown
}

/** Answers the JSON-RPC calls the swap checks make. */
export function solanaAnswer(node: FakeSolana, method: string, params: unknown[]): unknown {
  if (method === 'getMultipleAccounts') return { value: (params[0] as string[]).map((a) => node.accounts[a] ?? null) }
  if (method === 'getTransaction') return node.transaction ?? null
  if (method !== 'simulateTransaction') throw new Error(`The fake Solana node does not know ${method}`)
  if (node.fails) return { value: { ...node.fails, accounts: null } }
  const { accounts } = params[1] as { accounts: { addresses: string[] } }
  const after = { ...node.accounts, ...node.after }
  return { value: { err: null, logs: [], accounts: accounts.addresses.map((a) => after[a] ?? null) } }
}
