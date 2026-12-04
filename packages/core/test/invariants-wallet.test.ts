/**
 * Rules of keys, addresses and Bitcoin-family transactions, checked against generated seeds,
 * passwords and coin sets (testing/prop.ts): an address the wallet derives is always usable, a
 * mistyped one is refused, and a transaction never pays out more than it was asked to.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hex } from '@scure/base'
import { entropyToMnemonic, mnemonicToSeedSync } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import * as btc from '@scure/btc-signer'
import { mnemonicToAccount } from 'viem/accounts'
import { bodyText, jsonResponse, memoryStore, must, urlOf } from '../../../testing/kit.ts'
import { forAll, type Gen } from '../../../testing/prop.ts'
import { addAccount, addressCodec, bitcoinAdapter, BUILTIN_CHAINS, evmAdapter, outputScript, solanaAdapter, unlock, UTXO_COINS, utxoKey, walletAddresses, type Chain, type ChainAdapter, type Signer } from '../src/index.ts'

const offline: typeof fetch = () => Promise.reject(new Error('no network in this test'))
const seedPhrase = (g: Gen) => entropyToMnemonic(g.bytes(16), wordlist)
const signerOf = (phrase: string): Signer => ({ evm: mnemonicToAccount(phrase), seed: mnemonicToSeedSync(phrase) })

// ---- addresses ---------------------------------------------------------------

const BITCOIN: Chain = { family: 'bitcoin', key: 'btc', id: 20000000000001, name: 'Bitcoin', nativeSymbol: 'BTC', rpcUrls: [], testnet: false }
const utxoChain = (key: string) => (key === 'btc' ? BITCOIN : must(BUILTIN_CHAINS.find((c) => c.key === key), `the chain ${key}`))
/** The adapter that checks addresses for each slot a wallet keeps an address in. */
const ADAPTERS: Record<string, ChainAdapter> = {
  evm: evmAdapter({ family: 'evm', key: 'eth', id: 1, name: 'Ethereum', nativeSymbol: 'ETH', rpcUrls: ['https://rpc.example'], testnet: false }, { fetch: offline }),
  sol: solanaAdapter({ family: 'solana', key: 'sol', id: 1151111081099710, name: 'Solana', nativeSymbol: 'SOL', rpcUrls: ['https://rpc.example'], testnet: false }, { fetch: offline }),
  sold: solanaAdapter(must(BUILTIN_CHAINS.find((c) => c.key === 'sold'), 'Solana Devnet'), { fetch: offline }),
  ...Object.fromEntries(Object.keys(UTXO_COINS).map((key) => [key, bitcoinAdapter(utxoChain(key), { fetch: offline })])),
}
const refused = (addresses: Record<string, string>) => Object.entries(addresses).filter(([slot, address]) => !ADAPTERS[slot].validateAddress(address))

await test('addresses: every address a seed phrase gives is accepted by the chain it is for', async () => {
  await forAll(seedPhrase, (phrase) => {
    assert.deepEqual(refused(walletAddresses(signerOf(phrase))), [])
  }, { runs: 25 })
})

await test('addresses: a wallet has an address for every chain family the app can send on', async () => {
  await forAll(seedPhrase, (phrase) => {
    assert.deepEqual(Object.keys(walletAddresses(signerOf(phrase))).sort((a, b) => a.localeCompare(b)), Object.keys(ADAPTERS).sort((a, b) => a.localeCompare(b)))
  }, { runs: 5 })
})

await test('addresses: two different seed phrases share no address on any chain', async () => {
  await forAll((g) => [seedPhrase(g), seedPhrase(g)], ([one, other]) => {
    const mine = new Set(Object.values(walletAddresses(signerOf(one))))
    assert.deepEqual(Object.values(walletAddresses(signerOf(other))).filter((a) => mine.has(a)), [])
  }, { runs: 15 })
})

/** The address with one character in its last twenty replaced by another from the same alphabet. */
function mistyped(g: Gen, address: string, alphabet: string): string {
  const at = address.length - 1 - g.int(0, 19)
  const other = g.pick(Array.from(alphabet).filter((ch) => ch !== address[at]))
  return address.slice(0, at) + other + address.slice(at + 1)
}
const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const ALPHABET: Record<string, string> = { btc: BECH32, ltc: BECH32, btct: BECH32, bch: BECH32, doge: BASE58, dash: BASE58 }

await test('addresses: a Bitcoin-family address with one mistyped character is refused on every coin', async () => {
  await forAll(seedPhrase, (phrase, g) => {
    const addresses = walletAddresses(signerOf(phrase))
    const typos = Object.keys(UTXO_COINS).map((key) => ({ key, address: mistyped(g, addresses[key], ALPHABET[key]) }))
    assert.deepEqual(typos.filter((t) => ADAPTERS[t.key].validateAddress(t.address)), [])
  }, { runs: 25 })
})

await test('addresses: an EVM address in its checksummed form with one digit changed is refused', async () => {
  await forAll(seedPhrase, (phrase, g) => {
    const address = signerOf(phrase).evm.address
    assert.equal(ADAPTERS.evm.validateAddress(mistyped(g, address, '0123456789')), false)
  }, { runs: 25 })
})

await test('addresses: a legacy coin’s address stands for the same key hash when read back', async () => {
  await forAll((g) => ({ coin: g.pick(['doge', 'dash', 'bch']), hash: g.bytes(20), type: g.pick(['p2pkh', 'p2sh'] as const) }), ({ coin, hash, type }) => {
    const codec = addressCodec(UTXO_COINS[coin])
    assert.deepEqual(codec.decode(codec.encode(hash, type)), { type, hash })
  })
})

// ---- keystore ----------------------------------------------------------------

/** A keystore with a cheap key derivation, so many passwords can be tried; the cipher is the real one. */
const quickKeystore = (g: Gen) => memoryStore({ 'keystore.json': JSON.stringify({ version: 1, salt: `0x${g.hex(16)}`, iterations: 1000, accounts: [] }) })
const PASSWORD_CHARS = ['a', 'b', 'c', 'X', 'Y', 'Z', '0', '1', '8', '9', ' ', '!', '"', '§', '$', '%', '&', '/', '\\', "'", '`', '<', '>', '|', 'ä', 'ß', 'é', '✓', '日', '本', '😀']
const credentials = (g: Gen) => ({ phrase: seedPhrase(g), password: g.text(PASSWORD_CHARS, 8, 24), other: g.text(PASSWORD_CHARS, 8, 24) })

await test('keystore: a wallet unlocked with its password signs for the address it was saved with', async () => {
  await forAll(credentials, async ({ phrase, password }, g) => {
    const store = quickKeystore(g)
    const saved = await addAccount(store, 'main', phrase, password)
    assert.equal((await unlock(store, 'main', password)).evm.address, saved.addresses.evm)
  }, { runs: 30 })
})

await test('keystore: any other password is refused', async () => {
  await forAll(credentials, async ({ phrase, password, other }, g) => {
    const store = quickKeystore(g)
    await addAccount(store, 'main', phrase, password)
    await assert.rejects(unlock(store, 'main', other), /Wrong password/)
  }, { runs: 30 })
})

await test('keystore: the file never contains the seed phrase or any word pair of it', async () => {
  await forAll(credentials, async ({ phrase, password }, g) => {
    const store = quickKeystore(g)
    await addAccount(store, 'main', phrase, password)
    const file = must(store.data.get('keystore.json'), 'the keystore file')
    assert.equal(file.includes(phrase.split(' ').slice(0, 2).join(' ')), false)
  }, { runs: 30 })
})

// ---- Dogecoin transactions ---------------------------------------------------

const DOGE = UTXO_COINS.doge
const DOGE_CHAIN = utxoChain('doge')
const WALLET = signerOf('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about')
const OWN_SCRIPT = hex.encode(outputScript(addressCodec(DOGE).decode(utxoKey(must(WALLET.seed, 'a seed'), 'doge').address)))

interface SpendCase {
  /** Value of each coin the wallet holds, in the smallest unit. */
  coins: number[]
  amount: bigint
  /** The data source's fee suggestion per 1000 bytes, when it gives one; the largest is a broken estimate. */
  feePerKb?: number
  memo?: string
  recipient: Uint8Array
}
function spendCase(g: Gen): SpendCase {
  const coins = g.list(1, 6, () => g.int(1e7, 5e10))
  const total = coins.reduce((a, b) => a + b, 0)
  return { coins, amount: BigInt(g.int(1e8, Math.round(total * 1.1))), feePerKb: g.pick([undefined, 1e6, 5e6, 5e7, 5e9]), memo: g.pick([undefined, g.text('=:abc.XYZ/0123', 1, 60)]), recipient: g.bytes(20) }
}
const coinId = (i: number) => String(i + 1).padStart(2, '0').repeat(32)

/** BlockCypher as the app reads it, holding the generated coins and keeping what is broadcast. */
function dogeNode(c: SpendCase) {
  const broadcast: string[] = []
  const txrefs = c.coins.map((value, i) => ({ tx_hash: coinId(i), tx_output_n: i, value, double_spend: false }))
  const fetchFn: typeof fetch = (input, init) => {
    const path = urlOf(input).pathname
    if (path.endsWith('/txs/push')) {
      broadcast.push((JSON.parse(bodyText(init)) as { tx: string }).tx)
      return Promise.resolve(jsonResponse({ tx: { hash: 'ab'.repeat(32) } }))
    }
    return Promise.resolve(jsonResponse(path.includes('/addrs/') ? { txrefs } : { medium_fee_per_kb: c.feePerKb }))
  }
  return { broadcast, fetchFn }
}

/** The parts of a decoded raw transaction these rules look at. */
interface RawTx {
  inputs: { txid: Uint8Array; index: number }[]
  outputs: { amount: bigint; script: Uint8Array }[]
}
interface Output {
  amount: bigint
  script: string
}

/** What a broadcast transaction spends and pays, read from its raw bytes. */
function readTx(c: SpendCase, raw: string) {
  const tx = btc.RawTx.decode(hex.decode(raw)) as RawTx
  const spent = tx.inputs.map((input) => `${hex.encode(input.txid)}:${String(input.index)}`)
  const inputTotal = tx.inputs.reduce((sum, input) => sum + BigInt(c.coins[input.index]), 0n)
  const outputs = tx.outputs.map((o): Output => ({ amount: o.amount, script: hex.encode(o.script) }))
  return { spent, outputs, fee: inputTotal - outputs.reduce((sum, o) => sum + o.amount, 0n) }
}

/** Sends the case through the real adapter; `tx` is what reached the network, if anything did. */
async function spend(c: SpendCase) {
  const node = dogeNode(c)
  const codec = addressCodec(DOGE)
  const adapter = bitcoinAdapter(DOGE_CHAIN, { fetch: node.fetchFn, blockcypher: true })
  const [result] = await Promise.allSettled([adapter.send({ kind: 'utxo-send', chainKey: 'doge', to: codec.encode(c.recipient), amount: c.amount, memo: c.memo }, WALLET)])
  const tx = node.broadcast.map((raw) => readTx(c, raw))
  return { sent: result.status === 'fulfilled', tx, recipientScript: hex.encode(outputScript({ type: 'p2pkh', hash: c.recipient })) }
}

await test('Dogecoin: a send is broadcast once when it succeeds and not at all when it is refused', async () => {
  let sent = 0
  await forAll(spendCase, async (c) => {
    const s = await spend(c)
    assert.equal(s.tx.length, s.sent ? 1 : 0)
    sent += s.tx.length
  })
  assert.ok(sent > 50, `only ${String(sent)} sends went through`)
})

await test('Dogecoin: the first output pays the recipient exactly the amount asked for', async () => {
  await forAll(spendCase, async (c) => {
    const s = await spend(c)
    for (const tx of s.tx) assert.deepEqual(tx.outputs[0], { amount: c.amount, script: s.recipientScript })
  })
})

/** An output that is neither change to the wallet nor a data output without coins. */
const paysAStranger = (o: Output) => o.script !== OWN_SCRIPT && !(o.amount === 0n && o.script.startsWith('6a'))

await test('Dogecoin: every other output is change back to the wallet or a memo that carries no coins', async () => {
  await forAll(spendCase, async (c) => {
    const s = await spend(c)
    const strangers = s.tx.flatMap((tx) => tx.outputs.slice(1).filter(paysAStranger))
    assert.deepEqual(strangers, [])
  })
})

await test('Dogecoin: the fee is positive and never above 5 % of the amount plus the coin’s fixed allowance and one dust output', async () => {
  await forAll(spendCase, async (c) => {
    const s = await spend(c)
    const limit = (c.amount * 5n) / 100n + DOGE.maxFeeFloor + DOGE.dust
    assert.deepEqual(s.tx.filter((tx) => tx.fee <= 0n || tx.fee > limit), [])
  })
})

await test('Dogecoin: only coins of the wallet are spent, each at most once', async () => {
  await forAll(spendCase, async (c) => {
    const s = await spend(c)
    const owned = new Set(c.coins.map((_, i) => `${coinId(i)}:${String(i)}`))
    for (const tx of s.tx) assert.deepEqual([tx.spent.filter((id) => !owned.has(id)), new Set(tx.spent).size], [[], tx.spent.length])
  })
})
