import { getBase58Decoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from '@solana/kit'
import type { solanaRpc } from './solana.ts'

/** Reading a Solana transaction somebody else built, and the accounts it touches. */

export type SolanaRpc = ReturnType<typeof solanaRpc>

const LOOKUP_TABLE_PROGRAM = 'AddressLookupTab1e1111111111111111111111111'
/** A lookup table account is this many bytes of header, then 32 bytes per address. */
const TABLE_HEADER = 56
const ADDRESS_BYTES = 32
/** PublicNode answers for at most this many accounts per request. */
const ACCOUNTS_PER_READ = 10

export interface SolanaInstruction {
  program: string
  accounts: string[]
  data: Uint8Array
}

export interface ReadTransaction {
  feePayer: string
  /** How many signatures it needs; the fee payer's is the first. */
  signers: number
  /** Every account the transaction names, those from lookup tables included. */
  accounts: string[]
  instructions: SolanaInstruction[]
}

export interface AccountState {
  lamports: bigint
  /** The program the account belongs to. */
  owner: string
  executable: boolean
  data: Uint8Array
}

export interface RawAccount {
  lamports: number
  owner: string
  executable: boolean
  data: [string, string]
}

/** An account as it is, or undefined when there is none (an emptied account counts as gone). */
export function accountState(raw: RawAccount | null | undefined): AccountState | undefined {
  if (!raw || raw.lamports === 0) return undefined
  return { lamports: BigInt(raw.lamports), owner: raw.owner, executable: raw.executable, data: new Uint8Array(getBase64Encoder().encode(raw.data[0])) }
}

/** The state of each account, in the order asked for. */
export async function readAccounts(rpc: SolanaRpc, addresses: string[]): Promise<(AccountState | undefined)[]> {
  const chunks = Array.from({ length: Math.ceil(addresses.length / ACCOUNTS_PER_READ) }, (_, i) => addresses.slice(i * ACCOUNTS_PER_READ, (i + 1) * ACCOUNTS_PER_READ))
  const read = await Promise.all(
    chunks.map(async (chunk) => {
      const { value } = await rpc<{ value: (RawAccount | null)[] }>('getMultipleAccounts', [chunk, { encoding: 'base64', commitment: 'confirmed' }])
      if (value.length !== chunk.length) throw new Error('The Solana node did not answer for every account')
      return value.map(accountState)
    }),
  )
  return read.flat()
}

async function readTable(rpc: SolanaRpc, table: string): Promise<string[]> {
  const [account] = await readAccounts(rpc, [table])
  if (account?.owner !== LOOKUP_TABLE_PROGRAM) throw new Error(`The transaction uses ${table} as an address lookup table, which it is not`)
  const base58 = getBase58Decoder()
  const { data } = account
  return Array.from({ length: Math.floor((data.length - TABLE_HEADER) / ADDRESS_BYTES) }, (_, i) => base58.decode(data.subarray(TABLE_HEADER + i * ADDRESS_BYTES, TABLE_HEADER + (i + 1) * ADDRESS_BYTES)))
}

function at(list: readonly string[], index: number): string {
  const found = list[index]
  if (!found) throw new Error('The transaction points to an account that is not in its lists')
  return found
}

/**
 * Decodes a base64 transaction and replaces every reference to a lookup table by the address the table holds on-chain.
 * The old format without lookup tables is only read when `legacy` allows it.
 */
export async function readSolanaTx(rpc: SolanaRpc, transaction: string, { legacy = false } = {}): Promise<ReadTransaction> {
  const { messageBytes } = getTransactionDecoder().decode(getBase64Encoder().encode(transaction))
  const message = getCompiledTransactionMessageDecoder().decode(messageBytes)
  if (message.version !== 0 && !(legacy && message.version === 'legacy')) throw new Error(`The transaction has version ${String(message.version)}, not 0`)
  const lookups = (message.version === 0 && message.addressTableLookups) || []
  const tables = await Promise.all(lookups.map((l) => readTable(rpc, l.lookupTableAddress)))
  // The order the runtime gives them: the fixed accounts, then the writable ones of all tables, then the others.
  const accounts: string[] = [
    ...message.staticAccounts,
    ...lookups.flatMap((l, i) => l.writableIndexes.map((index) => at(tables[i], index))),
    ...lookups.flatMap((l, i) => l.readonlyIndexes.map((index) => at(tables[i], index))),
  ]
  return {
    feePayer: at(accounts, 0),
    signers: message.header.numSignerAccounts,
    accounts,
    instructions: message.instructions.map((ix) => ({
      program: at(accounts, ix.programAddressIndex),
      accounts: (ix.accountIndices ?? []).map((index) => at(accounts, index)),
      data: new Uint8Array(ix.data ?? []),
    })),
  }
}

/** Runs a transaction on the node without signature or sending; returns the state of `addresses` afterwards. */
export async function simulateSolanaTx(rpc: SolanaRpc, transaction: string, addresses: string[]): Promise<(AccountState | undefined)[]> {
  const { value } = await rpc<{ value: { err: unknown; logs?: string[] | null; accounts?: (RawAccount | null)[] | null } }>('simulateTransaction', [
    transaction,
    { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed', accounts: { encoding: 'base64', addresses } },
  ])
  if (value.err) {
    const reason = value.logs?.find((line) => /log: .*(error|insufficient)/i.test(line)) ?? value.logs?.findLast((line) => line.includes('failed'))
    throw new Error(`The test run of the transaction failed: ${JSON.stringify(value.err)} (${reason?.slice(0, 200) ?? 'no reason given'})`)
  }
  if (value.accounts?.length !== addresses.length) throw new Error('The Solana node did not report the balances after the test run')
  return value.accounts.map(accountState)
}
