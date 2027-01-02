import { formatUnits } from 'viem'
import { claim, CLAIM_WAIT_TEXT, isClaimed, type Claim } from './claims.ts'
import { RunBusyError } from './errors.ts'
import { lessGas } from './gasreserve.ts'
import { geoAllowed } from './geo.ts'
import { checkTransferLimit } from './limit.ts'
import { findRoutes, mostValueFirst, netUsd } from './optimizer.ts'
import { isAvoided, type Settings } from './settings.ts'
import { isGasCoin } from './tokens.ts'
import { addressKey } from './tokenlist.ts'
import { executeQuote, getTransfer, nothingLeftWallet, pickUpTransfer, whyStopped, type TransferRecord } from './transfer.ts'
import type { BridgeProvider, ChainAdapter, Prefer, Quote, QuoteRequest, Signer, Store, Token } from './types.ts'

// ---- multi-hop route search ---------------------------------------------

/** One or more quotes run in sequence; the output of each leg feeds the next. */
export interface Route {
  legs: Quote[]
}

const sameToken = (a: Token, b: Token) => a.chainKey === b.chainKey && addressKey(a.address) === addressKey(b.address)

/** USD value at the end of the route minus the gas and fees of every leg. */
export function routeNetUsd(route: Route): number | undefined {
  const last = netUsd(route.legs.at(-1)!)
  if (last === undefined) return undefined
  return last - route.legs.slice(0, -1).reduce((sum, q) => sum + q.costUsd + (q.riskUsd ?? 0), 0)
}
export const routeEta = (route: Route) => route.legs.reduce((sum, q) => sum + q.etaSeconds, 0)

const lastLeg = (route: Route): Quote => route.legs[route.legs.length - 1]
const earlierCosts = (route: Route) => route.legs.slice(0, -1).reduce((sum, q) => sum + q.costUsd + (q.riskUsd ?? 0), 0)

export function rankRoutes(routes: Route[], prefer: Prefer): Route[] {
  const value = mostValueFirst(routes, lastLeg, earlierCosts)
  const speed = (a: Route, b: Route) => routeEta(a) - routeEta(b)
  return [...routes].sort(prefer === 'fastest' ? (a, b) => speed(a, b) || value(a, b) : (a, b) => value(a, b) || speed(a, b))
}

export interface RouteSearchOptions {
  prefer: Prefer
  /** Liquid tokens to try as stop-overs; only asked for when there is no direct route. */
  hubs: () => Promise<Token[]>
  /** Most legs a route may have. */
  maxHops: number
  /** The wallet's own address on a chain, where stop-over funds wait. Defaults to the sender's address (all-EVM routes). */
  addressOn?: (chainKey: string) => string | Promise<string>
  /**
   * What a leg leaves behind of the token it sends: the gas of a leg that sends the coin paying for it, and
   * 0 for every other token. Without it, the worst case of a route over such a stop-over is more than arrives.
   */
  keepBack?: (quote: Quote) => Promise<bigint>
}

/**
 * Finds routes from source to destination. Direct routes win when they exist; otherwise the
 * search goes through hub tokens, adding one stop-over per round until something connects
 * or the hop limit is reached. Each hub keeps only its best way in, so a round costs at most
 * one quote per hub pair.
 */
export async function findPipelineRoutes(
  request: QuoteRequest,
  providers: BridgeProvider[],
  settings: Settings,
  options: RouteSearchOptions,
): Promise<{ routes: Route[]; errors: string[] }> {
  const direct = await findRoutes(request, providers, settings, options.prefer)
  if (direct.quotes.length > 0 || options.maxHops < 2) return { routes: direct.quotes.map((q) => ({ legs: [q] })), errors: direct.errors }

  const hubs = (await options.hubs()).filter((h) => !isAvoided(settings, h) && !sameToken(h, request.from) && !sameToken(h, request.to))
  // Problems talking to a route source (rate limits, outages) are kept, so "no route" is not blamed on the chains.
  const errors = new Set(direct.errors)
  const best = async (r: QuoteRequest): Promise<Quote | undefined> => {
    const found = await findRoutes(r, providers, settings, options.prefer)
    for (const e of found.errors) if (!/No available quotes|404/.test(e)) errors.add(e)
    return found.quotes[0]
  }
  // Stop-over funds sit in the user's own wallet; the next leg spends the worst-case amount.
  const hop = async (from: Token, to: Token, amount: bigint, final: boolean): Promise<QuoteRequest> => ({
    ...request,
    from,
    to,
    amount,
    fromAddress: (await options.addressOn?.(from.chainKey)) ?? request.fromAddress,
    toAddress: final ? request.toAddress : ((await options.addressOn?.(to.chainKey)) ?? request.fromAddress),
  })

  /** The best way on from a stop-over, for what is left of the arrival once the gas for it is kept back. */
  const onward = async (last: Quote, to: Token, final: boolean): Promise<Quote | undefined> => {
    const q = await best(await hop(last.request.to, to, last.toAmountMin, final))
    const keep = q && options.keepBack ? await options.keepBack(q) : 0n
    if (!q || keep === 0n) return q
    return last.toAmountMin > keep ? best(await hop(last.request.to, to, last.toAmountMin - keep, final)) : undefined
  }

  let frontier: Route[] = []
  for (const q of await Promise.all(hubs.map(async (h) => best(await hop(request.from, h, request.amount, false))))) if (q) frontier.push({ legs: [q] })

  for (let legs = 2; legs <= options.maxHops && frontier.length > 0; legs++) {
    const finals = await Promise.all(
      frontier.map(async (route) => {
        const last = route.legs.at(-1)!
        const q = await onward(last, request.to, true)
        return q ? { legs: [...route.legs, q] } : undefined
      }),
    )
    const complete = finals.filter((r): r is Route => r !== undefined)
    if (complete.length > 0) return { routes: rankRoutes(complete, options.prefer), errors: [] }
    if (legs === options.maxHops) break

    // Nothing connects yet: extend every partial route by one more hub, keeping the best per hub.
    const next = new Map<Token, Route>()
    await Promise.all(
      frontier.flatMap((route) => {
        const last = route.legs.at(-1)!
        const visited = route.legs.map((q) => q.request.to)
        return hubs
          .filter((h) => !visited.some((v) => sameToken(v, h)))
          .map(async (h) => {
            const q = await onward(last, h, false)
            if (q && q.toAmount > (next.get(h)?.legs.at(-1)!.toAmount ?? 0n)) next.set(h, { legs: [...route.legs, q] })
          })
      }),
    )
    frontier = [...next.values()]
  }
  return { routes: [], errors: [...errors] }
}

// ---- pipelines ----------------------------------------------------------

export interface PipelineLeg {
  from: Token
  to: Token
  /** Smallest units, or "all": the whole wallet balance for the first leg, otherwise what the previous leg delivered. */
  amount: string
  /** The wallet's address on the source chain. Absent in runs saved before other chain families existed: then the run's `fromAddress` applies. */
  fromAddress?: string
  toAddress: string
  /**
   * "provider/tool" the user chose for this leg. The leg is quoted again right before it runs, but only
   * this route may be used: if it is no longer offered the leg stops instead of switching to another.
   * Absent for hand-written plans, which take the best route at the time.
   */
  pin?: string
  /** Wallet that signs this leg when it is not the run's own wallet (a transit wallet on a stop-over chain). */
  wallet?: string
  /** Rate seen when the route was planned; the leg stops if a fresh quote is worse than this. */
  planned?: { amountIn: string; minOut: string }
  state: 'waiting' | 'running' | 'done' | 'failed'
  /** Journal id of the transfer carrying this leg. */
  transferId?: string
  via?: string
  received?: string
  /** `received` is what the leg was expected to deliver, as the bridge did not report the amount. */
  receivedIsEstimate?: boolean
  /** Why the transfer's journal entry could not be read, for a finished leg that needed it. */
  unreadable?: string
  error?: string
  /** A failed leg only: its money left the wallet, or may have, and is not known to be back. */
  mayHaveLeft?: boolean
}

export interface PipelineRecord {
  id: string
  createdAt: string
  wallet: string
  /** Address on the first leg's chain; each leg may carry its own (see PipelineLeg.fromAddress). */
  fromAddress: string
  legs: PipelineLeg[]
  state: 'running' | 'done' | 'failed'
  /**
   * LI.FI bridge keys with geo restrictions that the user confirmed their location for (see geo.ts).
   * Bridges with restrictions that are not listed here are never used by this run.
   */
  geoAccepted?: string[]
}

const PREFIX = 'pipelines/'
const save = (store: Store, record: PipelineRecord) => store.set(`${PREFIX}${record.id}.json`, JSON.stringify(record, null, 2))

/** A file of a run that cannot be read. Nobody knows what the run sent, so it never counts as one that sent nothing. */
export interface DamagedRun {
  id: string
  /** What to tell the user, with the name of the file. */
  problem: string
}

/** A file that was cut off, or emptied, is an error that names it, never "there is no such run". */
function readRun(key: string, raw: string): PipelineRecord {
  let run: Partial<PipelineRecord> | null = null
  try {
    run = JSON.parse(raw) as Partial<PipelineRecord> | null
  } catch {
    // Reported below, with the name of the file.
  }
  if (typeof run?.id !== 'string' || typeof run.createdAt !== 'string' || typeof run.state !== 'string' || !Array.isArray(run.legs) || run.legs.length === 0) {
    throw new Error(`The run file ${key} cannot be read, so it is unclear what this run sent. Check the recent transactions of the wallet; nothing is sent again automatically.`)
  }
  return run as PipelineRecord
}

/** All runs, oldest first, and apart from them those whose file cannot be read. */
export async function listPipelines(store: Store): Promise<{ runs: PipelineRecord[]; damaged: DamagedRun[] }> {
  const runs: PipelineRecord[] = []
  const damaged: DamagedRun[] = []
  for (const key of await store.keys(PREFIX)) {
    const raw = (await store.get(key)) ?? ''
    try {
      runs.push(readRun(key, raw))
    } catch (err) {
      damaged.push({ id: key.slice(PREFIX.length).replace(/\.json$/, ''), problem: (err as Error).message })
    }
  }
  await Promise.all(runs.flatMap((r) => r.legs).map((leg) => markEstimate(leg, store)))
  return { runs: runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt)), damaged }
}

/** Runs of earlier versions do not say whether `received` is only what was expected; the leg's transfer does. */
async function markEstimate(leg: PipelineLeg, store: Store): Promise<void> {
  if (leg.state !== 'done' || !leg.transferId || (leg.receivedIsEstimate !== undefined && !leg.unreadable)) return
  try {
    const transfer = await getTransfer(store, leg.transferId)
    if (transfer) leg.receivedIsEstimate = transfer.receivedAmount === undefined
    leg.unreadable = undefined
  } catch (err) {
    // One bad entry must not hide the other runs. Nothing shows that the bridge reported the amount.
    leg.receivedIsEstimate = true
    leg.unreadable = (err as Error).message
  }
}

const claimName = (record: PipelineRecord) => `run-${record.id}`
/** Whether this window or another one is carrying the run out right now; it must not be offered for resuming then. */
export const isRunning = (store: Store, record: PipelineRecord) => isClaimed(store, claimName(record))

/**
 * Why a plan cannot run as written, or undefined when each leg from index `first` on continues with the token
 * and chain the leg before ends with. Only then does what one leg delivered say anything about the next one's amount.
 */
function brokenChain(legs: Pick<PipelineLeg, 'from' | 'to'>[], first = 1): string | undefined {
  for (let i = Math.max(first, 1); i < legs.length; i++) {
    const [before, leg] = [legs[i - 1]!.to, legs[i]!.from]
    if (before.chainKey !== leg.chainKey) return `Leg ${i + 1} must start on the chain leg ${i} ends on`
    if (!sameToken(before, leg)) return `Leg ${i + 1} must send the token leg ${i} delivers, ${before.symbol} (${before.address}), not ${leg.symbol} (${leg.address})`
  }
  return undefined
}

/** Throws when a leg does not continue with what the leg before delivers; to be asked before anything is sent. */
export function checkLegsConnect(legs: Pick<PipelineLeg, 'from' | 'to'>[]): void {
  const problem = brokenChain(legs)
  if (problem) throw new Error(problem)
}

export function newPipeline(wallet: string, fromAddress: string, legs: Omit<PipelineLeg, 'state'>[], geoAccepted: string[] = []): PipelineRecord {
  checkLegsConnect(legs)
  return { id: crypto.randomUUID(), createdAt: new Date().toISOString(), wallet, fromAddress, state: 'running', geoAccepted, legs: legs.map((l) => ({ ...l, state: 'waiting' })) }
}

/** Turns a searched route into a pipeline: the first amount is fixed, later legs forward what arrived. */
export function pipelineFromRoute(route: Route, wallet: string, geoAccepted: string[] = [], walletOf: (address: string) => string | undefined = () => undefined): PipelineRecord {
  const first = route.legs[0]!.request
  return newPipeline(
    wallet,
    first.fromAddress,
    route.legs.map((q, i) => ({
      from: q.request.from,
      to: q.request.to,
      amount: i === 0 ? q.request.amount.toString() : 'all',
      fromAddress: q.request.fromAddress,
      toAddress: q.request.toAddress,
      wallet: walletOf(q.request.fromAddress),
      pin: `${q.provider}/${q.tool}`,
      planned: { amountIn: q.request.amount.toString(), minOut: q.toAmountMin.toString() },
    })),
    geoAccepted,
  )
}

/**
 * Holds a fresh quote to the worst case the user confirmed. The price nearly always moves a little between
 * the two, so a fresh worst case just below the confirmed one is no reason to stop: the confirmed one is
 * asked of the transaction instead. Only when not even the expected amount reaches it, the leg stops.
 */
function holdMinimum(quote: Quote, planned: PipelineLeg['planned']): Quote {
  if (!planned) return quote
  const amountIn = BigInt(planned.amountIn)
  const minOut = BigInt(planned.minOut)
  // For more than was planned the confirmed rate counts, rounded up. Less is no reason to accept less.
  const least = quote.request.amount > amountIn ? (minOut * quote.request.amount + amountIn - 1n) / amountIn : minOut
  if (quote.toAmount < least) throw new Error('The rate for this leg fell below the minimum of the planned route; nothing was sent')
  return { ...quote, confirmedMin: least, toAmountMin: quote.toAmountMin < least ? least : quote.toAmountMin }
}

export interface PipelineDeps {
  store: Store
  providers: BridgeProvider[]
  settings: Settings
  signer: Signer
  /** Signer of another wallet of the user (transit wallets), by name. */
  signerFor?(wallet: string): Signer
  adapterFor(chainKey: string): ChainAdapter
  onEvent(record: PipelineRecord, legIndex: number, message: string): void
  pollMs?: number
  /** Asked right before anything is signed; throws when it must not be (set by runPipeline). */
  beforeSign?(): Promise<void>
}

const min = (a: bigint, b: bigint) => (a < b ? a : b)
const failNoSigner = (wallet: string): never => {
  throw new Error(`This leg is signed by the wallet "${wallet}", which is not available to this run`)
}

/** The quotes of the route the user chose, or all of them when none was chosen. Never switches to another route. */
function onlyPinned(quotes: Quote[], pin: string | undefined, errors: string[]): Quote[] {
  if (!pin) return quotes
  const pinned = quotes.filter((q) => `${q.provider}/${q.tool}` === pin)
  if (pinned.length > 0 || quotes.length === 0) return pinned
  const why = errors.length > 0 ? ` (${errors.join('; ')})` : ''
  throw new Error(`The route you chose (${pin}) is no longer offered for this leg${why}, so nothing was sent. Choose a route again.`)
}

async function runLeg(record: PipelineRecord, i: number, deps: PipelineDeps): Promise<void> {
  const { store, providers, settings } = deps
  const leg = record.legs[i]!
  const signer = leg.wallet ? (deps.signerFor?.(leg.wallet) ?? failNoSigner(leg.wallet)) : deps.signer
  const adapter = deps.adapterFor(leg.from.chainKey)
  const say = (message: string) => deps.onEvent(record, i, message)
  const transferDeps = (providerName: string, id?: string) => {
    const provider = providers.find((p) => p.name === providerName)
    if (!provider) throw new Error(`Route source "${providerName}" is not available`)
    return { store, provider, adapter, signer, adapterFor: deps.adapterFor, pollMs: deps.pollMs, id, beforeSign: deps.beforeSign, onEvent: (_: TransferRecord, message: string) => say(message) }
  }
  const finish = async (t: TransferRecord) => {
    if (t.state !== 'done') throw new Error(whyStopped(t))
    leg.state = 'done'
    leg.received = t.receivedAmount ?? t.expectedAmount
    leg.receivedIsEstimate = t.receivedAmount === undefined
    await save(store, record)
  }

  // Pick up a transfer that was already under way when the app last stopped.
  const earlier = leg.transferId ? await pickUpTransfer(leg.transferId, store, transferDeps) : undefined
  if (earlier) return finish(earlier)

  // Runs saved before plans were checked may not connect. A transfer already under way was followed above.
  const broken = brokenChain(record.legs, i)
  if (broken) throw new Error(`${broken}. Nothing was sent${i === 0 ? '' : ' for this leg; what the legs before delivered is in the wallet'}.`)

  const fromAddress = leg.fromAddress ?? record.fromAddress
  const balanceNow = async () => (await adapter.getBalances(fromAddress, [leg.from]))[0]!
  let amount: bigint
  if (leg.amount !== 'all') amount = BigInt(leg.amount)
  else if (i === 0) amount = await balanceNow()
  else amount = await deliveredBy(record.legs[i - 1]!, leg, balanceNow, { pollMs: deps.pollMs, say })
  if (amount <= 0n) throw new Error(`Nothing to send: the wallet holds no ${leg.from.symbol} on ${leg.from.chainKey}`)
  if (leg.amount !== 'all' && amount > (await balanceNow())) throw new Error(`Not enough ${leg.from.symbol} on ${leg.from.chainKey} for this leg`)

  say('Looking for the best route')
  const quoteFor = async (a: bigint) => {
    const request: QuoteRequest = { from: leg.from, to: leg.to, amount: a, fromAddress, toAddress: leg.toAddress, slippage: settings.slippage }
    const found = await findRoutes(request, providers, settings)
    // Bridges with geo restrictions are only used if the user confirmed their location for them.
    const quotes = onlyPinned(found.quotes.filter((q) => geoAllowed(q, record.geoAccepted)), leg.pin, found.errors)
    if (quotes.length === 0) {
      const skipped = found.quotes.length > 0
      throw new Error(skipped ? 'The only routes for this leg use bridges with geo restrictions that were not confirmed for this run' : `No route for this leg${found.errors.length ? `: ${found.errors.join('; ')}` : ''}`)
    }
    return quotes[0]!
  }
  let quote = await quoteFor(amount)

  // Sending a whole balance of the coin that pays for gas must leave enough of it behind.
  if (leg.amount === 'all' && isGasCoin(leg.from, adapter.chain)) {
    amount = await lessGas(quote, adapter, amount)
    quote = await quoteFor(amount)
  }

  quote = holdMinimum(quote, leg.planned)

  // Not for a leg that forwards what arrived: the limit was checked at the start, and stopping halfway helps nobody.
  if (i === 0 || leg.amount !== 'all') checkTransferLimit(settings, leg.from, amount, quote.toAmountUsd)

  leg.transferId = crypto.randomUUID()
  leg.via = `${quote.provider}/${quote.tool}`
  leg.state = 'running'
  leg.error = undefined
  await save(store, record)
  await finish(await executeQuote(quote, record.wallet, signer, transferDeps(quote.provider, leg.transferId)))
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** How often the balance is read again while it does not yet show what just arrived. */
const ARRIVAL_READS = 12

/**
 * How much of what the leg before delivered may be missing from the balance: a thousandth, for tokens whose
 * balance is rounded. A tenth when the balance can rightly be lower: the delivered amount is only an
 * estimate, or an earlier try of this leg came back less its fees or used gas in the same coin.
 */
const missingShare = (previous: PipelineLeg, leg: PipelineLeg) => (previous.receivedIsEstimate || leg.transferId ? 10n : 1000n)

/**
 * What a later leg forwards: all that the leg before delivered. A node can still show the balance from before
 * the arrival; sending only that would leave the rest behind on a run that says "done". So the balance is
 * read again for a while, and then the leg stops.
 */
async function deliveredBy(previous: PipelineLeg, leg: PipelineLeg, balanceNow: () => Promise<bigint>, deps: { pollMs?: number; say: (message: string) => void }): Promise<bigint> {
  const received = BigInt(previous.received ?? '0')
  const least = received - received / missingShare(previous, leg)
  for (let reads = 1; ; reads++) {
    const balance = await balanceNow()
    if (balance >= least) return min(received, balance)
    if (reads > ARRIVAL_READS) {
      const amountOf = (n: bigint) => `${formatUnits(n, leg.from.decimals)} ${leg.from.symbol}`
      throw new Error(`The leg before ${previous.receivedIsEstimate ? 'was expected to deliver' : 'delivered'} ${amountOf(received)}, but the wallet shows only ${amountOf(balance)} on ${leg.from.chainKey}. Nothing was sent. Resume once all of it shows, or start a new transfer from there.`)
    }
    if (reads === 1) deps.say('Waiting until the balance shows what arrived')
    await sleep(deps.pollMs ?? 10_000)
  }
}

/** `deps` for the holder of the claim: once it is lost, the run's record is not written and nothing is signed. */
function guarded(deps: PipelineDeps, mine: Claim): PipelineDeps {
  const check = async () => {
    if (!(await mine.isOurs())) throw new RunBusyError('Another window or process has taken this transfer over, so this one stopped and sent nothing more')
  }
  const { store } = deps
  return {
    ...deps,
    beforeSign: check,
    store: {
      get: (key) => store.get(key),
      keys: (prefix) => store.keys(prefix),
      // Journal entries are always written: they are the only record of what went out.
      async set(key, value) {
        if (key.startsWith(PREFIX)) await check()
        await store.set(key, value)
      },
    },
  }
}

/**
 * Runs every unfinished leg in order. Safe to call again on a stopped or failed pipeline, also while
 * another window or process is running it: only one of them can, the others get a RunBusyError.
 */
export async function runPipeline(record: PipelineRecord, deps: PipelineDeps): Promise<PipelineRecord> {
  const mine = await claim(deps.store, claimName(record))
  if (!mine) throw new RunBusyError(`This transfer is already running, here or in another window, so nothing was sent. If the app was closed in the middle of it, try again in ${CLAIM_WAIT_TEXT}.`)
  try {
    // The caller's copy may be older than what another runner has done since: the journal decides.
    const key = `${PREFIX}${record.id}.json`
    const saved = await deps.store.get(key)
    if (saved !== null) record.legs = readRun(key, saved).legs
    await Promise.all(record.legs.map((leg) => markEstimate(leg, deps.store)))
    return await runLegs(record, guarded(deps, mine))
  } finally {
    await mine.release()
  }
}

async function runLegs(record: PipelineRecord, deps: PipelineDeps): Promise<PipelineRecord> {
  record.state = 'running'
  await save(deps.store, record)
  for (let i = 0; i < record.legs.length; i++) {
    const leg = record.legs[i]!
    if (leg.state === 'done') continue
    try {
      await runLeg(record, i, deps)
      deps.onEvent(record, i, 'Arrived')
    } catch (err) {
      leg.state = 'failed'
      leg.error = (err as Error).message
      leg.mayHaveLeft = await mayHaveLeft(leg, deps.store)
      record.state = 'failed'
      await save(deps.store, record)
      deps.onEvent(record, i, `Failed: ${leg.error}`)
      return record
    }
  }
  record.state = 'done'
  await save(deps.store, record)
  return record
}

/** Whether the money of a stopped leg may be gone. A journal that cannot be read proves nothing, so then it may be. */
async function mayHaveLeft(leg: PipelineLeg, store: Store): Promise<boolean> {
  if (!leg.transferId) return false
  try {
    const transfer = await getTransfer(store, leg.transferId)
    return transfer !== null && !nothingLeftWallet(transfer)
  } catch {
    return true
  }
}

/** Where a run stopped and where the money of its legs is, for the end of a failed run. */
export function stoppedText(record: PipelineRecord): string {
  const i = record.legs.findIndex((l) => l.state === 'failed')
  const earlier = i > 0 ? ' Earlier legs are complete' : ''
  if (record.legs[i]?.mayHaveLeft) return `Stopped at leg ${i + 1}.${earlier && `${earlier}.`} What this leg sent has left the wallet, or may have, and is not known to be back.`
  return `Stopped at leg ${i + 1}.${earlier && `${earlier} and their funds are in your wallet.`}`
}
