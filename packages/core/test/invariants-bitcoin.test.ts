/**
 * Rules of Bitcoin (SegWit) transactions, checked against generated coin sets and prepared
 * transactions (testing/prop.ts): a send pays the recipient exactly and returns the rest, and
 * a transaction prepared by a route source is only signed when it does what the route said.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hex } from '@scure/base'
import { entropyToMnemonic, mnemonicToSeedSync } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import * as btc from '@scure/btc-signer'
import { mnemonicToAccount } from 'viem/accounts'
import { bodyText, jsonResponse, must, urlOf } from '../../../testing/kit.ts'
import { forAll, type Gen } from '../../../testing/prop.ts'
import { decodeTx, isMemo, totalOut, type DecodedTx, type TxOutput } from '../../../testing/utxo.ts'
import { bitcoinAdapter, BUILTIN_CHAINS, UTXO_COINS, utxoKey, type Action, type Signer } from '../src/index.ts'

/** The seed phrase of sixteen zero bytes: the public BIP-39 test phrase, owned by nobody. */
const PHRASE = entropyToMnemonic(new Uint8Array(16), wordlist)
const WALLET: Signer = { evm: mnemonicToAccount(PHRASE), seed: mnemonicToSeedSync(PHRASE) }
const CHAIN = must(BUILTIN_CHAINS.find((c) => c.key === 'btct'), 'Bitcoin Testnet4')
const NET = UTXO_COINS.btct.network
const ME = utxoKey(must(WALLET.seed, 'a seed'), 'btct').address
const address = btc.Address(NET)
const scriptOf = (addr: string) => btc.OutScript.encode(address.decode(addr))
const witnessAddress = (hash: Uint8Array) => address.encode({ type: 'wpkh', hash })
const OWN = hex.encode(scriptOf(ME))
const coinId = (i: number) => String(i + 1).padStart(2, '0').repeat(32)
/** 5 % of the amount plus 5 000 sats: the most a transaction may pay in fees. */
const feeLimit = (amount: bigint) => (amount * 5n) / 100n + 5_000n

/** An Esplora node holding the given coins for the wallet; keeps what is broadcast. */
function esplora(coins: number[], feeRate: number) {
  const broadcast: DecodedTx[] = []
  const utxos = coins.map((value, i) => ({ txid: coinId(i), vout: i, value }))
  const fetchFn: typeof fetch = (input, init) => {
    const path = urlOf(input).pathname
    if (path.endsWith('/tx')) {
      broadcast.push(decodeTx(bodyText(init)))
      return Promise.resolve(new Response('ab'.repeat(32)))
    }
    return Promise.resolve(jsonResponse(path.endsWith('/utxo') ? utxos : { 3: feeRate }))
  }
  return { broadcast, fetchFn }
}
async function sendThrough(node: ReturnType<typeof esplora>, action: Action) {
  const [result] = await Promise.allSettled([bitcoinAdapter(CHAIN, { fetch: node.fetchFn }).send(action, WALLET)])
  return { accepted: result.status === 'fulfilled', broadcast: node.broadcast }
}

// ---- plain sends -------------------------------------------------------------

interface SpendCase {
  coins: number[]
  amount: bigint
  /** Sats per virtual byte the node suggests; the largest is a broken estimate. */
  feeRate: number
  memo?: string
  recipient: Uint8Array
}
function spendCase(g: Gen): SpendCase {
  const coins = g.list(1, 6, () => g.int(1_000, 5_000_000))
  const total = coins.reduce((a, b) => a + b, 0)
  return { coins, amount: BigInt(g.int(600, Math.round(total * 1.1))), feeRate: g.pick([1, 2, 15, 80, 5_000]), memo: g.pick([undefined, g.text('=:abc.XYZ/0123', 1, 60)]), recipient: g.bytes(20) }
}
async function spend(c: SpendCase) {
  const to = witnessAddress(c.recipient)
  const sent = await sendThrough(esplora(c.coins, c.feeRate), { kind: 'utxo-send', chainKey: 'btct', to, amount: c.amount, memo: c.memo })
  const spentValue = (tx: DecodedTx) => tx.spent.reduce((sum, id) => sum + BigInt(c.coins[Number(id.split(':')[1])]), 0n)
  return { ...sent, recipientScript: hex.encode(scriptOf(to)), fees: sent.broadcast.map((tx) => spentValue(tx) - totalOut(tx)) }
}
const notOurs = (o: TxOutput) => o.script !== OWN && !isMemo(o)

await test('Bitcoin: a send is broadcast once when it succeeds and not at all when it is refused', async () => {
  let sent = 0
  await forAll(spendCase, async (c) => {
    const s = await spend(c)
    assert.equal(s.broadcast.length, s.accepted ? 1 : 0)
    sent += s.broadcast.length
  })
  assert.ok(sent > 50, `only ${String(sent)} sends went through`)
})

await test('Bitcoin: the first output pays the recipient exactly the amount asked for', async () => {
  await forAll(spendCase, async (c) => {
    const s = await spend(c)
    for (const tx of s.broadcast) assert.deepEqual(tx.outputs[0], { amount: c.amount, script: s.recipientScript })
  })
})

await test('Bitcoin: every other output is change back to the wallet or a memo that carries no coins', async () => {
  await forAll(spendCase, async (c) => {
    const s = await spend(c)
    assert.deepEqual(s.broadcast.flatMap((tx) => tx.outputs.slice(1).filter(notOurs)), [])
  })
})

await test('Bitcoin: the fee is positive and never above 5 % of the amount plus 5 000 sats and one dust output', async () => {
  await forAll(spendCase, async (c) => {
    const s = await spend(c)
    assert.deepEqual(s.fees.filter((fee) => fee <= 0n || fee > feeLimit(c.amount) + 546n), [])
  })
})

await test('Bitcoin: only coins of the wallet are spent, each at most once', async () => {
  await forAll(spendCase, async (c) => {
    const s = await spend(c)
    const owned = new Set(c.coins.map((_, i) => `${coinId(i)}:${String(i)}`))
    for (const tx of s.broadcast) assert.deepEqual([tx.spent.filter((id) => !owned.has(id)), new Set(tx.spent).size], [[], tx.spent.length])
  })
})

// ---- transactions prepared by a route source ---------------------------------

const RECIPIENT = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'
const AMOUNT = 1_000_000n

interface PreparedCase {
  /** What the prepared transaction pays the named recipient; the route named AMOUNT. */
  paid: bigint
  /** Coins sent to an address that is neither the recipient nor the wallet. */
  toStranger: bigint
  /** Coins attached to the memo output. */
  onMemo: bigint
  fee: bigint
  change: bigint
  stranger: Uint8Array
}
/** Mostly what the route said, with one or more things quietly off in about half the cases. */
function preparedCase(g: Gen): PreparedCase {
  // The sneakiest case: the named amount leaves the wallet, but part of it goes to someone else.
  const diverted = g.bool(0.15) ? g.pick([1n, 546n, AMOUNT / 2n]) : 0n
  return {
    paid: diverted > 0n ? AMOUNT - diverted : g.pick([AMOUNT, AMOUNT, AMOUNT, AMOUNT - 1n, AMOUNT + 1n, AMOUNT / 2n]),
    toStranger: diverted > 0n ? diverted : g.pick([0n, 0n, 0n, 0n, 1n, 546n, AMOUNT]),
    onMemo: g.pick([0n, 0n, 0n, 0n, 1n, 10_000n]),
    fee: g.pick([0n, 300n, feeLimit(AMOUNT), feeLimit(AMOUNT), feeLimit(AMOUNT) + 1n, 500_000n]),
    change: g.pick([0n, 546n, 2_000_000n]),
    stranger: g.bytes(20),
  }
}
const asRouted = (c: PreparedCase) => c.paid === AMOUNT && c.toStranger === 0n && c.onMemo === 0n && c.fee <= feeLimit(AMOUNT)

/** The transaction a route source would hand over (PSBT, hex), spending one coin of the wallet. */
function prepared(c: PreparedCase): string {
  const tx = new btc.Transaction({ allowUnknownOutputs: true })
  tx.addInput({ txid: coinId(0), index: 0, witnessUtxo: { script: scriptOf(ME), amount: c.paid + c.toStranger + c.onMemo + c.fee + c.change } })
  tx.addOutputAddress(RECIPIENT, c.paid, NET)
  tx.addOutput({ script: btc.Script.encode(['RETURN', new TextEncoder().encode('=:e:0xabc')]), amount: c.onMemo })
  if (c.toStranger > 0n) tx.addOutputAddress(witnessAddress(c.stranger), c.toStranger, NET)
  if (c.change > 0n) tx.addOutputAddress(ME, c.change, NET)
  return hex.encode(tx.toPSBT())
}
const outputAmounts = (tx: DecodedTx) => tx.outputs.map((o) => o.amount)
const signPrepared = (c: PreparedCase) => sendThrough(esplora([], 1), { kind: 'utxo-psbt', chainKey: 'btct', psbt: prepared(c), to: RECIPIENT, amount: AMOUNT })

await test('Bitcoin: a prepared transaction is signed only when it pays the named recipient the named amount, nobody else, and a fee within the limit', async () => {
  let signed = 0
  await forAll(preparedCase, async (c) => {
    const s = await signPrepared(c)
    assert.deepEqual([s.accepted, s.broadcast.length], [asRouted(c), asRouted(c) ? 1 : 0])
    signed += s.broadcast.length
  })
  assert.ok(signed > 20 && signed < 180, `${String(signed)} of 200 were signed`)
})

await test('Bitcoin: a prepared transaction that is signed is broadcast with the outputs it came with', async () => {
  await forAll(
    (g) => ({ ...preparedCase(g), paid: AMOUNT, toStranger: 0n, onMemo: 0n, fee: 300n }),
    async (c) => {
      const s = await signPrepared(c)
      const amounts = s.broadcast.flatMap(outputAmounts)
      assert.deepEqual(amounts, c.change > 0n ? [AMOUNT, 0n, c.change] : [AMOUNT, 0n])
    },
  )
})
