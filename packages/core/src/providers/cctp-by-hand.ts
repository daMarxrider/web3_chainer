import { hexToBigInt, isHex, size, slice, type Hex } from 'viem'
import { evmReader } from '../chains/evm-read.ts'
import type { Chain, FetchFn } from '../types.ts'

/**
 * What to do when Circle has attested a burn but does not mint it. The burn names no `destinationCaller`, so
 * anybody can submit the mint, and it always pays the recipient in the message. Each message has a nonce
 * that the contract accepts only once: minting twice is impossible.
 */

/** Circle's MessageTransmitterV2, the same on every EVM chain of CCTP_CHAINS (Circle's contract addresses page). */
const MESSAGE_TRANSMITTER = { mainnet: '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64', testnet: '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275' } as const

const noncesAbi = [{ type: 'function', name: 'usedNonces', stateMutability: 'view', inputs: [{ name: 'nonce', type: 'bytes32' }], outputs: [{ type: 'uint256' }] }] as const

/** Where a burn is to be minted. */
export interface MintTarget {
  chain: Chain
  /** Circle's domain number for the chain. */
  domain: number
  /** The USDC contract, or mint on Solana. */
  usdc: string
}

/** The nonce of an attested message for this domain: version, source and destination domain (4 bytes each), then 32 bytes of nonce. */
function nonceOf(message: string | null | undefined, domain: number): Hex | undefined {
  if (!message || !isHex(message) || size(message) < 44 || hexToBigInt(slice(message, 8, 12)) !== BigInt(domain)) return undefined
  const nonce = slice(message, 12, 44)
  // Zero until Circle has attested the message.
  return hexToBigInt(nonce) === 0n ? undefined : nonce
}

/** Whether the message has been minted, by whomever, as the destination chain says. False while that is not known, and for Solana. */
export async function isMinted(fetchFn: FetchFn, { chain, domain }: MintTarget, message: string | null | undefined): Promise<boolean> {
  const nonce = nonceOf(message, domain)
  if (chain.family !== 'evm' || !nonce) return false
  try {
    const address = chain.testnet ? MESSAGE_TRANSMITTER.testnet : MESSAGE_TRANSMITTER.mainnet
    return (await evmReader(chain, fetchFn, { rpc: {} }).readContract({ address, abi: noncesAbi, functionName: 'usedNonces', args: [nonce] })) !== 0n
  } catch {
    // No answer: asked again with the next status.
    return false
  }
}

/** The steps for minting by hand. `messageUrl` is where Circle shows the message and the attestation. */
export function mintByHand(target: MintTarget | undefined, messageUrl: string, message: string | null | undefined): string {
  const data = `The message and the attestation it takes are at ${messageUrl}`
  if (!target) return `${data} (the destination chain is not known to this app)`
  const { chain, domain, usdc } = target
  if (chain.family === 'solana') return `${data}. On ${chain.name} the mint is the instruction receive_message of Circle's program CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC; Circle describes it at https://developers.circle.com/cctp/references/solana-programs. The recipient's USDC token account must exist before that, or the mint fails: any wallet makes one by sending the recipient a little USDC on ${chain.name}, or with "spl-token create-account ${usdc} --owner <address of the recipient>". Then resume the transfer`
  const nonce = nonceOf(message, domain)
  const reattest = nonce ? ` (if it says that the message has expired, request a new attestation first: POST ${new URL(messageUrl).origin}/v2/reattest/${nonce})` : ''
  return `${data}. Call receiveMessage with these two on Circle's contract ${chain.testnet ? MESSAGE_TRANSMITTER.testnet : MESSAGE_TRANSMITTER.mainnet} on ${chain.name}, for example on its page in a block explorer${reattest}. Any wallet with ${chain.nativeSymbol} for gas there can do it, and the USDC always goes to the recipient of this transfer. Then resume the transfer`
}
