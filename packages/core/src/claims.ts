import type { Store } from './types.ts'

/**
 * Says "I am working on this" to every window and process that shares a data folder, so a run or a
 * schedule is never carried out twice at once.
 *
 * The three stores (files for the command line and the desktop app, local storage in a browser)
 * only share get, set and keys: none can create a key only if it is missing. So each side writes
 * a file of its own under the claim's name first and looks for others second. Whichever of two
 * writes later sees the other one, so both can never believe they are alone.
 *
 * The holder renews its file every few seconds. One that is no longer renewed (a crash) is taken
 * over after `staleMs`, but only when it also stays silent while being watched: after a laptop
 * wakes up every file looks old, and a live holder then renews its own at once. A holder that was
 * taken over finds out from `isOurs`, which must be asked right before anything is sent.
 */
export interface Claim {
  /** False once released or taken over: nothing may be sent any more. */
  isOurs(): Promise<boolean>
  release(): Promise<void>
}

export interface ClaimTiming {
  /** How often the holder renews its file. */
  renewMs: number
  /** Age from which a file may belong to an app that is gone. Hidden browser tabs renew only once a minute. */
  staleMs: number
  /** How long such a file is watched before it is taken over. */
  watchMs: number
}

const TIMING: ClaimTiming = { renewMs: 10_000, staleMs: 90_000, watchMs: 15_000 }

/** What to tell the user about the longest wait after a crash. */
export const CLAIM_WAIT_TEXT = 'about two minutes'

interface Entry {
  key: string
  state: 'asking' | 'held'
  at: number
  raw: string
}

const folder = (name: string) => `claims/${name}/`
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
/** Between two looks while another side is still deciding. */
const PAUSE_MS = 50
/** Looks before giving up; giving up is always safe. */
const LOOKS = 40

/** A file that cannot be read counts as old, so it is watched and then taken over instead of blocking for ever. */
function parseEntry(key: string, raw: string): Entry {
  try {
    const { state, at } = JSON.parse(raw) as Partial<Entry>
    return { key, raw, state: state === 'asking' ? 'asking' : 'held', at: at ?? 0 }
  } catch {
    return { key, raw, state: 'held', at: 0 }
  }
}

/** The files of others under a claim's name. The Store has no delete: an empty value is a file that was given up. */
async function others(store: Store, name: string, own?: string): Promise<Entry[]> {
  // Checked here too: what this returns may be emptied, which must never happen to another file of the store.
  const keys = (await store.keys(folder(name))).filter((k) => k.startsWith(folder(name)) && k !== own)
  const raws = await Promise.all(keys.map(async (key) => ({ key, raw: await store.get(key) })))
  return raws.flatMap(({ key, raw }) => (raw ? [parseEntry(key, raw)] : []))
}

/** Measured both ways: after the clock was set back, a file from "the future" must not block for hours. */
const isStale = (e: Entry, staleMs: number) => Math.abs(Date.now() - e.at) > staleMs

/** Takes a stale file out of the way if nobody renews it while it is watched. */
async function evictIfSilent(store: Store, entry: Entry, watchMs: number): Promise<void> {
  await sleep(watchMs)
  if ((await store.get(entry.key)) === entry.raw) await store.set(entry.key, '')
}

/** The nonce makes every renewal a different text, also when two fall in the same millisecond. */
const entryText = (state: Entry['state']) => JSON.stringify({ state, at: Date.now(), nonce: crypto.randomUUID() })

const held = new Set<Claim>()

/** Gives up every claim of this process, for an exit the user asked for (Ctrl-C, closing the window). */
export async function releaseClaims(): Promise<void> {
  await Promise.all([...held].map((c) => c.release()))
}

/** Whether some window or process is working on this right now, as far as its file tells. */
export async function isClaimed(store: Store, name: string): Promise<boolean> {
  return (await others(store, name)).some((e) => !isStale(e, TIMING.staleMs))
}

/** The holder's side of a claim that was won. */
class Holder implements Claim {
  private readonly timer: ReturnType<typeof setInterval>
  private gone = false
  private last: Promise<void> = Promise.resolve()
  private renewedAt = Date.now()
  private readonly store: Store
  private readonly name: string
  private readonly key: string
  private readonly timing: ClaimTiming

  constructor(store: Store, name: string, key: string, timing: ClaimTiming) {
    this.store = store
    this.name = name
    this.key = key
    this.timing = timing
    this.timer = setInterval(() => {
      // A write that fails is tried again at the next turn; until then the file only grows older.
      this.renew().catch(() => undefined)
    }, timing.renewMs)
    // In Node the timer must not keep the program running; in a browser it is a plain number.
    if (typeof this.timer === 'object') this.timer.unref()
    held.add(this)
  }

  /** One write at a time: a renewal still under way must not land after the release and bring the file back. */
  private inTurn(work: () => Promise<void>): Promise<void> {
    const turn = this.last.then(work)
    this.last = turn.catch(() => undefined)
    return turn
  }

  private renew(): Promise<void> {
    return this.inTurn(async () => {
      if (this.gone) return
      // An empty file means another side took over: writing again would take it back from under them.
      if (!(await this.store.get(this.key))) {
        this.end()
        return
      }
      await this.store.set(this.key, entryText('held'))
      this.renewedAt = Date.now()
    })
  }

  private end(): void {
    this.gone = true
    clearInterval(this.timer)
    held.delete(this)
  }

  async isOurs(): Promise<boolean> {
    const silentFor = Math.abs(Date.now() - this.renewedAt)
    await this.renew()
    // After a long silence another side may be taking over at this very moment: let it finish, then look.
    if (silentFor > this.timing.renewMs * 2) {
      await sleep(PAUSE_MS + (this.store.settleMs ?? 0))
      await this.renew()
    }
    if (this.gone) return false
    return !(await others(this.store, this.name, this.key)).some((e) => e.state === 'held' && !isStale(e, this.timing.staleMs))
  }

  async release(): Promise<void> {
    if (this.gone) return
    // From here on nothing may be sent, also while the write below waits its turn.
    this.end()
    await this.inTurn(() => this.store.set(this.key, ''))
  }
}

/**
 * What to do about the others: "alone", "taken" (someone holds it, or asked too and goes first),
 * or "wait" (the others asked too, and this side goes first once they step back).
 */
function standing(rivals: Entry[], own: string): 'alone' | 'taken' | 'wait' {
  if (rivals.length === 0) return 'alone'
  return rivals.some((e) => e.state === 'held' || e.key < own) ? 'taken' : 'wait'
}

async function askFor(store: Store, name: string, own: string, timing: ClaimTiming): Promise<boolean> {
  await store.set(own, entryText('asking'))
  await sleep(store.settleMs ?? 0)
  for (let look = 0; look < LOOKS; look++) {
    const rivals = await others(store, name, own)
    const live = rivals.filter((e) => !isStale(e, timing.staleMs))
    const next = standing(live, own)
    if (next === 'taken') return false
    if (next === 'alone' && rivals.length === 0) return true
    if (next === 'alone') {
      await Promise.all(rivals.map((e) => evictIfSilent(store, e, timing.watchMs)))
      // Watching took a while: this side must not look old itself.
      await store.set(own, entryText('asking'))
    }
    await sleep(PAUSE_MS + (store.settleMs ?? 0))
  }
  return false
}

/** Claims `name`, or returns undefined when another window or process has it. */
export async function claim(store: Store, name: string, timing: ClaimTiming = TIMING): Promise<Claim | undefined> {
  // Someone is clearly at it: no need to ask, which would leave another (empty) file behind.
  if ((await others(store, name)).some((e) => e.state === 'held' && !isStale(e, timing.staleMs))) return undefined
  const own = `${folder(name)}${crypto.randomUUID()}.json`
  if (!(await askFor(store, name, own, timing))) {
    await store.set(own, '')
    return undefined
  }
  await store.set(own, entryText('held'))
  return new Holder(store, name, own, timing)
}

/** For changes that take a moment: a side that crashed in the middle of one is taken over soon. */
const SHORT: ClaimTiming = { renewMs: 2_000, staleMs: 20_000, watchMs: 5_000 }
/** Longer than it takes to take over a crashed side. */
const TURN_WAIT_MS = 40_000

/**
 * Does `work` while holding the claim `name`, waiting for its turn if another window or process has it.
 * `work` must ask `isOurs` right before it writes. Throws when the turn does not come.
 */
export async function inTurn<T>(store: Store, name: string, work: (mine: Claim) => Promise<T>, waitMs: number = TURN_WAIT_MS): Promise<T> {
  const until = Date.now() + waitMs
  for (;;) {
    const mine = await claim(store, name, SHORT)
    if (mine) {
      try {
        return await work(mine)
      } finally {
        await mine.release()
      }
    }
    if (Date.now() > until) throw new Error(`Another window or process is busy with the same change (${name}). Nothing was changed; try again in a moment.`)
    // Uneven pauses, so that two waiting sides do not keep asking at the same moment.
    await sleep(PAUSE_MS + Math.random() * PAUSE_MS)
  }
}
