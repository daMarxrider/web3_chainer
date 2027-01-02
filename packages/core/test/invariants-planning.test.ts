/**
 * Rules of the planners (whole-wallet sweep, gas top-up, stop-overs, schedules), checked against
 * generated wallets and settings (testing/prop.ts): nothing is planned that the wallet cannot
 * pay for, and every token is either moved or reported.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { coin, quoteOf, requestOf, token } from '../../../testing/kit.ts'
import { forAll, type Gen } from '../../../testing/prop.ts'
import { afterRun, dueState, isNative, MAX_GAS_TOP_UP_USD, planGasTopUp, planSweep, stopOvers, type GasTopUpInput, type GasTopUpSetting, type Holding, type Route, type Schedule, type SweepPlan, type Token, type Trigger } from '../src/index.ts'

const usdValue = (t: Token, amount: bigint) => (Number(amount) / 10 ** t.decimals) * (t.priceUsd ?? Number.NaN)
/** Sums of floating-point USD values are compared with this much slack. */
const SLACK = 1e-9

// ---- sweep -------------------------------------------------------------------

type RouteAnswer = 'none' | 'fails' | number
interface Wallet {
  holdings: Holding[]
  /** Symbols with no matching token on the destination. */
  unmatched: string[]
  /** Per symbol: no route, a failing search, or the route's cost in USD. */
  answers: Record<string, RouteAnswer>
}
function wallet(g: Gen): Wallet {
  const tokens = g.list(0, 5, (i) => token('arb', `T${String(i)}`, g.pick([6, 8, 18]), g.pick([undefined, 0.001, 1, 2500])))
  const all = g.bool(0.8) ? [...tokens, coin('arb', 'ETH', g.pick([undefined, 2000, 2000, 2000]))] : tokens
  const answer = (): RouteAnswer => g.pick<RouteAnswer>(['none', 'fails', 0, 0.01, 0.5, 5])
  return {
    holdings: g.shuffle(all.map((t) => ({ token: t, balance: g.bool(0.15) ? 0n : g.bigint(1n, 10n ** 22n) }))),
    unmatched: g.subset(all.map((t) => t.symbol)).filter(() => g.bool(0.3)),
    answers: Object.fromEntries(all.map((t) => [t.symbol, answer()])),
  }
}
function routeFor(w: Wallet, from: Token, to: Token, amount: bigint): Promise<Route | undefined> {
  const answer = w.answers[from.symbol]
  if (answer === 'fails') return Promise.reject(new Error('rate limited'))
  if (answer === 'none') return Promise.resolve(undefined)
  const worth = from.priceUsd === undefined ? undefined : usdValue(from, amount)
  return Promise.resolve({ legs: [quoteOf(requestOf(from, to, amount), { toAmountUsd: worth, costUsd: answer })] })
}
const sweep = (w: Wallet): Promise<SweepPlan> =>
  planSweep({
    holdings: w.holdings,
    target: (t) => (w.unmatched.includes(t.symbol) ? undefined : { ...t, chainKey: 'bas' }),
    findRoute: (from, to, amount) => routeFor(w, from, to, amount),
  })
const held = (w: Wallet, symbol: string) => w.holdings.find((h) => h.token.symbol === symbol)?.balance ?? 0n
const byName = (a: string, b: string) => a.localeCompare(b)
const firstLegCost = (plan: SweepPlan) => plan.items.reduce((sum, item) => sum + item.route.legs[0].costUsd, 0)

await test('sweep: every token the wallet holds is either moved or reported as skipped, once', async () => {
  await forAll(wallet, async (w) => {
    const plan = await sweep(w)
    const handled = [...plan.items.map((i) => i.from.symbol), ...plan.skipped.map((s) => s.token.symbol)].sort(byName)
    const positive = w.holdings.filter((h) => h.balance > 0n).map((h) => h.token.symbol).sort(byName)
    assert.deepEqual(handled, positive)
  })
})

await test('sweep: no transfer sends more than the wallet holds of that token', async () => {
  await forAll(wallet, async (w) => {
    const plan = await sweep(w)
    assert.deepEqual(plan.items.filter((i) => i.amount > held(w, i.from.symbol) || i.amount <= 0n), [])
  })
})

await test('sweep: a token that is not the gas coin is moved whole', async () => {
  await forAll(wallet, async (w) => {
    const plan = await sweep(w)
    assert.deepEqual(plan.items.filter((i) => !isNative(i.from) && i.amount !== held(w, i.from.symbol)), [])
  })
})

await test('sweep: the gas coin is moved after every other token', async () => {
  await forAll(wallet, async (w) => {
    const plan = await sweep(w)
    assert.deepEqual(plan.items.slice(0, -1).filter((i) => isNative(i.from)), [])
  })
})

await test('sweep: when the gas coin is moved, at least three times the quoted gas of all transfers stays behind', async () => {
  let checked = 0
  await forAll(wallet, async (w) => {
    const plan = await sweep(w)
    const last = plan.items.at(-1)
    if (!last || !isNative(last.from)) return
    const leftUsd = usdValue(last.from, held(w, 'ETH') - last.amount)
    assert.ok(leftUsd >= 3 * firstLegCost(plan) * (1 - SLACK), `only $${String(leftUsd)} left for $${String(firstLegCost(plan))} of quoted gas`)
    checked++
  })
  assert.ok(checked > 20, `only ${String(checked)} sweeps moved the gas coin`)
})

await test('sweep: no transfer is planned whose fees and gas are at least what it moves', async () => {
  await forAll(wallet, async (w) => {
    const plan = await sweep(w)
    const pointless = plan.items.filter((i) => i.from.priceUsd !== undefined && i.route.legs[0].costUsd >= usdValue(i.from, i.amount))
    assert.deepEqual(pointless, [])
  })
})

await test('sweep: every skipped token comes with a reason', async () => {
  await forAll(wallet, async (w) => {
    const plan = await sweep(w)
    assert.deepEqual(plan.skipped.filter((s) => s.reason.trim() === ''), [])
  })
})

// ---- gas top-up --------------------------------------------------------------

interface TopUpCase {
  setting: GasTopUpSetting
  input: GasTopUpInput
}
function topUpCase(g: Gen): TopUpCase {
  const decimals = g.pick([6, 18])
  const source = token('arb', 'USDC', decimals, g.pick([undefined, 0.5, 1, 1, 3000]))
  // Half the transfers are small (up to 200 tokens), where the top-up is a large share of them; the rest go up to a million.
  const mainAmount = BigInt(g.int(1, g.bool() ? 20_000 : 100_000_000)) * 10n ** BigInt(decimals - 2)
  return {
    // A fixed value above the limit is possible in a hand-edited settings file.
    setting: { mode: g.pick(['off', 'multiplier', 'fixed', 'fixed']), multiplier: g.float(0.5, 20), fixedUsd: g.float(0.1, 200) },
    input: {
      source,
      destination: g.bool(0.1) ? coin('bas', 'ETH') : token('bas', 'USDC'),
      destNative: coin('bas', 'ETH'),
      destNativeBalance: g.bool(0.1) ? g.bigint(1n, 10n ** 18n) : 0n,
      mainAmount,
      sourceBalance: g.bool(0.2) ? mainAmount : mainAmount * 2n,
      estimatedGas: g.pick([undefined, { why: 'every node failed' }, ...[0, 0.02, 1, 40, 500].map((usd) => ({ usd }))]),
    },
  }
}

await test('gas top-up: never worth more than the fixed safety limit, whatever the settings say', async () => {
  await forAll(topUpCase, ({ setting, input }) => {
    const usd = planGasTopUp(setting, input).topUp?.usd ?? 0
    assert.ok(usd <= MAX_GAS_TOP_UP_USD, `a top-up of $${String(usd)}`)
  })
})

await test('gas top-up: never more than half of the transfer it rides along with', async () => {
  await forAll(topUpCase, ({ setting, input }) => {
    const amount = planGasTopUp(setting, input).topUp?.amount ?? 0n
    assert.ok(amount * 2n <= input.mainAmount)
  })
})

await test('gas top-up: the wallet can always pay it on top of the transfer', async () => {
  await forAll(topUpCase, ({ setting, input }) => {
    const amount = planGasTopUp(setting, input).topUp?.amount ?? 0n
    assert.ok(input.mainAmount + amount <= input.sourceBalance || amount === 0n)
  })
})

await test('gas top-up: none when it is switched off, when the recipient has gas or when the transfer delivers the coin itself', async () => {
  await forAll(topUpCase, ({ setting, input }) => {
    const unneeded = setting.mode === 'off' || input.destNativeBalance > 0n || isNative(input.destination)
    const planned = planGasTopUp(setting, input).topUp !== undefined
    assert.ok(!(unneeded && planned))
  })
})

await test('gas top-up: a planned amount is worth at least the value it stands for', async () => {
  let checked = 0
  await forAll(topUpCase, ({ setting, input }) => {
    const { topUp } = planGasTopUp(setting, input)
    if (!topUp) return
    assert.ok(usdValue(input.source, topUp.amount) >= topUp.usd * (1 - SLACK))
    checked++
  })
  assert.ok(checked > 20, `only ${String(checked)} top-ups were planned`)
})

await test('gas top-up: when it is on and nothing is planned, the reason is given', async () => {
  await forAll(topUpCase, ({ setting, input }) => {
    const { topUp, why } = planGasTopUp(setting, input)
    assert.ok(setting.mode === 'off' || topUp !== undefined || (why ?? '') !== '')
  })
})

// ---- stop-overs --------------------------------------------------------------

const leg = (g: Gen, i: number) => quoteOf(requestOf(token(`c${String(i)}`, 'USDC'), g.bool() ? coin(`c${String(i + 1)}`, 'ETH') : token(`c${String(i + 1)}`, 'USDC'), 1n), { costUsd: g.float(0, 3) })
const CHAINS = Array.from({ length: 7 }, (_, i) => ({ key: `c${String(i)}`, nativeSymbol: 'ETH' }))
const route = (g: Gen): Route => ({ legs: g.list(1, 5, (i) => leg(g, i)) })

await test('stop-overs: gas is sent ahead exactly where a token that is not the chain’s coin waits for the next leg', async () => {
  await forAll(route, (r) => {
    const waiting = r.legs.slice(0, -1).filter((q) => !isNative(q.request.to)).map((q) => q.request.to.chainKey)
    assert.deepEqual(stopOvers(r, CHAINS).map((s) => s.chainKey), waiting)
  })
})

await test('stop-overs: the final destination is never one', async () => {
  await forAll(route, (r) => {
    const last = r.legs[r.legs.length - 1].request.to.chainKey
    assert.ok(!stopOvers(r, CHAINS).some((s) => s.chainKey === last))
  })
})

// ---- schedules ---------------------------------------------------------------

const START = Date.UTC(2026, 0, 1)
const at = (ms: number) => new Date(START + ms)
const schedule = (trigger: Trigger): Schedule => ({ id: 'id', route: 'weekly', trigger, geoAccepted: [], createdAt: at(0).toISOString() })
const trigger = (g: Gen): Trigger =>
  g.pick<Trigger>([
    { kind: 'at', at: at(g.int(0, 1e9)).toISOString() },
    { kind: 'every', everyMs: g.int(60_000, 1e9) },
    { kind: 'when', feesBelowUsd: 1, checkEveryMs: g.int(60_000, 1e9), repeat: g.bool() },
  ])
const timed = (g: Gen) => ({ trigger: trigger(g), ranAt: g.int(0, 1e9), later: g.int(0, 4e9) })

await test('schedules: one that is finished is never run or checked again', async () => {
  await forAll(timed, ({ trigger: t, later }) => {
    assert.equal(dueState({ ...schedule(t), done: true }, at(later)), 'wait')
  })
})

await test('schedules: a one-time schedule that has run never runs again', async () => {
  await forAll(timed, ({ ranAt, later }) => {
    const ran = afterRun(schedule({ kind: 'at', at: at(0).toISOString() }), at(ranAt), 'ok')
    assert.equal(dueState(ran, at(ranAt + later)), 'wait')
  })
})

await test('schedules: a repeating schedule runs again once its interval has passed, and not before', async () => {
  await forAll(
    (g) => {
      const everyMs = g.int(60_000, 1e9)
      // Right at the interval, one millisecond either side of it, or any time at all.
      return { everyMs, ranAt: g.int(0, 1e9), waited: g.pick([everyMs - 1, everyMs, everyMs + 1, g.int(0, 2e9)]) }
    },
    ({ everyMs, ranAt, waited }) => {
      const ran = afterRun(schedule({ kind: 'every', everyMs }), at(ranAt), 'ok')
      assert.equal(dueState(ran, at(ranAt + waited)), waited >= everyMs ? 'run' : 'wait')
    },
  )
})

await test('schedules: a fee-limit schedule is never run without its fees being checked first', async () => {
  await forAll(timed, ({ ranAt, later }, g) => {
    const s = schedule({ kind: 'when', feesBelowUsd: 1, checkEveryMs: g.int(60_000, 1e9), repeat: true })
    assert.notEqual(dueState(g.bool() ? afterRun(s, at(ranAt), 'ok') : s, at(ranAt + later)), 'run')
  })
})
