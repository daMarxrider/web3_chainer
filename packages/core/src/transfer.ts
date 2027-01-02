import { inTurn } from './claims.ts'
import { NeverLandedError, NotSentError, ReplacedError, RunBusyError } from './errors.ts'
import type { BridgeProvider, ChainAdapter, Quote, RunContext, SentDetails, SentTransaction, Signer, Store, Token, TransferStatus } from './types.ts'

/**
 * Journal entry for one transfer. Written before and after every on-chain step so a crash
 * never leaves funds in flight without a record.
 *
 * created -> signing -> submitted -> done | failed
 * The txId is written while still "signing", before the broadcast. An entry that stayed "signing" means the
 * app stopped around the broadcast: the transaction may or may not have gone out. With a txId it is looked
 * for on the chain; without one (the app stopped before signing was finished, or an older version wrote the
 * entry) nothing can be found out. Either way it is never re-sent just because it was not found.
 * "failed" alone does not say where the money is: see nothingLeftWallet.
 */
export interface TransferRecord {
  id: string
  createdAt: string
  wallet: string
  provider: string
  tool: string
  from: Token
  to: Token
  amount: string
  expectedAmount: string
  fromAddress: string
  toAddress: string
  statusRef: Quote['statusRef']
  state: 'created' | 'signing' | 'submitted' | 'done' | 'failed'
  txId?: string
  /** The last token approval sent ahead of the transfer. It moves no money, so it decides nothing. */
  approvalTxId?: string
  /** What the chain adapter kept about the sent transaction (see ChainAdapter.send). Absent in entries of older versions. */
  sentDetails?: SentDetails
  /** Set once the confirmed transaction `txId` is settled to be the payment of this transfer and of no other. */
  counted?: boolean
  destTxId?: string
  receivedAmount?: string
  error?: string
  /** "failed" only: the money is known to be back in the wallet (the transaction reverted or never landed, or the bridge refunded it). */
  returned?: boolean
  /** What a self-driving provider saved so it can resume (see RunContext). */
  providerState?: Record<string, unknown>
}

export type TransferEvent = (record: TransferRecord, message: string) => void

const PREFIX = 'journal/'
const keyOf = (id: string) => `${PREFIX}${id}.json`
const save = (store: Store, record: TransferRecord) => store.set(keyOf(record.id), JSON.stringify(record, null, 2))

export async function getTransfer(store: Store, id: string): Promise<TransferRecord | null> {
  const key = keyOf(id)
  const raw = await store.get(key)
  return raw === null ? null : readEntry(key, raw)
}

/** An entry that was cut off, or emptied, says nothing about the money: an error, never "there is no transfer". */
function readEntry(key: string, raw: string): TransferRecord {
  let entry: Partial<TransferRecord> | null = null
  try {
    entry = JSON.parse(raw) as Partial<TransferRecord> | null
  } catch {
    // Reported below, with the name of the file.
  }
  if (typeof entry?.state !== 'string') throw new Error(`The journal entry ${key} cannot be read`)
  return entry as TransferRecord
}

/**
 * Whether the money is known to be in the wallet, so the transfer may be started again: nothing was
 * ever sent, or it came back. A record with a transaction id but without `returned` (also one written
 * by an older version of the app) counts as "may have left".
 */
export const nothingLeftWallet = (record: TransferRecord): boolean => record.state === 'created' || (record.state === 'failed' && (!record.txId || record.returned === true))

export async function listTransfers(store: Store): Promise<TransferRecord[]> {
  const keys = await store.keys(PREFIX)
  const records = await Promise.all(keys.map(async (k) => readEntry(k, (await store.get(k)) ?? '')))
  return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export interface TransferDeps {
  store: Store
  provider: BridgeProvider
  adapter: ChainAdapter
  onEvent: TransferEvent
  /** Milliseconds between bridge status checks. */
  pollMs?: number
  /** Journal id chosen by the caller, so it can be recorded before the transfer starts. */
  id?: string
  /** Asked right before anything is signed; throws when it must not be, and then nothing is sent. */
  beforeSign?(): Promise<void>
  /** Needed by self-driving providers, which sign several steps and may touch other chains. */
  signer?: Signer
  adapterFor?(chainKey: string): ChainAdapter
}

function runContext(record: TransferRecord, deps: TransferDeps): RunContext {
  if (!deps.signer || !deps.adapterFor) throw new Error(`${record.provider} runs the whole transfer itself and needs the wallet signer and chain access`)
  return {
    signer: deps.signer,
    adapterFor: deps.adapterFor,
    get state() {
      return record.providerState
    },
    say: (message) => deps.onEvent(record, message),
    beforeSign: async () => deps.beforeSign?.(),
    async checkpoint(patch) {
      if (patch.state) record.providerState = { ...record.providerState, ...patch.state }
      if (patch.txId) {
        record.txId = patch.txId
        record.state = 'submitted'
      }
      await save(deps.store, record)
    },
  }
}

/**
 * Lets a provider drive its swap and writes how it ended into the record, unless another side has taken the
 * run over by then: that side writes the journal now, and this older copy could undo its note of a payment.
 */
async function driveSwap(record: TransferRecord, deps: TransferDeps, drive: (ctx: RunContext) => Promise<TransferStatus>): Promise<TransferRecord> {
  try {
    const status = await drive(runContext(record, deps))
    await deps.beforeSign?.()
    return await finishRun(record, status, deps.store)
  } catch (err) {
    if (err instanceof RunBusyError) throw err
    // The error may be from a connection that broke while this side was asleep, so it says nothing about who runs it.
    await deps.beforeSign?.()
    // Before the first checkpoint with a txId nothing left the wallet; after it the run can be resumed.
    if (record.state === 'created') record.state = 'failed'
    record.error = (err as Error).message
    await save(deps.store, record)
    throw err
  }
}

/** Writes the end state of a self-driving run into the record. */
async function finishRun(record: TransferRecord, status: TransferStatus, store: Store): Promise<TransferRecord> {
  record.state = status.state === 'pending' ? 'submitted' : status.state
  record.destTxId = status.destTxId
  record.receivedAmount = status.receivedAmount?.toString()
  if (status.state === 'failed') {
    record.error = status.detail ?? 'The swap failed'
    record.returned = status.returned
  }
  await save(store, record)
  return record
}

/** Signs and sends a quote's transaction, then follows it until the funds arrive. */
export async function executeQuote(quote: Quote, wallet: string, signer: Signer, deps: TransferDeps): Promise<TransferRecord> {
  const { store, adapter, onEvent } = deps
  const record: TransferRecord = {
    id: deps.id ?? crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    wallet,
    provider: quote.provider,
    tool: quote.tool,
    from: quote.request.from,
    to: quote.request.to,
    amount: quote.request.amount.toString(),
    expectedAmount: quote.toAmount.toString(),
    fromAddress: quote.request.fromAddress,
    toAddress: quote.request.toAddress,
    statusRef: quote.statusRef,
    state: 'created',
  }
  await save(store, record)

  const { run } = deps.provider
  if (run) {
    return driveSwap(record, deps, async (ctx) => {
      await ctx.beforeSign()
      return run.call(deps.provider, quote, ctx)
    })
  }

  /** What the record held before the action being signed or sent; unset outside of that. */
  let before: Pick<TransferRecord, 'txId' | 'sentDetails'> | undefined
  let signing = false
  try {
    for (const action of await deps.provider.buildActions(quote)) {
      const say = (message: string) => onEvent(record, message)
      await adapter.prepare(action, signer, say, async ({ txId }) => {
        record.approvalTxId = txId
        await save(store, record)
      })
      await deps.beforeSign?.()
      before = { txId: record.txId, sentDetails: record.sentDetails }
      record.state = 'signing'
      record.txId = undefined
      record.sentDetails = undefined
      await save(store, record)
      signing = true
      say('Signing and sending the transaction')
      record.txId = await adapter.send(action, signer, (sent) => keepSent(record, sent, deps))
      record.state = 'submitted'
      signing = false
      before = undefined
      await save(store, record)
      onEvent(record, `Submitted: ${record.txId}`)
    }
  } catch (err) {
    // A failure before signing means nothing moved. A failure while sending is ambiguous
    // (the node may have accepted it before the error), so the record stays "signing", unless
    // the adapter is certain that the transaction did not go out.
    if (!signing || err instanceof NotSentError) Object.assign(record, before, { state: 'failed' })
    record.error = (err as Error).message
    await save(store, record)
    throw err
  }
  return trackTransfer(record, deps)
}

/** Unreadable entries a transfer was already warned about, as the journal is searched again and again. */
const warnedOf = new WeakMap<TransferRecord, Set<string>>()

/**
 * The other transfers of the journal that name a transaction as theirs. An id stands for one signed transaction,
 * of one wallet on one chain. An entry that cannot be read does not stop other transfers, but it is pointed out;
 * when the transaction is mentioned in what is left of it, nobody can say whose payment that is: an error.
 */
async function othersWith(record: TransferRecord, txId: string, { store, onEvent }: TransferDeps): Promise<TransferRecord[]> {
  const id = txId.toLowerCase()
  const found: TransferRecord[] = []
  for (const key of await store.keys(PREFIX)) {
    if (key === keyOf(record.id)) continue
    const raw = (await store.get(key)) ?? ''
    try {
      const other = readEntry(key, raw)
      if (other.txId?.toLowerCase() === id) found.push(other)
    } catch (err) {
      const why = (err as Error).message
      if (raw.toLowerCase().includes(id)) throw new Error(`${why}, but it names the transaction ${txId} too, so it is unclear which transfer that one paid`)
      const warned = warnedOf.get(record) ?? new Set()
      if (!warned.has(key)) onEvent(record, `${why}, so it is not known whether it is about the same transaction`)
      warnedOf.set(record, warned.add(key))
    }
  }
  return found
}

/**
 * For deciding which transfer a transaction belongs to: one window or process at a time. `write` changes a record
 * and saves it, unless the turn was lost meanwhile. It looks again afterwards, as the computer may have slept in
 * between: then the change is taken back, and the side that has the turn now decides.
 */
const decide = <T>(store: Store, work: (write: (record: TransferRecord, patch: Partial<TransferRecord>) => Promise<void>) => Promise<T>): Promise<T> =>
  inTurn(store, 'transactions', (mine) =>
    work(async (record, patch) => {
      const check = async () => {
        if (!(await mine.isOurs())) throw new Error('Another window or process is busy with the same change, so this transfer is not followed further for now. Resume later; it is not sent again.')
      }
      await check()
      const old = { ...record }
      await save(store, Object.assign(record, patch))
      try {
        await check()
      } catch (err) {
        for (const key of Object.keys(patch) as (keyof TransferRecord)[]) Object.assign(record, { [key]: old[key] })
        await save(store, record)
        throw err
      }
    }),
  )

/**
 * Writes down a signed transaction as this transfer's, right before it is broadcast. Two identical transfers signed
 * with the same nonce (or blockhash, or coins) and fees are one transaction: it belongs to the one that wrote it down
 * first, whatever becomes of it, and this throws for the other one, which then sends nothing.
 */
async function keepSent(record: TransferRecord, { txId, details }: SentTransaction, deps: TransferDeps): Promise<void> {
  await decide(deps.store, async (write) => {
    const [owner] = await othersWith(record, txId, deps)
    if (owner) throw new Error(`An identical transfer (started ${owner.createdAt}) already has this very transaction (${txId}), so nothing was sent for this one. Finish or resume that one first, then start this one again`)
    await write(record, { txId, sentDetails: details })
  })
}

/** Whether the transaction a transfer names is known to be its payment. Entries of older versions say so only by how they ended. */
const hasPayment = (t: TransferRecord) => t.counted === true || t.state === 'done' || (t.state === 'failed' && !nothingLeftWallet(t))

/**
 * Counts a confirmed transaction as the payment of this transfer, unless it is that of another one: two identical
 * transfers signed with the same nonce and fees have one id and are one payment. Gives the reason if it is not ours.
 */
async function countPayment(record: TransferRecord, txId: string, deps: TransferDeps): Promise<string | undefined> {
  if (record.counted) return undefined
  return decide(deps.store, async (write) => {
    const owner = (await othersWith(record, txId, deps)).find(hasPayment)
    if (owner) return `The transaction ${txId} is the payment of an identical transfer (started ${owner.createdAt}). Nothing of this transfer was sent`
    await write(record, { counted: true })
    return undefined
  })
}

/** Lets the record go on with the transaction that replaced its own, unless another transfer has it. One at a time, so two cannot both take it. */
async function adopt(record: TransferRecord, txId: string, deps: TransferDeps): Promise<void> {
  await decide(deps.store, async (write) => {
    if ((await othersWith(record, txId, deps)).length > 0) return
    await write(record, { txId, counted: undefined })
    deps.onEvent(record, `Replaced in the wallet by a transaction that does the same: ${txId}. If the same transfer was also started on another device, only one of the two was paid`)
  })
}

/**
 * Waits for the transaction on the source chain. Gives the reason when it moved nothing, and undefined once it
 * is confirmed. When a speed-up took its place, the record goes on with that one.
 */
async function whyNothingMoved(record: TransferRecord, txId: string, deps: TransferDeps): Promise<string | undefined> {
  try {
    const isOfAnother = async (other: string) => (await othersWith(record, other, deps)).length > 0
    if (!(await deps.adapter.waitForConfirmation(txId, record.sentDetails, isOfAnother))) return 'The transaction reverted on the source chain; the funds did not leave the wallet'
    return await countPayment(record, txId, deps)
  } catch (err) {
    if (err instanceof NeverLandedError) return err.message
    if (!(err instanceof ReplacedError)) throw err
    await adopt(record, err.txId, deps)
    return whyNothingMoved(record, record.txId ?? txId, deps)
  }
}

/** What is known of a transfer that stayed "signing". */
function stoppedSending({ error, txId }: TransferRecord): string {
  return `The app stopped while sending this leg${error ? ` (${error})` : ''}, so it is unclear whether the transaction ${txId ? `${txId} ` : ''}went out.`
}

/** Looks for the transaction of a transfer that stayed "signing". Throws when its fate stays open. */
async function lookFor(record: TransferRecord, deps: TransferDeps): Promise<TransferRecord> {
  const unclear = stoppedSending(record)
  try {
    return await trackTransfer(record, deps)
  } catch (err) {
    // Once it is found on the chain the record is "submitted", and the error is about the bridge.
    if (record.state !== 'signing') throw err
    throw new Error(`${unclear} ${(err as Error).message}`, { cause: err })
  }
}

/** Follows a transfer whose transaction was sent, or may have been, to its end. Safe to call again after a restart. */
export async function trackTransfer(record: TransferRecord, deps: TransferDeps): Promise<TransferRecord> {
  const { store, provider, onEvent, pollMs = 10_000 } = deps
  if ((record.state !== 'submitted' && record.state !== 'signing') || !record.txId) return record

  const { resume } = provider
  if (resume && record.providerState) {
    onEvent(record, 'Resuming the swap')
    return driveSwap(record, deps, (ctx) => resume.call(provider, ctx))
  }

  onEvent(record, record.state === 'signing' ? `${stoppedSending(record)} Looking for it; it is not sent again` : 'Waiting for confirmation on the source chain')
  const nothingMoved = await whyNothingMoved(record, record.txId, deps)
  if (nothingMoved) {
    record.state = 'failed'
    record.error = nothingMoved
    record.returned = true
    await save(store, record)
    return record
  }
  if (record.state === 'signing') {
    record.state = 'submitted'
    record.error = undefined
    await save(store, record)
  }
  onEvent(record, 'Confirmed; waiting for the funds to arrive')

  let lastDetail: string | undefined
  for (;;) {
    const status = await provider.getStatus(record.txId, record.statusRef)
    if (status.state === 'pending') {
      if (status.detail && status.detail !== lastDetail) onEvent(record, status.detail)
      lastDetail = status.detail
      await new Promise((r) => setTimeout(r, pollMs))
      continue
    }
    record.state = status.state
    record.destTxId = status.destTxId
    record.receivedAmount = status.receivedAmount?.toString()
    if (status.state === 'failed') {
      record.error = status.detail ?? 'The bridge reported a failure'
      record.returned = status.returned
    }
    await save(store, record)
    return record
  }
}

/**
 * Asks the bridge again about a transfer that had failed after the money left: a refund or a late
 * delivery may have come in since. Never sends anything.
 */
const askAgain = (record: TransferRecord, deps: TransferDeps): Promise<TransferRecord> => trackTransfer({ ...record, state: 'submitted', error: undefined }, deps)

/** Why a transfer did not end as done. When the money left and is not known to be back, it says so. */
export function whyStopped(t: TransferRecord): string {
  const reason = t.error ?? `The transfer ended as "${t.state}"`
  if (t.state !== 'failed' || nothingLeftWallet(t)) return reason
  return `${reason.replace(/\.$/, '')}. The money left the wallet (transaction ${String(t.txId)}) and is not known to be back in it, so this leg is not sent again. Resuming only asks the bridge again; to pay again, start a new transfer.`
}

/**
 * Picks up the transfer an earlier run started for a leg. Returns it when it has arrived, nothing when the
 * money is in the wallet and the leg may start again, and throws when neither is certain.
 */
export async function pickUpTransfer(id: string, store: Store, depsFor: (provider: string) => TransferDeps): Promise<TransferRecord | undefined> {
  let t = await getTransfer(store, id).catch((err: Error) => {
    throw new Error(`${err.message}, so it is unclear whether this leg was sent. Check the recent transactions of the wallet; it is not sent again automatically.`)
  })
  if (!t || nothingLeftWallet(t)) return undefined
  if (t.state === 'submitted') t = await trackTransfer(t, depsFor(t.provider))
  else if (t.state === 'failed') t = await askAgain(t, depsFor(t.provider))
  else if (t.state === 'signing' && t.txId) t = await lookFor(t, depsFor(t.provider))
  if (t.state === 'signing') {
    throw new Error(`${stoppedSending(t)} Check the recent transactions of ${t.fromAddress}; it is not re-sent automatically.`)
  }
  // Still under way after tracking (a swap that settles later): funds already left, so it must never start again.
  if (t.state === 'submitted') throw new Error(`This leg's transfer is still under way (${t.txId ?? 'sent'}); resume again later. It is not sent a second time.`)
  if (t.state === 'done') return t
  if (nothingLeftWallet(t)) return undefined
  throw new Error(whyStopped(t))
}
