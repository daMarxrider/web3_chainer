import { getBase64Encoder, getCompiledTransactionMessageDecoder, getSignatureFromTransaction, getTransactionDecoder } from '@solana/kit'
import type { FetchFn, SentDetails } from '../types.ts'
import type { SolanaRpc } from './solana-tx.ts'

/** What became of a sent Solana transaction, and when it can no longer land: its blockhash has expired and no block holds it. */

const SYSTEM_PROGRAM = '11111111111111111111111111111111'
/** Number of the system program's AdvanceNonceAccount instruction, as the first four bytes of its data. */
const ADVANCE_NONCE = [4, 0, 0, 0]

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** What a node knows about a transaction; null when it does not know it. */
export type SignatureStatus = { err: unknown; confirmationStatus?: string } | null

/**
 * True when it succeeded, false when it failed, undefined when neither is certain: until its block is confirmed,
 * the chain may still drop it.
 */
export const outcomeOf = (status: SignatureStatus | undefined): boolean | undefined =>
  status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized') ? !status.err : undefined

interface AtSlot<T> {
  context: { slot: number }
  value: T
}

/** The id and blockhash of a signed transaction. Without a blockhash when it uses a durable nonce: then it never expires. */
function readSigned(wire: string): { signature: string; blockhash?: string } {
  const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(wire))
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes)
  // Its instructions are laid out differently, so a durable nonce would go unnoticed.
  if (message.version === 1) throw new Error('Transactions of version 1 are not read here')
  const usesNonce = message.instructions.some((ix) => message.staticAccounts[ix.programAddressIndex] === SYSTEM_PROGRAM && ADVANCE_NONCE.every((byte, i) => ix.data?.[i] === byte))
  return { signature: getSignatureFromTransaction(transaction), blockhash: usesNonce ? undefined : message.lifetimeToken }
}

/**
 * What the journal keeps of a signed transaction, asked right before it is broadcast: its blockhash, and a slot
 * at which the chain accepted that. This also works for a transaction somebody else built, whose last valid
 * block height is not known. Undefined when the transaction never expires, has version 1 or no node confirms the blockhash:
 * it is sent all the same, but then it can never be called expired later.
 */
export async function solanaSentDetails(rpc: SolanaRpc, wire: string): Promise<SentDetails | undefined> {
  try {
    const { signature, blockhash } = readSigned(wire)
    if (!blockhash) return undefined
    // A node can be a moment behind the one that gave the blockhash.
    for (let tries = 0; tries < 3; tries++) {
      if (tries > 0) await sleep(400)
      const { context, value } = await rpc<AtSlot<unknown>>('isBlockhashValid', [blockhash, { commitment: 'confirmed' }])
      if (value === true) return { signature, blockhash, slot: context.slot }
      if (value !== false) return undefined
    }
  } catch {
    // Only the later proof of expiry is lost; whether the transaction goes out is decided by the broadcast.
  }
  return undefined
}

interface Reply {
  id: number
  result?: unknown
}

/** How long after a proof it is asked for once more, in milliseconds. */
const PROOF_PAUSE = 1000

/**
 * Asks everything in a single request: behind one address there are often several nodes, which are not equally far
 * along and do not keep equally old blocks. Some addresses even spread one request over them, so the nodes are
 * asked who they are before, between and after the questions; `oneNode` says whether it was always the same one.
 */
async function askOneNode(url: string, fetchFn: FetchFn, signature: string, blockhash: string) {
  const WHO: [string, unknown[]] = ['getIdentity', []]
  const calls: [string, unknown[]][] = [
    WHO,
    ['isBlockhashValid', [blockhash, { commitment: 'finalized' }]],
    WHO,
    ['getFirstAvailableBlock', []],
    WHO,
    ['getSignatureStatuses', [[signature], { searchTransactionHistory: true }]],
    WHO,
  ]
  const res = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(calls.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params }))) })
  const replies = (await res.json()) as Reply[]
  const results = calls.map((_, id) => replies.find((r) => r.id === id)?.result)
  const [valid, oldest, statuses] = [results[1], results[3], results[5]]
  const names = results.filter((_, id) => calls[id] === WHO).map((r) => (r as { identity?: string } | undefined)?.identity)
  return { oneNode: !!names[0] && names.every((n) => n === names[0]), valid: valid as AtSlot<boolean> | undefined, oldest, statuses: statuses as AtSlot<(SignatureStatus | undefined)[]> | undefined }
}

/**
 * What one node says about the transaction: its status, or "gone" or "unclear". "gone" takes all of this from the same node:
 * - at a finalized slot no earlier than the one at which the blockhash was accepted, the blockhash is not valid.
 *   A blockhash the chain has accepted only ever becomes invalid by expiring, and never becomes valid again;
 * - it keeps every block since the transaction was signed (public nodes drop blocks after a day or two, and then
 *   do not know transactions that did land);
 * - it has looked up to at least that finalized slot, and does not know the transaction.
 */
async function askOnce(url: string, fetchFn: FetchFn, { signature, blockhash, slot }: { signature: string; blockhash: string; slot: number }): Promise<SignatureStatus | 'gone' | 'unclear'> {
  try {
    const { oneNode, valid, oldest, statuses } = await askOneNode(url, fetchFn, signature, blockhash)
    const status = statuses?.value[0]
    if (status) return status
    if (!valid || !statuses || status !== null) return 'unclear'
    const expired = valid.value === false && valid.context.slot >= slot
    const complete = typeof oldest === 'number' && oldest <= slot && statuses.context.slot >= valid.context.slot
    return oneNode && expired && complete ? 'gone' : 'unclear'
  } catch {
    // A node that fails proves nothing, either way.
    return 'unclear'
  }
}

/** Like askOnce, but "gone" only when it is said twice: several nodes behind one address could pass for one by chance. */
async function verdictOf(...question: Parameters<typeof askOnce>): ReturnType<typeof askOnce> {
  const first = await askOnce(...question)
  if (first !== 'gone') return first
  await sleep(PROOF_PAUSE)
  return askOnce(...question)
}

/**
 * Asks every node: true or false when one knows the outcome, "gone" when it is certain that the transaction is not
 * on the chain and never can be. For that one node has to prove it, and none may know the transaction.
 */
export async function askEveryNode(urls: string[], fetchFn: FetchFn, txId: string, details: SentDetails | undefined): Promise<boolean | 'gone' | 'unclear'> {
  if (details?.signature !== txId || typeof details.blockhash !== 'string' || typeof details.slot !== 'number') return 'unclear'
  const sent = { signature: txId, blockhash: details.blockhash, slot: details.slot }
  const verdicts = await Promise.all(urls.map((url) => verdictOf(url, fetchFn, sent)))
  const statuses = verdicts.filter((v) => typeof v !== 'string')
  if (statuses.length === 0) return verdicts.includes('gone') ? 'gone' : 'unclear'
  return statuses.map(outcomeOf).find((outcome) => outcome !== undefined) ?? 'unclear'
}
