/**
 * Rules of the multi-hop route search and of the token search, checked against generated
 * bridge networks and token lists (testing/prop.ts): a route found always leads from the
 * source to the recipient with each leg funding the next, and a look-alike token never
 * outranks the real one.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { quoteOf, token } from '../../../testing/kit.ts'
import { forAll, type Gen } from '../../../testing/prop.ts'
import { defaultSettings, findPipelineRoutes, popularTokens, searchTokens, TokenIndex, type BridgeProvider, type Chain, type QuoteRequest, type RatedToken, type Route, type Token } from '../src/index.ts'

// ---- multi-hop routes --------------------------------------------------------

const SOURCE = token('src', 'SRC')
const DEST = token('dst', 'DST')
const HUBS = ['H0', 'H1', 'H2', 'H3'].map((symbol) => token(symbol.toLowerCase(), symbol))
const ALL = [SOURCE, ...HUBS, DEST]
const SENDER = '0xsender'
const RECIPIENT = '0xrecipient'
const AMOUNT = 10n ** 12n

interface Network {
  /** "FROM>TO" for every pair a bridge connects, with the thousandths of the input that arrive. */
  links: Record<string, number>
  maxHops: number
  avoid: string[]
}
function network(g: Gen): Network {
  const pairs = ALL.flatMap((from) => ALL.filter((to) => to !== from && to !== SOURCE && from !== DEST).map((to) => `${from.symbol}>${to.symbol}`))
  const links = Object.fromEntries(pairs.filter((pair) => g.bool(pair === 'SRC>DST' ? 0.15 : 0.35)).map((pair) => [pair, g.int(500, 999)]))
  return { links, maxHops: g.int(1, 4), avoid: g.bool(0.3) ? [g.pick(HUBS).symbol] : [] }
}
const bridges = (n: Network): BridgeProvider => ({
  name: 'fake',
  traits: { nonCustodial: true, needsApiKey: false },
  getQuotes: (request) => {
    const rate = n.links[`${request.from.symbol}>${request.to.symbol}`] as number | undefined
    if (rate === undefined) return Promise.resolve([])
    const toAmount = (request.amount * BigInt(rate)) / 1000n
    return Promise.resolve([quoteOf(request, { toAmount, toAmountMin: (toAmount * 99n) / 100n, viaSymbols: [request.from.symbol, request.to.symbol] })])
  },
  buildActions: () => Promise.resolve([]),
  getStatus: () => Promise.resolve({ state: 'pending' }),
})
const REQUEST: QuoteRequest = { from: SOURCE, to: DEST, amount: AMOUNT, fromAddress: SENDER, toAddress: RECIPIENT, slippage: 0.005 }

async function routesIn(n: Network): Promise<Route[]> {
  const settings = { ...defaultSettings, avoidTokens: n.avoid }
  const found = await findPipelineRoutes(REQUEST, [bridges(n)], settings, { prefer: 'cheapest', maxHops: n.maxHops, hubs: () => Promise.resolve(HUBS) })
  return found.routes
}
const stops = (route: Route) => route.legs.map((q) => q.request.to.symbol)
/** A route that stops at an avoided token, or at one token twice. */
const stopsWrongly = (n: Network, route: Route) => stops(route).some((s) => n.avoid.includes(s)) || new Set(stops(route)).size !== stops(route).length
/** Pairs of consecutive legs. */
const joints = (route: Route) => route.legs.slice(1).map((next, i) => ({ before: route.legs[i], next }))

/** Where one more leg can lead from a token, over links the settings allow. */
const nextStops = (n: Network, from: string) => ALL.map((t) => t.symbol).filter((to) => `${from}>${to}` in n.links && !n.avoid.includes(to))

/** Fewest legs from the source to the destination over links the settings allow, or none; a plain breadth-first walk. */
function shortestPath(n: Network): number | undefined {
  let reached = ['SRC']
  for (let legs = 1; legs <= ALL.length; legs++) {
    reached = [...new Set(reached.flatMap((from) => nextStops(n, from)))]
    if (reached.includes('DST')) return legs
  }
  return undefined
}

await test('routes: every route starts with the amount asked for at the source and ends at the recipient with the token asked for', async () => {
  let found = 0
  await forAll(network, async (n) => {
    for (const route of await routesIn(n)) {
      const [first, last] = [route.legs[0], route.legs[route.legs.length - 1]]
      assert.deepEqual([first.request.from, first.request.amount, first.request.fromAddress], [SOURCE, AMOUNT, SENDER])
      assert.deepEqual([last.request.to, last.request.toAddress], [DEST, RECIPIENT])
      found++
    }
  })
  assert.ok(found > 50, `only ${String(found)} routes were found`)
})

await test('routes: each leg starts from the token the leg before delivered and sends exactly its worst-case amount', async () => {
  await forAll(network, async (n) => {
    const broken = (await routesIn(n)).flatMap(joints).filter(({ before, next }) => next.request.from !== before.request.to || next.request.amount !== before.toAmountMin)
    assert.deepEqual(broken, [])
  })
})

await test('routes: funds waiting between two legs are in the sender’s own wallet, never the recipient’s', async () => {
  await forAll(network, async (n) => {
    const elsewhere = (await routesIn(n)).flatMap(joints).filter(({ before, next }) => before.request.toAddress !== SENDER || next.request.fromAddress !== SENDER)
    assert.deepEqual(elsewhere, [])
  })
})

await test('routes: no route has more legs than the hop limit', async () => {
  await forAll(network, async (n) => {
    assert.deepEqual((await routesIn(n)).filter((r) => r.legs.length > n.maxHops), [])
  })
})

await test('routes: no route stops at a token on the avoid list or at the same token twice', async () => {
  await forAll(network, async (n) => {
    const bad = (await routesIn(n)).filter((r) => stopsWrongly(n, r))
    assert.deepEqual(bad, [])
  })
})

await test('routes: with a direct connection, only direct routes are offered', async () => {
  await forAll(network, async (n) => {
    const routes = await routesIn({ ...n, links: { ...n.links, 'SRC>DST': 900 } })
    assert.deepEqual(routes.map((r) => r.legs.length), [1])
  })
})

await test('routes: a route is found exactly when the bridges connect source and destination within the hop limit, and it is a shortest one', async () => {
  await forAll(network, async (n) => {
    const shortest = shortestPath(n)
    const expected = shortest !== undefined && shortest <= n.maxHops ? shortest : undefined
    assert.equal((await routesIn(n)).at(0)?.legs.length, expected)
  })
})

// ---- token search ------------------------------------------------------------

const CHAIN: Chain = { family: 'evm', key: 'eth', id: 1, name: 'Ethereum', nativeSymbol: 'ETH', rpcUrls: [], testnet: false }
const SYMBOLS = ['USDC', 'USDC', 'USDC', 'USDCx', 'aUSDC', 'USDT', 'WETH', 'DAI', 'PEPE']
const RANK = { listed: 0, screened: 1, unknown: 2, flagged: 3 }

interface Listing {
  tokens: Token[]
  index: TokenIndex
  query: string
  limit: number
}
function listing(g: Gen): Listing {
  const tokens = g.list(0, 25, (i): Token => ({ chainKey: 'eth', address: `0x${String(i).padStart(40, '0')}`, symbol: g.pick(SYMBOLS), decimals: 6, name: g.pick(['USD Coin', 'Totally USDC', 'Wrapped Ether', 'Thing']), screening: g.pick([undefined, 'verified', 'unverified', 'flagged']) }))
  // Some tokens are on the curated list; padding entries decide whether the list counts as covering the chain.
  const curated = g.subset(tokens).map((t) => ({ chainId: 1, address: t.address, symbol: t.symbol, name: t.name ?? t.symbol }))
  const padding = g.bool() ? Array.from({ length: 12 }, (_, i) => ({ chainId: 1, address: `0xpad${String(i)}`, symbol: 'PAD', name: 'Padding' })) : []
  const index = new TokenIndex({ name: 'list', fetchedAt: '2026-01-01T00:00:00.000Z', tokens: [...curated, ...padding] })
  return { tokens, index, query: g.pick(['usdc', 'USD', 'eth', 'coin', 'a', tokens.at(0)?.address ?? 'x']), limit: g.pick([1, 5, 40]) }
}
const search = (l: Listing): RatedToken[] => searchTokens(l.tokens, l.query, CHAIN, l.index, l.limit)
const mentions = (l: Listing, t: Token) => [t.symbol, t.address, l.index.name(t, CHAIN) ?? t.name ?? ''].some((field) => field.toLowerCase().includes(l.query.toLowerCase()))

await test('token search: a token LI.FI flagged is never offered', async () => {
  await forAll(listing, (l) => {
    assert.deepEqual(search(l).filter((r) => r.token.screening === 'flagged' || r.trust === 'flagged'), [])
  })
})

await test('token search: tokens on the curated list come before screened ones, and those before unknown ones', async () => {
  await forAll(listing, (l) => {
    const ranks = search(l).map((r) => RANK[r.trust])
    assert.ok(ranks.every((rank, i) => i === 0 || ranks[i - 1] <= rank), ranks.join(' '))
  })
})

await test('token search: every result has what was typed in its symbol, name or address', async () => {
  await forAll(listing, (l) => {
    assert.deepEqual(search(l).filter((r) => !mentions(l, r.token)), [])
  })
})

await test('token search: never more results than the limit, and none twice', async () => {
  await forAll(listing, (l) => {
    const found = search(l).map((r) => r.token)
    assert.ok(found.length <= l.limit && new Set(found).size === found.length)
  })
})

await test('popular tokens: only trusted ones, one per symbol; where the curated list covers the chain, only tokens on it', async () => {
  await forAll(listing, (l) => {
    const offered = popularTokens(l.tokens, CHAIN, l.index)
    const allowed = l.index.covers(CHAIN) ? ['listed'] : ['listed', 'screened']
    const symbols = offered.map((r) => r.token.symbol.toUpperCase())
    assert.deepEqual([offered.filter((r) => !allowed.includes(r.trust)), new Set(symbols).size], [[], symbols.length])
  })
})
