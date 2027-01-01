/**
 * The format of every request the app sends to a bridge service, and the fields of each answer
 * the app reads: one contract per endpoint.
 *
 * Two tests share them. The live check (testing/bridges/live.test.ts, `npm run test:live`)
 * sends the app's own requests to the real services and fails when one is no longer accepted
 * or an answer lost a field. The offline test (packages/core/test/bridge-contracts.test.ts,
 * part of `npm test`) holds every request the app builds against the same contracts, so a
 * change to a request cannot pass unnoticed between two live runs.
 *
 * When a service changes its API: fix the provider, update the contract here, then record a
 * new snapshot with `npm run test:live:record`.
 */
import { digits, exactly, fields, flag, list, matching, number, opt, record, text, type Rule } from './shape.ts'

export type Service = 'LI.FI' | 'Circle CCTP' | 'THORChain' | 'Maya'

/** One request and its answer, as seen at the app's fetch boundary. */
export interface Exchange {
  method: string
  url: string
  /** The JSON body sent, if any. */
  body?: unknown
  status: number
  /** The answer, parsed when it is JSON, else its text. */
  answer: unknown
}

export interface Endpoint {
  service: Service
  name: string
  method: 'GET' | 'POST'
  host: string
  path: RegExp
  /** Every query parameter allowed; one that is not `opt` must be there. */
  query: Record<string, Rule>
  body?: Rule
  /** Per status that means "understood": what the answer must contain for the app to read it. */
  answers: Record<number, Rule>
  /** What of an answer is kept in the snapshot (lists of thousands are cut down to what the checks use). */
  keep?: (answer: unknown) => unknown
}

// ---- LI.FI -------------------------------------------------------------------

const lifiToken = fields({ address: text, chainId: number, symbol: text, decimals: number, priceUSD: opt(text), name: opt(text), verificationStatus: opt(text) })
const cost = fields({ amountUSD: opt(text), included: opt(flag) })
const lifiStep = fields({
  tool: text,
  action: fields({ fromToken: lifiToken, toToken: lifiToken, fromChainId: number, toChainId: number, fromAmount: digits, fromAddress: text, toAddress: text }),
  estimate: fields({ approvalAddress: text, toAmount: digits, toAmountMin: digits, toAmountUSD: opt(text), executionDuration: number, feeCosts: opt(list(cost)), gasCosts: opt(list(cost)) }),
  includedSteps: opt(list(fields({ action: fields({ fromToken: lifiToken, toToken: lifiToken }) }))),
})
const lifiChain = fields({ chainType: text, key: text, id: number, name: text, mainnet: flag, multicallAddress: opt(text), diamondAddress: opt(text), nativeToken: lifiToken, metamask: fields({ rpcUrls: list(text) }) })
const lifiError = fields({ message: text })
const chainId = matching(/^\d+$/, 'a chain id')

const SNAPSHOT_CHAINS = ['eth', 'arb', 'bas', 'btc', 'sol']
const first = (count: number) => (items: unknown) => (Array.isArray(items) ? items.slice(0, count) : items)
/** Of a token list of thousands, the handful everyone knows. */
const SNAPSHOT_TOKENS = ['ETH', 'WETH', 'USDC', 'USDT', 'DAI']
const wellKnown = (tokens: unknown) => (tokens as { symbol: string }[]).filter((t) => SNAPSHOT_TOKENS.includes(t.symbol))
const mapValues = (value: unknown, change: (item: unknown) => unknown) => Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, change(item)]))

const LIFI: Endpoint[] = [
  {
    service: 'LI.FI',
    name: 'chain list',
    method: 'GET',
    host: 'li.quest',
    path: /^\/v1\/chains$/,
    query: { chainTypes: matching(/^[A-Z]+(,[A-Z]+)*$/, 'chain types separated by commas') },
    answers: { 200: fields({ chains: list(lifiChain) }) },
    keep: (answer) => ({ chains: (answer as { chains: { key: string }[] }).chains.filter((c) => SNAPSHOT_CHAINS.includes(c.key)) }),
  },
  {
    service: 'LI.FI',
    name: 'token lookup',
    method: 'GET',
    host: 'li.quest',
    path: /^\/v1\/token$/,
    query: { chain: chainId, token: matching(/^\S+$/, 'a symbol or address') },
    answers: { 200: lifiToken, 404: lifiError },
  },
  {
    service: 'LI.FI',
    name: 'token list',
    method: 'GET',
    host: 'li.quest',
    path: /^\/v1\/tokens$/,
    query: { chains: chainId },
    answers: { 200: fields({ tokens: record(list(lifiToken)) }) },
    keep: (answer) => ({ tokens: mapValues((answer as { tokens: unknown }).tokens, wellKnown) }),
  },
  {
    service: 'LI.FI',
    name: 'route search',
    method: 'POST',
    host: 'li.quest',
    path: /^\/v1\/advanced\/routes$/,
    query: {},
    body: fields(
      {
        fromChainId: number,
        toChainId: number,
        fromTokenAddress: text,
        toTokenAddress: text,
        fromAmount: digits,
        fromAddress: text,
        toAddress: text,
        options: fields(
          { slippage: number, order: matching(/^(CHEAPEST|FASTEST)$/, 'CHEAPEST or FASTEST'), allowSwitchChain: exactly(false), bridges: fields({ allow: opt(list(text)), deny: opt(list(text)) }, true) },
          true,
        ),
      },
      true,
    ),
    answers: { 200: fields({ routes: list(fields({ steps: list(lifiStep) })) }) },
    keep: (answer) => ({ routes: first(1)((answer as { routes: unknown }).routes) }),
  },
  {
    service: 'LI.FI',
    name: 'transaction for a route',
    method: 'POST',
    host: 'li.quest',
    path: /^\/v1\/advanced\/stepTransaction$/,
    query: {},
    // The step LI.FI offered, sent back as it came.
    body: lifiStep,
    answers: { 200: fields({ transactionRequest: fields({ from: opt(text), chainId: opt(number), to: opt(text), data: text, value: opt(text), gasLimit: opt(text) }) }) },
  },
  {
    service: 'LI.FI',
    name: 'transfer status',
    method: 'GET',
    host: 'li.quest',
    path: /^\/v1\/status$/,
    query: { txHash: matching(/^\S+$/, 'a transaction id'), fromChain: chainId, toChain: chainId, bridge: opt(text) },
    answers: {
      200: fields({ status: matching(/^(NOT_FOUND|INVALID|PENDING|DONE|FAILED)$/, 'a status the app knows'), substatus: opt(text), receiving: opt(fields({ amount: opt(digits), txHash: opt(text) })) }),
      // A transaction LI.FI has not seen (yet).
      404: lifiError,
    },
  },
]

// ---- Circle CCTP -------------------------------------------------------------

const feeLevel = fields({ finalityThreshold: number, minimumFee: number, forwardFee: fields({ low: number, med: number, high: number }) })
const circle = (host: string): Endpoint[] => [
  {
    service: 'Circle CCTP',
    name: 'burn fees',
    method: 'GET',
    host,
    path: /^\/v2\/burn\/USDC\/fees\/\d+\/\d+$/,
    query: { forward: exactly('true'), includeRecipientSetup: opt(exactly('true')) },
    answers: { 200: list(feeLevel) },
  },
  {
    service: 'Circle CCTP',
    name: 'burn status',
    method: 'GET',
    host,
    path: /^\/v2\/messages\/\d+$/,
    query: { transactionHash: matching(/^(0x[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{64,88})$/, 'a transaction hash') },
    answers: {
      200: fields({ messages: opt(list(fields({ status: opt(text), forwardState: opt(text), forwardTxHash: opt(text), destinationMintTxHash: opt(text), decodedMessage: opt(fields({ destinationDomain: opt(text) })) }))) }),
      // A burn Circle has not seen (yet).
      404: fields({}),
    },
  },
]

// ---- THORChain and Maya (one node API) ---------------------------------------

const asset = matching(/^[A-Z]+\.[A-Z0-9.\-/]+$/i, 'an asset like ETH.ETH')
const POOLS_KEPT = ['ETH.ETH', 'BTC.BTC']
const VAULTS_KEPT = ['ETH', 'BTC']
const only = (key: string, wanted: string[]) => (answer: unknown) => (answer as Record<string, string>[]).filter((item) => wanted.includes(item[key]))
const stage = opt(fields({ completed: flag }))

const node = (service: Service, host: string, root: string): Endpoint[] => [
  {
    service,
    name: 'pools',
    method: 'GET',
    host,
    path: new RegExp(`^${root}/pools$`),
    query: {},
    // THORChain states a price; for Maya it is worked out from both sides of the pool.
    answers: { 200: list(fields({ asset, status: text, ...(service === 'THORChain' ? { asset_tor_price: digits } : { balance_cacao: digits, balance_asset: digits }) })) },
    keep: only('asset', POOLS_KEPT),
  },
  {
    service,
    name: 'swap quote',
    method: 'GET',
    host,
    path: new RegExp(`^${root}/quote/swap$`),
    query: { from_asset: asset, to_asset: asset, amount: digits, destination: matching(/^[^\s:]+$/, 'an address without a prefix'), refund_address: opt(text) },
    answers: {
      200: fields({ inbound_address: opt(text), router: opt(text), expiry: number, memo: text, expected_amount_out: digits, recommended_min_amount_in: opt(digits), recommended_gas_rate: digits, gas_rate_units: text, fees: fields({ total: digits, slippage_bps: opt(number) }) }),
      // The request was understood, but the network has stopped trading for now.
      400: fields({ message: matching(/halted|paused/i, 'a trading halt') }),
    },
  },
  {
    service,
    name: 'deposit addresses',
    method: 'GET',
    host,
    path: new RegExp(`^${root}/inbound_addresses$`),
    query: {},
    answers: { 200: list(fields({ chain: text, address: text, halted: flag, router: opt(text), chain_trading_paused: opt(flag), global_trading_paused: opt(flag) })) },
    keep: only('chain', VAULTS_KEPT),
  },
  {
    service,
    name: 'swap status',
    method: 'GET',
    host,
    path: new RegExp(`^${root}/tx/status/[0-9A-F]{64}$`),
    query: {},
    answers: {
      200: fields({ stages: fields({ inbound_observed: stage, inbound_finalised: stage, swap_finalised: stage, outbound_signed: stage }) }),
      404: fields({}),
    },
  },
]

export const ENDPOINTS: Endpoint[] = [
  ...LIFI,
  ...circle('iris-api.circle.com'),
  ...circle('iris-api-sandbox.circle.com'),
  ...node('THORChain', 'gateway.liquify.com', '/chain/thorchain_api/thorchain'),
  ...node('Maya', 'mayanode.mayachain.info', '/mayachain'),
]

// ---- checking ----------------------------------------------------------------

type Sent = Pick<Exchange, 'method' | 'url' | 'body'>

export function endpointOf(sent: Sent): Endpoint | undefined {
  const url = new URL(sent.url)
  return ENDPOINTS.find((e) => e.method === sent.method && e.host === url.host && e.path.test(url.pathname))
}
export const label = (e: Endpoint) => `${e.service} ${e.name}`

function queryProblems(endpoint: Endpoint, url: URL): string[] {
  const given = Object.fromEntries(url.searchParams)
  const repeated = [...url.searchParams.keys()].filter((key, i, keys) => keys.indexOf(key) !== i)
  return [...fields(endpoint.query, true)(given, 'query'), ...repeated.map((key) => `query.${key} is given more than once`)]
}

/** What is wrong with the format of a request the app sent; an empty list when it is as agreed. */
export function requestProblems(sent: Sent): string[] {
  const endpoint = endpointOf(sent)
  if (!endpoint) return [`${sent.method} ${sent.url}: no contract covers this request`]
  const body = endpoint.body ? endpoint.body(sent.body, 'body') : []
  return [...queryProblems(endpoint, new URL(sent.url)), ...body].map((problem) => `${label(endpoint)}: ${problem}`)
}

/** What the app would miss in an answer; an empty list when everything it reads is there. */
export function answerProblems(exchange: Exchange): string[] {
  const endpoint = endpointOf(exchange)
  if (!endpoint) return []
  const rule = endpoint.answers[exchange.status] as Rule | undefined
  if (!rule) return [`${label(endpoint)}: answered ${String(exchange.status)}: ${JSON.stringify(exchange.answer).slice(0, 300)}`]
  return rule(exchange.answer, 'answer').map((problem) => `${label(endpoint)}: ${problem}`)
}
