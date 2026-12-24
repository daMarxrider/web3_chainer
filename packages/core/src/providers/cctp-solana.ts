import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
import {
  AccountRole,
  addEncoderSizePrefix,
  address,
  appendTransactionMessageInstruction,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getBytesEncoder,
  getProgramDerivedAddress,
  getStructEncoder,
  getU32Encoder,
  getU64Encoder,
  isAddress,
  isOffCurveAddress,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type TransactionSigner,
} from '@solana/kit'
import { bytesToHex, concat, hexToBytes, pad, type Hex } from 'viem'
import { solanaRpc } from '../chains/solana.ts'
import type { Chain, FetchFn } from '../types.ts'

/**
 * The Solana side of Circle CCTP v2. Programs, account order and discriminator are from Circle's
 * docs ("CCTP Solana Programs and Interfaces") and the IDL in circlefin/solana-cctp-contracts;
 * the program ids are the same on mainnet and devnet.
 */
const TOKEN_MESSENGER = address('CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe')
const MESSAGE_TRANSMITTER = address('CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC')
const SYSTEM_PROGRAM = address('11111111111111111111111111111111')

/** Circle's domain number for Solana. */
export const SOLANA_DOMAIN = 5

/** Magic bytes "cctp-forward", version 0, no extra data: the Forwarding Service hook (Circle docs). */
export const FORWARD_HOOK: Hex = '0x636374702d666f72776172640000000000000000000000000000000000000000'

const addressHex = (a: string): Hex => bytesToHex(new Uint8Array(getAddressEncoder().encode(address(a))))

/** The hook that also asks Circle to create `owner`'s USDC account: 33 bytes of extra data, the flag 1 and the owner. */
export const forwardHookWithSetup = (owner: string): Hex => concat([FORWARD_HOOK.slice(0, -8) as Hex, '0x00000021', '0x01', addressHex(owner)])

export interface SolanaRecipient {
  /** The owner's USDC token account as 32 bytes: CCTP mints to this, never to the wallet address. */
  mintRecipient: Hex
  /** Whether that account exists already; if not, Circle has to be asked (and paid) to create it. */
  exists: boolean
}

interface AccountInfo {
  owner: string
  data: { parsed?: { info?: { owner?: string; mint?: string; state?: string } } } | string[]
}

/** Refuses an address that is not a plain wallet: USDC sent to a token account's own token account is lost. */
function checkWallet(owner: string, info: AccountInfo | null): void {
  if (info && info.owner !== SYSTEM_PROGRAM) throw new Error(`${owner} is not a Solana wallet address but an account of the program ${info.owner}; USDC sent there would be lost`)
}

/** Whether the token account is there, refusing one that could not receive the USDC for this owner. */
function usableAccount(owner: string, mint: string, info: AccountInfo | null): boolean {
  // SOL sent to the address before the account was made leaves an empty system account, which counts as not there.
  if (!info || info.owner === SYSTEM_PROGRAM) return false
  const token = Array.isArray(info.data) ? undefined : info.data.parsed?.info
  if (info.owner !== TOKEN_PROGRAM_ADDRESS || token?.owner !== owner || token.mint !== mint) throw new Error(`The USDC account of ${owner} does not belong to that wallet; refusing to send there`)
  if (token.state !== 'initialized') throw new Error(`The USDC account of ${owner} is ${token.state ?? 'in an unknown state'} and cannot receive USDC`)
  return true
}

/** Works out where USDC for a Solana wallet has to be minted, and checks on-chain that it can arrive there. */
export async function solanaRecipient(chain: Chain, fetchFn: FetchFn, wallet: string, mint: string): Promise<SolanaRecipient> {
  if (!isAddress(wallet)) throw new Error('The CCTP destination must be a Solana address')
  if (isOffCurveAddress(wallet)) throw new Error(`${wallet} is not a wallet address (it has no private key, like a token account); give the wallet's own address`)
  const [account] = await findAssociatedTokenPda({ owner: wallet, mint: address(mint), tokenProgram: TOKEN_PROGRAM_ADDRESS })
  const { value } = await solanaRpc(chain.rpcUrls, fetchFn)<{ value: (AccountInfo | null)[] }>('getMultipleAccounts', [[wallet, account], { encoding: 'jsonParsed', commitment: 'confirmed' }])
  if (value.length !== 2) throw new Error(`${chain.name} did not say whether the recipient's USDC account exists`)
  checkWallet(wallet, value[0] ?? null)
  return { mintRecipient: addressHex(account), exists: usableAccount(wallet, mint, value[1] ?? null) }
}

// ---- burning on Solana -------------------------------------------------------

/** Size of the account a burn stores its message in: 52 bytes of its own, then header (148), burn message (228) and hook (32). */
const EVENT_BYTES = 460
/** Two signatures at 5000 lamports: the wallet's and the message account's. */
const SIGNATURE_LAMPORTS = 10_000

/** What a burn takes out of the wallet's SOL, in USD: signatures and the deposit for the message account. Undefined when unknown. */
export async function solanaBurnUsd(chain: Chain, fetchFn: FetchFn): Promise<number | undefined> {
  if (!chain.nativePriceUsd) return undefined
  try {
    const rent = await solanaRpc(chain.rpcUrls, fetchFn)<number>('getMinimumBalanceForRentExemption', [EVENT_BYTES])
    return ((rent + SIGNATURE_LAMPORTS) / 1e9) * chain.nativePriceUsd
  } catch {
    // Same as an unreadable gas price on an EVM chain: the caller is told the cost is unknown.
    return undefined
  }
}

export interface SolanaBurn {
  owner: string
  mint: string
  amount: bigint
  destinationDomain: number
  /** EVM address that receives the USDC. */
  recipient: Hex
  maxFee: bigint
  finality: number
}

const burnEncoder = getStructEncoder([
  ['discriminator', getBytesEncoder()],
  ['amount', getU64Encoder()],
  ['destinationDomain', getU32Encoder()],
  ['mintRecipient', getBytesEncoder()],
  ['destinationCaller', getBytesEncoder()],
  ['maxFee', getU64Encoder()],
  ['minFinalityThreshold', getU32Encoder()],
  ['hookData', addEncoderSizePrefix(getBytesEncoder(), getU32Encoder())],
])
/** Anchor discriminator of deposit_for_burn_with_hook. */
const BURN_WITH_HOOK = new Uint8Array([111, 245, 62, 131, 204, 108, 223, 155])

const pda = async (programAddress: Address, name: string, seed?: string | Address) => {
  const extra = seed === undefined ? [] : [isAddress(seed) ? getAddressEncoder().encode(seed) : seed]
  const [found] = await getProgramDerivedAddress({ programAddress, seeds: [name, ...extra] })
  return found
}

/** The burn instruction; `event` is the fresh account that stores the message for Circle to read. */
export async function solanaBurnInstruction(burn: SolanaBurn, event: Address): Promise<Instruction> {
  const owner = address(burn.owner)
  const mint = address(burn.mint)
  const [source] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS })
  const { READONLY, WRITABLE, READONLY_SIGNER, WRITABLE_SIGNER } = AccountRole
  return {
    programAddress: TOKEN_MESSENGER,
    accounts: [
      { address: owner, role: READONLY_SIGNER },
      { address: owner, role: WRITABLE_SIGNER },
      { address: await pda(TOKEN_MESSENGER, 'sender_authority'), role: READONLY },
      { address: source, role: WRITABLE },
      { address: await pda(TOKEN_MESSENGER, 'denylist_account', owner), role: READONLY },
      { address: await pda(MESSAGE_TRANSMITTER, 'message_transmitter'), role: WRITABLE },
      { address: await pda(TOKEN_MESSENGER, 'token_messenger'), role: READONLY },
      { address: await pda(TOKEN_MESSENGER, 'remote_token_messenger', String(burn.destinationDomain)), role: READONLY },
      { address: await pda(TOKEN_MESSENGER, 'token_minter'), role: READONLY },
      { address: await pda(TOKEN_MESSENGER, 'local_token', mint), role: WRITABLE },
      { address: mint, role: WRITABLE },
      { address: event, role: WRITABLE_SIGNER },
      { address: MESSAGE_TRANSMITTER, role: READONLY },
      { address: TOKEN_MESSENGER, role: READONLY },
      { address: TOKEN_PROGRAM_ADDRESS, role: READONLY },
      { address: SYSTEM_PROGRAM, role: READONLY },
      { address: await pda(TOKEN_MESSENGER, '__event_authority'), role: READONLY },
      { address: TOKEN_MESSENGER, role: READONLY },
    ],
    data: burnEncoder.encode({
      discriminator: BURN_WITH_HOOK,
      amount: burn.amount,
      destinationDomain: burn.destinationDomain,
      mintRecipient: hexToBytes(pad(burn.recipient, { size: 32 })),
      destinationCaller: new Uint8Array(32),
      maxFee: burn.maxFee,
      minFinalityThreshold: burn.finality,
      hookData: hexToBytes(FORWARD_HOOK),
    }),
  }
}

/** Marks the message account's key as a signer of the instruction, so that it signs here and the wallet signs later. */
const withSigner = (ix: Instruction, signer: TransactionSigner): Instruction => ({ ...ix, accounts: ix.accounts?.map((a) => (a.address === signer.address ? { ...a, signer } : a)) })

interface Simulation {
  value: { err: unknown; logs?: string[] | null }
}

/**
 * A finished burn (base64) that only misses the wallet's signature. It is run on the node without
 * being sent first, so a wallet short of USDC or SOL, or a paused bridge, is told before signing.
 */
export async function solanaBurnTransaction(chain: Chain, fetchFn: FetchFn, burn: SolanaBurn): Promise<string> {
  const rpc = solanaRpc(chain.rpcUrls, fetchFn)
  const event = await generateKeyPairSigner()
  const instruction = withSigner(await solanaBurnInstruction(burn, event.address), event)
  const { value: blockhash } = await rpc<{ value: Parameters<typeof setTransactionMessageLifetimeUsingBlockhash>[0] }>('getLatestBlockhash', [{ commitment: 'confirmed' }])
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(burn.owner), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstruction(instruction, m),
  )
  const wire = getBase64EncodedWireTransaction(await partiallySignTransactionMessageWithSigners(message))
  const { value } = await rpc<Simulation>('simulateTransaction', [wire, { encoding: 'base64', sigVerify: false, commitment: 'confirmed' }])
  if (value.err) {
    // Anchor writes the reason in words; the last line of a failed program is only a number.
    const why = value.logs?.find((line) => /Error Message:|Error:|insufficient/i.test(line)) ?? value.logs?.at(-1) ?? JSON.stringify(value.err)
    throw new Error(`${chain.name} would refuse this burn, so nothing was sent (${why}). The wallet needs the USDC in its main USDC account and a little SOL for fees and the message account.`)
  }
  return wire
}
