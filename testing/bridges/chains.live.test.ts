/**
 * Live check of what the app reads chains through: the default RPC endpoints of every EVM chain
 * and of Solana, the Bitcoin-family data sources and the curated token list. Part of
 * `npm run test:live`; read-only (chain id, genesis hash, the balance of a public test address).
 *
 * An endpoint that answers for another chain than the one it is listed for fails the check: the
 * app would read balances from, and send transactions to, the wrong network. So does a chain
 * none of whose endpoints answers. One dead endpoint of several is only reported, because the
 * app moves on to the next one by itself.
 *
 * Not checked: BlockCypher (Dogecoin, Dash). It is off in the app until the user allows it
 * (docs/PLAN.md, "BlockCypher is off by default"), so nothing here calls it either.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { entropyToMnemonic, mnemonicToSeedSync } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { mnemonicToAccount } from 'viem/accounts'
import { bitcoinAdapter, BUILTIN_CHAINS, lifiChains, loadTokenList, UTXO_COINS, walletAddresses, type Chain, type FetchFn } from '../../packages/core/src/index.ts'
import { memoryStore, must } from '../kit.ts'

const online: FetchFn = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(15_000) })

/** The seed phrase of sixteen zero bytes: the public BIP-39 test phrase. Its addresses are only looked up, never used. */
const PHRASE = entropyToMnemonic(new Uint8Array(16), wordlist)
const ADDRESSES = walletAddresses({ evm: mnemonicToAccount(PHRASE), seed: mnemonicToSeedSync(PHRASE) })

// ---- JSON-RPC endpoints ------------------------------------------------------

interface Probe {
  chain: string
  url: string
  /** What the endpoint answered. */
  answer?: string
  /** It speaks JSON-RPC but has no such method (LI.FI's proxy for Hyperliquid's core chain): alive, its chain cannot be confirmed. */
  wontSay?: boolean
  /** Why there was no usable answer. */
  problem?: string
}
interface RpcBody {
  result?: unknown
  error?: { message?: string }
}
function judged(chain: Chain, url: string, status: number, body: RpcBody): Probe {
  const probe = { chain: chain.name, url }
  if (typeof body.result === 'string') return { ...probe, answer: body.result }
  if (/unsupported method|method not (found|supported)/i.test(body.error?.message ?? '')) return { ...probe, wontSay: true }
  return { ...probe, problem: `answered ${String(status)} without a result` }
}

async function ask(chain: Chain, url: string, method: string): Promise<Probe> {
  try {
    const res = await online(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }) })
    return judged(chain, url, res.status, (await res.json()) as RpcBody)
  } catch (err) {
    // Unreachable, timed out or not JSON: reported with the reason, judged by the tests below.
    return { chain: chain.name, url, problem: err instanceof Error ? err.message : String(err) }
  }
}
/** Asks every endpoint of every chain, a few chains at a time. */
async function askAll(chains: Chain[], method: string): Promise<Probe[]> {
  const probes: Probe[] = []
  for (let i = 0; i < chains.length; i += 8) {
    const batch = chains.slice(i, i + 8).flatMap((chain) => chain.rpcUrls.map((url) => ask(chain, url, method)))
    probes.push(...(await Promise.all(batch)))
  }
  return probes
}
const host = (p: Probe) => `${p.chain}: ${new URL(p.url).host}`
const alive = (p: Probe) => p.answer !== undefined || p.wontSay === true
const silentChains = (all: Chain[], probes: Probe[]) => all.filter((c) => !probes.some((p) => p.chain === c.name && alive(p))).map((c) => c.name)

const chains = [...(await lifiChains(online)), ...BUILTIN_CHAINS]
const evmChains = chains.filter((c) => c.family === 'evm')
const evmProbes = await askAll(evmChains, 'eth_chainId')

await test('EVM: no default endpoint answers for another chain than the one it is listed for', () => {
  const idOf = new Map(evmChains.map((c) => [c.name, c.id]))
  const wrong = evmProbes.filter((p) => p.answer !== undefined && Number(p.answer) !== idOf.get(p.chain))
  assert.deepEqual(wrong.map((p) => `${host(p)} says chain ${String(Number(p.answer))}`), [])
})

await test('EVM: every chain has at least one default endpoint that answers', (t) => {
  const dead = evmProbes.filter((p) => !alive(p))
  t.diagnostic(`${String(evmProbes.length - dead.length)} of ${String(evmProbes.length)} endpoints of ${String(evmChains.length)} chains answered`)
  for (const p of dead) t.diagnostic(`no answer from ${host(p)} (${String(p.problem)})`)
  for (const p of evmProbes.filter((probe) => probe.wontSay)) t.diagnostic(`${host(p)} answers but does not say which chain it is`)
  assert.deepEqual(silentChains(evmChains, evmProbes), [])
})

// Solana has no chain id; a cluster is told apart by the hash of its first block.
const GENESIS: Record<string, string> = { sol: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', sold: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' }
const solanaChains = chains.filter((c) => c.family === 'solana')
const solanaProbes = await askAll(solanaChains, 'getGenesisHash')

await test('Solana: no default endpoint answers for another cluster than the one it is listed for', () => {
  const expected = new Map(solanaChains.map((c) => [c.name, GENESIS[c.key]]))
  const wrong = solanaProbes.filter((p) => p.answer !== undefined && p.answer !== expected.get(p.chain))
  assert.deepEqual(wrong.map((p) => `${host(p)} says genesis ${String(p.answer)}`), [])
})

await test('Solana: the main network and Devnet each have a default endpoint that answers', (t) => {
  for (const p of solanaProbes.filter((probe) => !alive(probe))) t.diagnostic(`no answer from ${host(p)} (${String(p.problem)})`)
  assert.deepEqual([solanaChains.map((c) => c.key).sort((a, b) => a.localeCompare(b)), silentChains(solanaChains, solanaProbes)], [['sol', 'sold'], []])
})

// ---- Bitcoin-family data sources ---------------------------------------------

/** Chains read through Esplora or the Bitcoin Cash REST gateway, by the app's own adapter. */
const UTXO_CHECKED = ['btc', 'ltc', 'btct', 'bch']
const utxoChain = (key: string) => must(chains.find((c) => c.key === key), `the chain ${key}`)

for (const key of UTXO_CHECKED) {
  await test(`${UTXO_COINS[key].name}: the default data source answers a balance lookup`, async () => {
    const chain = utxoChain(key)
    const [balance] = await bitcoinAdapter(chain, { fetch: online }).getBalances(ADDRESSES[key], [{ chainKey: key, address: 'bitcoin', symbol: chain.nativeSymbol, decimals: 8 }])
    assert.ok(balance >= 0n, `a balance of ${String(balance)}`)
  })
}

await test('Bitcoin: the fee estimate the app sends with is a number of sats per byte', async () => {
  const estimates = (await (await online(`${UTXO_COINS.btc.endpoints[0]}/fee-estimates`)).json()) as Record<string, unknown>
  const rate = estimates['3'] ?? estimates['6']
  assert.ok(typeof rate === 'number' && rate > 0 && rate < 5_000, `the estimate for 3 or 6 blocks is ${JSON.stringify(rate)}`)
})

for (const key of ['btc', 'ltc']) {
  await test(`${UTXO_COINS[key].name}: the cost of a send can be estimated`, async () => {
    const cost = await bitcoinAdapter(utxoChain(key), { fetch: online }).sendCost(ADDRESSES[key])
    assert.ok(cost > 0n, `a cost of ${String(cost)}`)
  })
}

// ---- token list --------------------------------------------------------------

await test('the curated token list downloads and holds USDC on Ethereum', async () => {
  const { list, problem } = await loadTokenList(online, memoryStore())
  const usdc = list?.tokens.find((t) => t.chainId === 1 && t.address.toLowerCase() === '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48')
  assert.deepEqual([problem, usdc?.symbol], [undefined, 'USDC'])
})
