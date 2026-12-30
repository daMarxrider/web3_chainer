/**
 * What the bridge checks do: the app's own provider code asks each service for what a real
 * transfer needs (chains, tokens, a quote, the transaction for it, the status of a transfer),
 * with read-only requests. Nothing is signed and nothing is sent to a chain.
 *
 * The same steps run against the real services (live check) and against the snapshot of their
 * last answers (offline test), so both look at the same requests.
 */
import assert from 'node:assert/strict'
import { entropyToMnemonic, mnemonicToSeedSync } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { mnemonicToAccount } from 'viem/accounts'
import { cctpProvider, defaultSettings, lifiChains, lifiProvider, lifiToken, lifiTokens, MAYA, THORCHAIN, thorProvider, walletAddresses, type Action, type Chain, type EvmTxAction, type FetchFn, type Quote, type QuoteRequest, type ThorConfig, type Token } from '../../packages/core/src/index.ts'
import { must, PRICED_GAS, withGasNode, ZERO_ADDRESS } from '../kit.ts'
import type { Service } from './contracts.ts'

/** The service understood the request but is not trading right now: reported, not a failed check. */
export class Halted extends Error {}

export interface Step {
  service: Service
  name: string
  run: () => Promise<void>
}

/** First account of the well-known "test test ... junk" development seed: public, owned by nobody. */
const SENDER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
/** Where quotes from Solana and Bitcoin start: the addresses of the public BIP-39 test phrase (sixteen zero bytes). */
const TEST_PHRASE = entropyToMnemonic(new Uint8Array(16), wordlist)
const TEST_WALLET = walletAddresses({ evm: mnemonicToAccount(TEST_PHRASE), seed: mnemonicToSeedSync(TEST_PHRASE) })
/** The example address of the Bech32 specification (BIP 173). */
const BTC_RECIPIENT = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
/** A transaction no chain has. */
const UNKNOWN_TX = `0x${'12'.repeat(32)}`
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const USDC_25 = 25_000_000n

function evmTx(action: Action | undefined): EvmTxAction {
  if (action?.kind !== 'evm-tx') throw new Error(`Expected an EVM transaction, got ${String(action?.kind)}`)
  return action
}
const isHex = (value: string) => /^0x[0-9a-fA-F]*$/.test(value)
function assertSaneQuote(quote: Quote): void {
  assert.ok(quote.toAmount > 0n, `${quote.provider}/${quote.tool} quotes nothing`)
  assert.ok(quote.toAmountMin <= quote.toAmount, `${quote.provider}/${quote.tool}: worst case above the expected amount`)
}

// ---- LI.FI -------------------------------------------------------------------

function lifiSteps(fetchFn: FetchFn): Step[] {
  let chains: Chain[] | undefined
  let quotes: Quote[] | undefined
  const chain = (key: string) => must(must(chains, 'the chain list (an earlier step failed)').find((c) => c.key === key), `the chain "${key}" in LI.FI's list`)
  const provider = () => lifiProvider(fetchFn, must(chains, 'the chain list (an earlier step failed)'), defaultSettings)
  const firstQuote = () => must(must(quotes, 'a route search (an earlier step failed)')[0], 'a quote')
  const step = (name: string, run: () => Promise<void>): Step => ({ service: 'LI.FI', name, run })
  return [
    step('lists Ethereum, Arbitrum, Base, Bitcoin and Solana', async () => {
      chains = await lifiChains(fetchFn)
      assert.deepEqual(['eth', 'arb', 'bas', 'btc', 'sol'].map((key) => chain(key).family), ['evm', 'evm', 'evm', 'bitcoin', 'solana'])
    }),
    step('finds USDC on Base by its symbol', async () => {
      const usdc = await lifiToken(fetchFn, chain('bas'), 'USDC')
      assert.deepEqual([usdc.address.toLowerCase(), usdc.decimals], [BASE_USDC.toLowerCase(), 6])
    }),
    step('lists the tokens of Base, USDC among them', async () => {
      const tokens = await lifiTokens(fetchFn, chain('bas'))
      assert.ok(tokens.some((t) => t.address.toLowerCase() === BASE_USDC.toLowerCase()), `USDC is not among the ${String(tokens.length)} tokens listed`)
    }),
    step('quotes 25 USDC from Base to Arbitrum', async () => {
      const [from, to] = await Promise.all([lifiToken(fetchFn, chain('bas'), 'USDC'), lifiToken(fetchFn, chain('arb'), 'USDC')])
      quotes = await provider().getQuotes({ from, to, amount: USDC_25, fromAddress: SENDER, toAddress: SENDER, slippage: 0.005 }, 'cheapest')
      assert.ok(quotes.length > 0, 'no route offered')
      quotes.forEach(assertSaneQuote)
    }),
    step('quotes 0.5 SOL from Solana to USDC on Arbitrum', async () => {
      const [from, to] = await Promise.all([lifiToken(fetchFn, chain('sol'), 'SOL'), lifiToken(fetchFn, chain('arb'), 'USDC')])
      const found = await provider().getQuotes({ from, to, amount: 500_000_000n, fromAddress: TEST_WALLET.sol, toAddress: SENDER, slippage: 0.005 }, 'cheapest')
      assert.ok(found.length > 0, 'no route offered')
      found.forEach(assertSaneQuote)
    }),
    step('quotes 0.01 BTC from Bitcoin to ETH on Ethereum', async () => {
      const [from, to] = await Promise.all([lifiToken(fetchFn, chain('btc'), 'BTC'), lifiToken(fetchFn, chain('eth'), 'ETH')])
      const found = await provider().getQuotes({ from, to, amount: 1_000_000n, fromAddress: TEST_WALLET.btc, toAddress: SENDER, slippage: 0.005 }, 'cheapest')
      assert.ok(found.length > 0, 'no route offered')
      found.forEach(assertSaneQuote)
    }),
    step('builds the transaction for the first Base to Arbitrum route', async () => {
      const tx = evmTx((await provider().buildActions(firstQuote()))[0])
      assert.ok(isHex(tx.to) && isHex(tx.data) && tx.data.length > 10, 'not a contract call')
      assert.equal(tx.approval?.amount, USDC_25)
    }),
    step('reports a transfer it does not know as pending', async () => {
      assert.equal((await provider().getStatus(UNKNOWN_TX, firstQuote().statusRef)).state, 'pending')
    }),
  ]
}

// ---- Circle CCTP -------------------------------------------------------------

const evm = (key: string, id: number, testnet: boolean): Chain => ({ family: 'evm', key, id, name: key, nativeSymbol: 'ETH', rpcUrls: [], testnet })
// A stand-in gas node: the gas estimate of a quote is not the subject here, Circle's API is.
const CCTP_CHAINS = [evm('bas', 8453, false), evm('arb', 42161, false), evm('bast', 84532, true), evm('arbt', 421614, true)].map((c) => ({ ...c, ...PRICED_GAS }))
const usdc = (chainKey: string, address: string): Token => ({ chainKey, address, symbol: 'USDC', decimals: 6 })
const CCTP_MAINNET: QuoteRequest = { from: usdc('bas', BASE_USDC), to: usdc('arb', '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'), amount: USDC_25, fromAddress: SENDER, toAddress: SENDER, slippage: 0 }
const CCTP_TESTNET: QuoteRequest = { ...CCTP_MAINNET, from: usdc('bast', '0x036CbD53842c5426634e7929541eC2318f3dCF7e'), to: usdc('arbt', '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d') }

function cctpSteps(fetchFn: FetchFn): Step[] {
  const provider = cctpProvider(withGasNode(fetchFn), CCTP_CHAINS)
  const step = (name: string, run: () => Promise<void>): Step => ({ service: 'Circle CCTP', name, run })
  const quotesBoth = (network: string, request: QuoteRequest) =>
    step(`quotes a fast and a standard transfer of 25 USDC (${network})`, async () => {
      const quotes = await provider.getQuotes(request, 'cheapest')
      assert.deepEqual(quotes.map((q) => q.tool).sort((a, b) => a.localeCompare(b)), ['cctp-fast', 'cctp-standard'])
      quotes.forEach(assertSaneQuote)
    })
  const waits = (network: string, testnet: 0 | 1) =>
    step(`reports a burn it has not seen as waiting (${network})`, async () => {
      // "Could not reach Circle" would mean the status request itself was refused.
      assert.deepEqual(await provider.getStatus(UNKNOWN_TX, { srcDomain: 6, testnet }), { state: 'pending', detail: 'Waiting for Circle to see the burn' })
    })
  return [quotesBoth('main networks', CCTP_MAINNET), quotesBoth('test networks', CCTP_TESTNET), waits('main networks', 0), waits('test networks', 1)]
}

// ---- THORChain and Maya ------------------------------------------------------

const NODE_CHAINS: Chain[] = [
  { ...evm('eth', 1, false), nativePriceUsd: 2000 },
  { family: 'bitcoin', key: 'btc', id: 20000000000001, name: 'Bitcoin', nativeSymbol: 'BTC', rpcUrls: [], testnet: false },
]
const TENTH_ETH = 10n ** 17n
const ETH_TO_BTC: QuoteRequest = {
  from: { chainKey: 'eth', address: ZERO_ADDRESS, symbol: 'ETH', decimals: 18 },
  to: { chainKey: 'btc', address: 'bitcoin', symbol: 'BTC', decimals: 8 },
  amount: TENTH_ETH,
  fromAddress: SENDER,
  toAddress: BTC_RECIPIENT,
  slippage: 0.01,
}
const SERVICE: Record<ThorConfig['name'], Service> = { thorchain: 'THORChain', maya: 'Maya' }

/** The provider's own words for a chain the network has halted or a swap it has paused (thorlike.ts). */
function haltedOr(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err)
  return /has paused|lists no vault/.test(message) ? new Halted(message) : new Error(message)
}

function nodeSteps(fetchFn: FetchFn, config: ThorConfig): Step[] {
  const provider = thorProvider(fetchFn, config, NODE_CHAINS)
  let quote: Quote | undefined
  const step = (name: string, run: () => Promise<void>): Step => ({ service: SERVICE[config.name], name, run })
  return [
    step('quotes 0.1 ETH to BTC from its pools', async () => {
      const quotes = await provider.getQuotes(ETH_TO_BTC, 'cheapest').catch((err: unknown) => Promise.reject(haltedOr(err)))
      quote = must(quotes[0], 'a quote for ETH to BTC')
      assertSaneQuote(quote)
    }),
    step('builds the deposit to its vault, with the payout address and the minimum payout in the memo', async () => {
      if (!quote) throw new Halted('no quote to build from (see the quote step)')
      const tx = evmTx((await provider.buildActions(quote))[0])
      assert.equal(tx.value, TENTH_ETH)
      // "=:asset:payout address:minimum"; Maya adds the refund address after the payout address.
      assert.match(Buffer.from(tx.data.slice(2), 'hex').toString(), new RegExp(`^=:[^:]+:${BTC_RECIPIENT}(/[^:]+)?:\\d+$`))
    }),
    step('reports a deposit it has not seen as waiting', async () => {
      // "Could not reach" would mean the status request itself was refused.
      assert.deepEqual(await provider.getStatus(UNKNOWN_TX, { toDecimals: 8 }), { state: 'pending', detail: 'Waiting for the network to see the deposit' })
    }),
  ]
}

/**
 * Runs one step inside a test. A service that is not trading right now is a skipped test with
 * the reason, not a failed one; anything else that goes wrong fails the test.
 */
export async function runStep(step: Step, t: { skip: (message: string) => void }): Promise<'ok' | 'halted'> {
  try {
    await step.run()
    return 'ok'
  } catch (err) {
    if (!(err instanceof Halted)) throw err
    t.skip(`${step.service} is not trading right now: ${err.message}`)
    return 'halted'
  }
}

/** Every step of every service, in the order they must run (later steps of a service use what earlier ones found). */
export const bridgeSteps = (fetchFn: FetchFn): Step[] => [...lifiSteps(fetchFn), ...cctpSteps(fetchFn), ...nodeSteps(fetchFn, THORCHAIN), ...nodeSteps(fetchFn, MAYA)]
