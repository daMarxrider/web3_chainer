/**
 * Rules of the route search and ranking, checked against generated quotes (testing/prop.ts):
 * a ranking only reorders, the best really is first, and the avoid list and the
 * no-custody rule hold whatever the sources answer.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { quoteOf, requestOf, token } from '../../../testing/kit.ts'
import { forAll, type Gen } from '../../../testing/prop.ts'
import { defaultSettings, findRoutes, netUsd, rankQuotes, rankRoutes, routeEta, routeNetUsd, type BridgeProvider, type Prefer, type Quote, type Route, type Settings } from '../src/index.ts'

const FROM = token('arb', 'USDC')
const TO = token('bas', 'USDC', 6, 1)
const REQUEST = requestOf(FROM, TO, 1_000_000n)
const PREFER: Prefer[] = ['cheapest', 'fastest']

/** A quote with a known USD value. Few distinct speeds and costs, so ties come up often. */
const pricedQuote = (g: Gen): Quote => quoteOf(REQUEST, { toAmount: g.bigint(1n, 10n ** 9n), costUsd: g.pick([0, 0.1, 0.5, 2]), riskUsd: g.pick([undefined, 0, 0.25]), etaSeconds: g.pick([30, 60, 600, 1200]) })
const pricedQuotes = (g: Gen) => ({ quotes: g.list(0, 8, () => pricedQuote(g)), prefer: g.pick(PREFER) })

/** What the ranking goes by; two quotes with the same sort key may stand in either order. */
const sortKey = (q: Quote) => `${String(netUsd(q))} ${String(q.etaSeconds)} ${q.toAmount.toString()}`
const isSorted = (values: number[]) => values.every((v, i) => i === 0 || values[i - 1] <= v)

await test('ranking quotes only reorders them: none is added, dropped or replaced', async () => {
  await forAll(pricedQuotes, ({ quotes, prefer }) => {
    const ranked = rankQuotes(quotes, prefer)
    assert.equal(ranked.length, quotes.length)
    assert.deepEqual(new Set(ranked), new Set(quotes))
  })
})

await test('ranking quotes leaves the list it was given in its order', async () => {
  await forAll(pricedQuotes, ({ quotes, prefer }) => {
    const before = [...quotes]
    rankQuotes(quotes, prefer)
    assert.deepEqual(quotes, before)
  })
})

await test('ranked cheapest, no quote is followed by one that leaves the user more money', async () => {
  await forAll(pricedQuotes, ({ quotes }) => {
    const losses = rankQuotes(quotes, 'cheapest').map((q) => -(netUsd(q) ?? Number.NaN))
    assert.ok(isSorted(losses), `net values out of order: ${losses.join(', ')}`)
  })
})

await test('ranked fastest, no quote is followed by a faster one', async () => {
  await forAll(pricedQuotes, ({ quotes }) => {
    const times = rankQuotes(quotes, 'fastest').map((q) => q.etaSeconds)
    assert.ok(isSorted(times), `times out of order: ${times.join(', ')}`)
  })
})

await test('the ranking does not depend on the order in which the sources answered', async () => {
  await forAll(pricedQuotes, ({ quotes, prefer }, g) => {
    assert.deepEqual(rankQuotes(g.shuffle(quotes), prefer).map(sortKey), rankQuotes(quotes, prefer).map(sortKey))
  })
})

await test('ranking a ranked list changes nothing', async () => {
  await forAll(pricedQuotes, ({ quotes, prefer }) => {
    const once = rankQuotes(quotes, prefer)
    assert.deepEqual(rankQuotes(once, prefer), once)
  })
})

// ---- a destination token without a known price ----

const UNPRICED = requestOf(FROM, token('bas', 'ODD', 6), 1_000_000n)
/** Some sources state a USD value (all at $0.002 a unit), some do not. */
function partlyPricedQuote(g: Gen): Quote {
  const toAmount = g.bigint(1n, 10n ** 6n)
  return quoteOf(UNPRICED, { toAmount, toAmountUsd: g.bool() ? Number(toAmount) * 0.002 : undefined, costUsd: g.pick([0, 0.1, 0.5, 2]), etaSeconds: g.pick([30, 60, 600]) })
}
const partlyPriced = (g: Gen) => ({ quotes: g.list(0, 8, () => partlyPricedQuote(g)), prefer: g.pick(PREFER) })
/** What the ranking can tell two of these quotes apart by (their USD values, where stated, follow from the amount). */
const facts = (q: Quote) => `${q.toAmount.toString()} ${String(q.costUsd)} ${String(q.etaSeconds)}`
/** Pairs where the later quote delivers more for no higher cost: it should have come first. */
const better = (late: Quote, early: Quote) => late.toAmount > early.toAmount && late.costUsd <= early.costUsd
const outranked = (ranked: Quote[]) => ranked.flatMap((early, i) => ranked.slice(i + 1).filter((late) => better(late, early)))

await test('with only some quotes valued in USD, the ranking still does not depend on the order in which the sources answered', async () => {
  await forAll(partlyPriced, ({ quotes, prefer }, g) => {
    assert.deepEqual(rankQuotes(g.shuffle(quotes), prefer).map(facts), rankQuotes(quotes, prefer).map(facts))
  })
})

await test('with only some quotes valued in USD, a quote that delivers more for no higher cost is never ranked below, cheapest first', async () => {
  await forAll(partlyPriced, ({ quotes }) => {
    assert.deepEqual(outranked(rankQuotes(quotes, 'cheapest')), [])
  })
})

/** What the ranking can tell two routes apart by: what the last leg delivers, the costs of all legs, the total time. */
const worth = (r: Route) => `${r.legs[r.legs.length - 1].toAmount.toString()} ${r.legs.reduce((sum, q) => sum + q.costUsd, 0).toFixed(6)} ${String(routeEta(r))}`

const partlyPricedRoute = (g: Gen): Route => ({ legs: g.list(1, 3, () => partlyPricedQuote(g)) })
const partlyPricedRoutes = (g: Gen) => g.list(0, 6, () => partlyPricedRoute(g))

await test('with only some last legs valued in USD, the route ranking does not depend on the order of the routes', async () => {
  await forAll(
    partlyPricedRoutes,
    (routes, g) => {
      assert.deepEqual(rankRoutes(g.shuffle(routes), 'cheapest').map(worth), rankRoutes(routes, 'cheapest').map(worth))
    },
  )
})

// ---- multi-leg routes ----

const pricedRoute = (g: Gen): Route => ({ legs: g.list(1, 3, () => pricedQuote(g)) })
const pricedRoutes = (g: Gen) => g.list(0, 6, () => pricedRoute(g))

await test('routes ranked cheapest: none is followed by one that leaves more money after every leg’s costs', async () => {
  await forAll(pricedRoutes, (routes) => {
    const losses = rankRoutes(routes, 'cheapest').map((r) => -(routeNetUsd(r) ?? Number.NaN))
    assert.ok(isSorted(losses), `net values out of order: ${losses.join(', ')}`)
  })
})

await test('routes ranked fastest: none is followed by one with a shorter total time', async () => {
  await forAll(pricedRoutes, (routes) => {
    const times = rankRoutes(routes, 'fastest').map(routeEta)
    assert.ok(isSorted(times), `times out of order: ${times.join(', ')}`)
  })
})

await test('every extra leg with a cost lowers what a route is worth', async () => {
  await forAll(
    (g) => ({ route: pricedRoute(g), extra: quoteOf(REQUEST, { costUsd: g.float(0.01, 5) }) }),
    ({ route, extra }) => {
      const longer: Route = { legs: [extra, ...route.legs] }
      assert.ok((routeNetUsd(longer) ?? Number.NaN) < (routeNetUsd(route) ?? Number.NaN))
    },
  )
})

// ---- the search across sources ----

const SYMBOLS = ['USDC', 'USDT', 'WETH', 'DAI', 'wBTC']

interface Source {
  name: string
  custodial: boolean
  fails: boolean
  quotes: Quote[]
}
interface SearchCase {
  sources: Source[]
  avoid: string[]
}
function searchCase(g: Gen): SearchCase {
  const source = (i: number): Source => ({
    name: `source${String(i)}`,
    custodial: g.bool(0.25),
    fails: g.bool(0.25),
    quotes: g.list(0, 3, () => ({ ...pricedQuote(g), provider: `source${String(i)}`, viaSymbols: g.subset(SYMBOLS) })),
  })
  // The avoid list is matched without regard to letter case.
  return { sources: g.list(0, 5, source), avoid: g.subset(SYMBOLS.filter((s) => s !== 'USDC')).map((s) => (g.bool() ? s.toLowerCase() : s)) }
}
const asProvider = (s: Source): BridgeProvider => ({
  name: s.name,
  traits: { nonCustodial: !s.custodial, needsApiKey: false },
  getQuotes: () => (s.fails ? Promise.reject(new Error('down')) : Promise.resolve(s.quotes)),
  buildActions: () => Promise.resolve([]),
  getStatus: () => Promise.resolve({ state: 'pending' }),
})
const search = (c: SearchCase) => {
  const settings: Settings = { ...defaultSettings, avoidTokens: c.avoid }
  return findRoutes(REQUEST, c.sources.map(asProvider), settings)
}
const avoided = (c: SearchCase, q: Quote) => q.viaSymbols.some((s) => c.avoid.some((a) => a.toLowerCase() === s.toLowerCase()))
/** What a search should return: the quotes of the working non-custodial sources that keep clear of the avoid list. */
const usable = (c: SearchCase) => c.sources.filter((s) => !s.custodial && !s.fails).flatMap((s) => s.quotes.filter((q) => !avoided(c, q)))

await test('a search never returns a quote from a source that takes custody of the funds', async () => {
  await forAll(searchCase, async (c) => {
    const custodial = new Set(c.sources.filter((s) => s.custodial).map((s) => s.name))
    const found = await search(c)
    assert.deepEqual(found.quotes.filter((q) => custodial.has(q.provider)), [])
  })
})

await test('a search never returns a route that passes through a token on the avoid list', async () => {
  await forAll(searchCase, async (c) => {
    const found = await search(c)
    assert.deepEqual(found.quotes.filter((q) => avoided(c, q)), [])
  })
})

await test('a search returns every usable quote of every working source, whatever the other sources do', async () => {
  await forAll(searchCase, async (c) => {
    const expected = usable(c)
    const found = await search(c)
    assert.deepEqual(new Set(found.quotes), new Set(expected))
    assert.equal(found.quotes.length, expected.length)
  })
})

await test('a search names every non-custodial source that failed, and only those', async () => {
  await forAll(searchCase, async (c) => {
    const expected = c.sources.filter((s) => !s.custodial && s.fails).map((s) => `${s.name}: down`)
    const found = await search(c)
    assert.deepEqual(found.errors, expected)
  })
})
