import { CalledOffError, type PipelineRecord, afterRun, dueState, feesAcceptable, geoKeys, newSchedule, routeCostUsd, type Route, type Schedule, type SweepPlan, type Trigger } from '@chainer/core'
import { engine } from './engine.ts'
import { setJob } from './status.ts'

export { newSchedule }
export type { Trigger }

let timer: ReturnType<typeof setInterval> | undefined
let busy = false

/**
 * Carries out due schedules while the app is open and the wallet unlocked. Nobody is there to
 * answer questions, so only the location confirmations given when the schedule was made count,
 * and a run that needs another one is skipped.
 */
export function startScheduler(): void {
  stopScheduler()
  timer = setInterval(() => void tick(), 30_000)
  void tick()
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer)
  timer = undefined
}

/** Schedules are for the real networks: in test mode they wait, or a test run would use them up. */
const mayRun = () => engine.session !== undefined && !engine.testMode

async function tick(): Promise<void> {
  if (busy || !mayRun()) return
  busy = true
  try {
    for (const s of await engine.schedules()) {
      if (dueState(s, new Date()) === 'wait') continue
      // Locked, or switched to test networks, while an earlier one ran.
      if (!mayRun()) return
      const waits = await waitsForWallet(s)
      // Said once; the schedule stays due until its wallet is open.
      if (waits !== undefined && waits === s.lastResult) continue
      if (await engine.carryOut(s.id, waits === undefined ? runOne : (x) => Promise.resolve({ ...x, lastResult: waits }))) document.dispatchEvent(new Event('chainer:schedules'))
    }
  } finally {
    busy = false
  }
}

/** What to note on a schedule whose saved route belongs to another wallet than the open one. */
async function waitsForWallet(s: Schedule): Promise<string | undefined> {
  const saved = (await engine.savedRoutes()).find((r) => r.name.toLowerCase() === s.route.toLowerCase())
  const other = saved && (await engine.otherWallet(saved))
  return other && `waiting: ${other}`
}

/** What a sweep left out, so a token that was meant to go is not dropped in silence. */
const skippedText = (plan: SweepPlan) => plan.skipped.map((x) => `; skipped ${x.token.symbol}: ${x.reason}`).join('')

/** A run that ends stopped is a failure of the schedule, with the reason the leg gave. */
function failIfStopped(record: PipelineRecord): PipelineRecord {
  if (record.state === 'done') return record
  const bad = record.legs.find((l) => l.state === 'failed')
  throw new Error(`The transfer stopped${bad?.error ? `: ${bad.error}` : ''}. Resume it from Activity.`)
}

/** Quotes the schedule's saved route and, if its conditions hold, runs it. */
async function runOne(s: Schedule, mode: 'run' | 'check', begin: () => Promise<void>): Promise<Schedule> {
  const now = new Date()
  const say = (text: string) => setJob('working', `Schedule "${s.route}": ${text}`)
  try {
    const saved = await engine.loadRoute(s.route)
    say(mode === 'check' ? 'checking fees' : 'quoting')
    const routes: Route[] = []
    const gasRoutes: Route[] = []
    let skipped = ''
    let start: () => Promise<unknown>
    if (saved.kind === 'transfer') {
      const prep = await engine.prepareSaved(saved)
      routes.push(prep.route)
      start = async () => failIfStopped(await engine.runAuto(prep.route, s.geoAccepted, (_r, i, m) => say(`leg ${i + 1}: ${m}`), { wholeBalance: prep.wholeBalance }))
    } else {
      // Nobody confirms it, but the gas sent ahead is worked out as for a confirmation, and nothing else is sent.
      const plan = await engine.planSweepGas((await engine.prepareSavedSweep(saved)).plan)
      skipped = skippedText(plan)
      routes.push(...plan.items.map((i) => i.route))
      gasRoutes.push(...plan.items.flatMap((i) => (i.gas ?? []).map((t) => t.route)))
      start = async () => {
        const stopped: string[] = []
        for (const item of plan.items) {
          try {
            failIfStopped(await engine.runSweepItem(item, s.geoAccepted, (_r, i, m) => say(`${item.from.symbol}, leg ${i + 1}: ${m}`)))
          } catch (e) {
            stopped.push(`${item.from.symbol}: ${(e as Error).message}`)
          }
        }
        if (stopped.length) throw new Error(stopped.join('; '))
      }
    }
    if (routes.length === 0) return afterRun(s, now, `nothing to send${skipped}`)

    if (s.trigger.kind === 'when') {
      const total = routes.reduce((sum, r) => sum + routeCostUsd(r), 0)
      if (!feesAcceptable({ legs: routes.flatMap((r) => r.legs) }, s.trigger.feesBelowUsd)) {
        setJob('idle', `Schedule "${s.route}": fees $${total.toFixed(2)} above the limit, waiting`)
        return { ...s, lastCheck: now.toISOString(), lastResult: 'waiting for lower fees' }
      }
    }
    // Only confirmations given at creation count; a restricted service they do not cover means no run.
    const needed = [...new Set([...routes, ...gasRoutes].flatMap((r) => geoKeys(r.legs)))]
    if (!needed.every((k) => s.geoAccepted.includes(k))) {
      setJob('failed', `Schedule "${s.route}" skipped: needs a location confirmation`)
      return afterRun(s, now, 'skipped: a restricted service was not confirmed when this schedule was created')
    }
    await begin()
    await start()
    setJob('done', `Schedule "${s.route}" finished`)
    return afterRun(s, now, `ok${skipped}`)
  } catch (err) {
    if (err instanceof CalledOffError) {
      setJob('idle', `Schedule "${s.route}": ${err.message}`)
      throw err
    }
    setJob('failed', `Schedule "${s.route}": ${(err as Error).message}`)
    return afterRun(s, now, (err as Error).message)
  }
}
