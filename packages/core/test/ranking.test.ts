/** Ranking when only some quotes say what they are worth in USD (the destination token has no known price). */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { quoteOf, requestOf, token } from '../../../testing/kit.ts'
import { rankQuotes, rankRoutes, type Quote, type Route } from '../src/index.ts'

const REQUEST = requestOf(token('arb', 'USDC', 6, 1), token('bas', 'ODD', 6), 1_000_000n)
const tools = (quotes: Quote[]) => quotes.map((q) => q.tool).join(' ')
const orders = <T>([a, b, c]: [T, T, T]): T[][] => [[a, b, c], [b, c, a], [c, a, b], [c, b, a]]

await test('a quote without a USD value is valued like the others value the token, so its higher costs count against it', () => {
  // The aggregator: 1000 units worth $10, $0.50 gas: $9.50 net.
  const aggregator = quoteOf(REQUEST, { tool: 'aggregator', toAmount: 1000n, toAmountUsd: 10, costUsd: 0.5 })
  // The pool: 1010 units and no USD value. At $0.01 a unit that is $10.10, less $2 gas: $8.10 net.
  const pool = quoteOf(REQUEST, { tool: 'pool', toAmount: 1010n, costUsd: 2 })
  assert.deepEqual([tools(rankQuotes([aggregator, pool], 'cheapest')), tools(rankQuotes([pool, aggregator], 'cheapest'))], ['aggregator pool', 'aggregator pool'])
})

await test('quotes of which only some have a USD value rank the same whichever source answered first', () => {
  // C is the largest quote with a USD value: 116 units for $1. At that rate B's 100 units are $0.86. A states $2.
  const a = quoteOf(REQUEST, { tool: 'A', toAmount: 17n, toAmountUsd: 2 })
  const b = quoteOf(REQUEST, { tool: 'B', toAmount: 100n })
  const c = quoteOf(REQUEST, { tool: 'C', toAmount: 116n, toAmountUsd: 1 })
  assert.deepEqual(orders([a, b, c]).map((order) => tools(rankQuotes(order, 'cheapest'))), ['A C B', 'A C B', 'A C B', 'A C B'])
})

await test('when no quote has a USD value, the largest amount comes first', () => {
  const quotes = [5n, 9n, 7n].map((toAmount) => quoteOf(REQUEST, { tool: toAmount.toString(), toAmount, costUsd: Number(toAmount) }))
  assert.equal(tools(rankQuotes(quotes, 'cheapest')), '9 7 5')
})

await test('when no quote has a USD value and two deliver the same amount, the one with the lower costs comes first', () => {
  const dear = quoteOf(REQUEST, { tool: 'dear', toAmount: 100n, costUsd: 2 })
  const cheap = quoteOf(REQUEST, { tool: 'cheap', toAmount: 100n, costUsd: 0.5 })
  assert.deepEqual([tools(rankQuotes([dear, cheap], 'cheapest')), tools(rankQuotes([cheap, dear], 'cheapest'))], ['cheap dear', 'cheap dear'])
})

await test('a quote that states a USD value but delivers nothing does not set the token’s price', () => {
  const nothing = quoteOf(REQUEST, { tool: 'nothing', toAmount: 0n, toAmountUsd: 5 })
  const something = quoteOf(REQUEST, { tool: 'something', toAmount: 100n })
  // No usable price: both are ranked by amount.
  assert.equal(tools(rankQuotes([nothing, something], 'cheapest')), 'something nothing')
})

await test('routes whose last legs only partly have a USD value rank by net value after every leg’s costs, in any order', () => {
  const first = (costUsd: number) => quoteOf(REQUEST, { costUsd })
  // Both end with 1000 units; the token is worth $0.01 a unit by the one that says so.
  const cheapWay: Route = { legs: [first(0.2), quoteOf(REQUEST, { tool: 'cheap', toAmount: 1000n })] }
  const dearWay: Route = { legs: [first(3), quoteOf(REQUEST, { tool: 'dear', toAmount: 1000n, toAmountUsd: 10 })] }
  const lastTools = (routes: Route[]) => routes.map((r) => r.legs[1].tool).join(' ')
  assert.deepEqual([lastTools(rankRoutes([cheapWay, dearWay], 'cheapest')), lastTools(rankRoutes([dearWay, cheapWay], 'cheapest'))], ['cheap dear', 'cheap dear'])
})
