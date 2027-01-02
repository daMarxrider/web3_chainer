import { BaseError, isAddressEqual, parseTransaction, TransactionNotFoundError, TransactionReceiptNotFoundError, type Address, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { NeverLandedError, ReplacedError } from '../errors.ts'
import type { EvmTxAction, SentDetails } from '../types.ts'

/** How long one wait goes on, in milliseconds. A later resume waits again. */
const MAX_WAIT = 180_000

/** A transaction as far as it matters here: whose turn (nonce) it used, and what it does. */
interface Move {
  from: Address
  nonce: number
  to: Address | null
  data: Hex
  value: bigint
}
interface MinedMove extends Move {
  hash: Hex
  blockNumber: bigint
}

/** What the journal keeps of a transaction, so that another one with its nonce is recognised later. */
export function evmSentDetails(action: Pick<EvmTxAction, 'to' | 'data' | 'value'>, from: Address, signed: Hex): SentDetails {
  return { from, nonce: parseTransaction(signed).nonce ?? 0, to: action.to, data: action.data, value: action.value.toString() }
}

function moveFrom(details: SentDetails | undefined): Move | undefined {
  if (typeof details?.nonce !== 'number') return undefined
  return { from: details.from as Address, nonce: details.nonce, to: details.to as Address, data: details.data as Hex, value: BigInt(details.value) }
}

const sameMove = (a: Move, b: Move) => a.to !== null && b.to !== null && isAddressEqual(a.to, b.to) && a.data.toLowerCase() === b.data.toLowerCase() && a.value === b.value

async function receiptOf(client: PublicClient, hash: Hex): Promise<TransactionReceipt | undefined> {
  try {
    return await client.getTransactionReceipt({ hash })
  } catch (err) {
    if (err instanceof TransactionReceiptNotFoundError) return undefined
    throw err
  }
}

/** Reads the transaction itself from the node, for journal entries of versions that kept no details. */
async function askForMove(client: PublicClient, hash: Hex): Promise<Move | undefined> {
  try {
    const { from, nonce, to, input, value } = await client.getTransaction({ hash })
    return { from, nonce, to, data: input, value }
  } catch (err) {
    if (err instanceof TransactionNotFoundError) return undefined
    throw err
  }
}

/** The transaction in a block that used this nonce of the wallet. */
function moveIn({ number, transactions }: FullBlock, { from, nonce }: Move): MinedMove | undefined {
  const found = transactions.find((t) => t.nonce === nonce && isAddressEqual(t.from, from))
  return found && { from, nonce, to: found.to, data: found.input, value: found.value, hash: found.hash, blockNumber: number }
}

const fullBlock = (client: PublicClient, blockNumber: bigint) => client.getBlock({ blockNumber, includeTransactions: true })
type FullBlock = Awaited<ReturnType<typeof fullBlock>>

/** Where to ask: `any` tries one endpoint after the other, `each` are the endpoints by themselves, sending what is asked at once in one request. */
export interface EvmNodes {
  any: PublicClient
  each: PublicClient[]
}

/**
 * The block at a height once it can no longer be undone, or undefined before that. Both are asked in one request, as
 * several nodes may share an address: one that is stuck on a fork must not fill in the block for another one that
 * knows what is final. Throws when no endpoint answers both.
 */
async function finalBlock({ each }: EvmNodes, blockNumber: bigint): Promise<FullBlock | undefined> {
  let last: unknown = new Error('no endpoint')
  for (const client of each) {
    try {
      const [finalized, block] = await Promise.all([client.getBlock({ blockTag: 'finalized' }), fullBlock(client, blockNumber)])
      return finalized.number < blockNumber ? undefined : block
    } catch (err) {
      last = err
    }
  }
  throw last
}

/**
 * The mined transaction that used the nonce, or undefined while the nonce is free. Looks for the block in
 * which the wallet's transaction count passed it, from the newest block back in growing steps, as most
 * nodes only know the state of recent blocks. Throws when it was used but that block cannot be found.
 */
async function whoUsedNonce(client: PublicClient, move: Move): Promise<MinedMove | undefined> {
  const { from, nonce } = move
  if ((await client.getTransactionCount({ address: from, blockTag: 'latest' })) <= nonce) return undefined
  const usedBy = async (blockNumber: bigint) => (await client.getTransactionCount({ address: from, blockNumber })) > nonce

  let used = await client.getBlockNumber({ cacheTime: 0 })
  // The node asked for the newest block may be behind the one that gave the count.
  if (!(await usedBy(used))) return undefined
  let free = -1n
  for (let step = 1n; used - step >= 0n; step *= 2n) {
    const earlier = used - step
    if (!(await usedBy(earlier))) {
      free = earlier
      break
    }
    used = earlier
  }
  while (used - free > 1n) {
    const middle = (used + free) / 2n
    if (await usedBy(middle)) used = middle
    else free = middle
  }
  const found = moveIn(await fullBlock(client, used), move)
  if (!found) throw new Error(`the wallet's transaction number ${String(nonce)} was used by something that is not in block ${String(used)}`)
  return found
}

/** Whether the block of the other transaction can no longer be undone. Throws when the transaction is not in it after all. */
async function isFinal(nodes: EvmNodes, other: MinedMove): Promise<boolean> {
  const block = await finalBlock(nodes, other.blockNumber)
  if (!block) return false
  if (moveIn(block, other)?.hash === other.hash) return true
  throw new Error(`transaction ${other.hash} is no longer in its block`)
}

/** Whether a transaction is the payment of another transfer in the journal. */
type IsOfAnother = (txId: string) => Promise<boolean>

/** What one wait has found out so far; finding the other transaction takes many requests. */
interface Found {
  move?: Move
  other?: MinedMove
  /** The transaction was last seen in a block, as reverted. */
  reverted?: boolean
}

/**
 * False once a revert can no longer be undone, otherwise why it still can: a reorganisation could take the
 * transaction out of its block, and in another one it may succeed. The leg would then be paid twice. The receipt
 * may also come from a node on a fork that the chain has left: its block must be the final one at that height.
 */
async function revertedForGood(nodes: EvmNodes, reverted: TransactionReceipt): Promise<false | string> {
  const block = await finalBlock(nodes, reverted.blockNumber)
  if (!block) return 'its block is not final yet'
  if (block.hash !== reverted.blockHash) return 'the block it was seen in is not part of the chain'
  // Asked again, now that its block is known to stay.
  const again = await receiptOf(nodes.any, reverted.transactionHash)
  return again?.status === 'reverted' && again.blockHash === reverted.blockHash ? false : 'the node gives contradicting answers'
}

/** What is known about a sent transaction right now: its outcome, or why it has none yet. */
async function check(nodes: EvmNodes, hash: Hex, found: Found, isOfAnother: IsOfAnother): Promise<boolean | string> {
  const client = nodes.any
  const receipt = await receiptOf(client, hash)
  found.reverted = receipt?.status === 'reverted'
  if (receipt) return found.reverted ? revertedForGood(nodes, receipt) : true
  found.move ??= await askForMove(client, hash)
  const { move } = found
  if (!move) return 'the node does not know the transaction'
  const other = found.other ?? (await whoUsedNonce(client, move))
  if (!other || other.hash === hash) return 'it is in no block yet'
  const same = sameMove(move, other)
  if (same && !(await isOfAnother(other.hash))) throw new ReplacedError(other.hash)
  found.other = other
  // Until then a reorganisation could still bring the first transaction back, and it would be paid twice.
  if (!(await isFinal(nodes, other))) return `another transaction of the wallet (${other.hash}) took its place, but that is not final yet`
  // Asked again, now that its place is known to be taken for good.
  if (await receiptOf(client, hash)) return 'the node gives contradicting answers'
  throw new NeverLandedError(`The transaction ${hash} was replaced: another one of the wallet (${other.hash}) took its place and ${same ? 'belongs to another transfer' : 'does something else'}. Nothing of this transfer was sent`)
}

/**
 * Waits for a sent transaction: true when it succeeded, false when it reverted and that is final. Throws a
 * ReplacedError when one that does the same took its place, and a NeverLandedError when one that does something
 * else or belongs to another transfer did and that is final. Any other error leaves open what becomes of it.
 */
export async function confirmEvmTransaction(nodes: EvmNodes, hash: Hex, details?: SentDetails, isOfAnother: IsOfAnother = () => Promise.resolve(false)): Promise<boolean> {
  const end = Date.now() + MAX_WAIT
  const found: Found = { move: moveFrom(details) }
  let why: string
  do {
    try {
      const outcome = await check(nodes, hash, found, isOfAnother)
      if (typeof outcome === 'boolean') return outcome
      why = outcome
    } catch (err) {
      if (err instanceof ReplacedError || err instanceof NeverLandedError) throw err
      found.other = undefined
      why = err instanceof BaseError ? err.shortMessage : (err as Error).message
    }
    await new Promise((r) => setTimeout(r, nodes.any.pollingInterval))
  } while (Date.now() < end)
  if (found.reverted) throw new Error(`Transaction ${hash} reverted, but that is not certain to stay so: ${why}. Resume later to check again; until it is certain, nothing is sent again.`)
  throw new Error(`Transaction ${hash} is not confirmed: ${why}. Resume later to go on waiting; it is not sent again.`)
}
