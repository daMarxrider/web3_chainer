// Dogecoin and Dash signatures do not cover what the spent coins hold, so the app reads it from the transactions that created them.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hex } from '@scure/base'
import { mnemonicToSeedSync } from '@scure/bip39'
import { mnemonicToAccount } from 'viem/accounts'
import { addressCodec, BUILTIN_CHAINS, chainAddress, legacyUtxoAdapter, NotSentError, outputScript, previousOutput, UTXO_COINS, type Signer } from '../src/index.ts'
import { bodyText, jsonResponse, must, urlOf } from '../../../testing/kit.ts'
import { decodeTx, previousTx, totalOut } from '../../../testing/utxo.ts'

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const signer: Signer = { evm: mnemonicToAccount(MNEMONIC), seed: mnemonicToSeedSync(MNEMONIC) }
const DOGE = 100_000_000n

interface FakeCoin {
  txid: string
  /** What BlockCypher says the coin holds. */
  reported: bigint
  vout?: number
  /** The answer to the request for the raw transaction. */
  answer: () => Response
}

function wallet(key: 'doge' | 'dash') {
  const chain = must(BUILTIN_CHAINS.find((c) => c.key === key), key)
  const coin = must(UTXO_COINS[key], key)
  const me = chainAddress(signer, chain)
  const script = hex.encode(outputScript(addressCodec(coin).decode(me)))
  /** A coin of the wallet that holds `holds` and is reported as `reported`. */
  const coinOf = (holds: bigint, reported = holds, special = {}): FakeCoin => {
    const { txid, raw } = previousTx([{ amount: holds, script }], special)
    return { txid, reported, answer: () => jsonResponse({ hash: txid, hex: raw }) }
  }
  const send = async (coins: FakeCoin[], amount: bigint, rpcUrl?: string) => {
    const pushed: string[] = []
    const asked: string[] = []
    const fetchFn: typeof fetch = (input, init) => {
      const { pathname, search } = urlOf(input)
      if (pathname.endsWith('/txs/push')) {
        pushed.push((JSON.parse(bodyText(init)) as { tx: string }).tx)
        return Promise.resolve(jsonResponse({ tx: { hash: 'ab'.repeat(32) } }))
      }
      if (pathname.includes('/addrs/')) return Promise.resolve(jsonResponse({ txrefs: coins.map((c) => ({ tx_hash: c.txid, tx_output_n: c.vout ?? 0, value: Number(c.reported), double_spend: false })) }))
      const txid = /\/txs\/([0-9a-f]+)$/.exec(pathname)?.[1]
      if (!txid) return Promise.resolve(jsonResponse({}))
      asked.push(txid)
      assert.match(search, /includeHex=true/)
      return Promise.resolve(must(coins.find((c) => c.txid === txid), 'a coin of the wallet').answer())
    }
    const adapter = legacyUtxoAdapter(chain, coin, { fetch: fetchFn, blockcypher: true, rpcUrl, pauseMs: 0 })
    const error = await adapter.send({ kind: 'utxo-send', chainKey: key, to: me, amount }, signer).then(
      () => undefined,
      (err: unknown) => err as Error,
    )
    return { error, asked, tx: pushed.map(decodeTx) }
  }
  /** The send must stop with this reason, and nothing may have gone out. */
  const refused = async (coins: FakeCoin[], amount: bigint, why: RegExp) => {
    const r = await send(coins, amount)
    assert.ok(r.error instanceof NotSentError, String(r.error))
    assert.match(r.error.message, why)
    assert.deepEqual(r.tx, [])
  }
  return { script, coinOf, send, refused }
}
const doge = wallet('doge')
const dash = wallet('dash')

await test('a coin that holds more than reported comes back as change instead of going to the miners', async () => {
  const { error, tx } = await doge.send([doge.coinOf(1000n * DOGE, 20n * DOGE)], 10n * DOGE)
  assert.equal(error, undefined)
  // 226 bytes x 1 000 koinu of fee, whatever was reported.
  assert.deepEqual(tx.map(totalOut), [1000n * DOGE - 226_000n])
})

await test('the same holds for Dash', async () => {
  const { tx } = await dash.send([dash.coinOf(50n * DOGE, 2n * DOGE)], DOGE)
  assert.deepEqual(tx.map(totalOut), [50n * DOGE - 452n])
})

await test('a coin that holds less than reported is topped up with the next one', async () => {
  const coins = [doge.coinOf(5n * DOGE, 90n * DOGE), doge.coinOf(30n * DOGE)]
  const { tx } = await doge.send(coins, 20n * DOGE)
  assert.deepEqual(tx.map((t) => t.spent), [coins.map((c) => `${c.txid}:0`)])
})

await test('coins that together hold less than reported are not enough', async () => {
  await doge.refused([doge.coinOf(5n * DOGE, 90n * DOGE)], 20n * DOGE, /^Not enough DOGE: need 2000226000 including the fee, the wallet holds 500000000 \(confirmed\)$/)
})

await test('a previous transaction that does not hash to the id being spent stops the send', async () => {
  const other = previousTx([{ amount: DOGE, script: doge.script }])
  await doge.refused([{ ...doge.coinOf(50n * DOGE), answer: () => jsonResponse({ hex: other.raw }) }], DOGE, /does not match its id.*nothing was signed/)
})

await test('a previous transaction that cannot be had stops the send', async () => {
  const coin = doge.coinOf(50n * DOGE)
  for (const answer of [() => jsonResponse({ error: 'slow down' }, 429), () => jsonResponse({ error: 'no such transaction' }, 404), () => jsonResponse({}), () => jsonResponse({ hex: 'xyz' })]) {
    await doge.refused([{ ...coin, answer }], DOGE, /could not be fetched.*nothing was signed/)
  }
})

await test('one failure among several coins stops the send, although the others were checked', async () => {
  const failing = { ...doge.coinOf(40n * DOGE), answer: () => jsonResponse({}, 500) }
  await doge.refused([doge.coinOf(50n * DOGE), failing], 80n * DOGE, /could not be fetched/)
})

await test('a coin that is not in its transaction, or belongs to somebody else, stops the send', async () => {
  await doge.refused([{ ...doge.coinOf(50n * DOGE), vout: 1 }], DOGE, /has no output 1/)
  const { txid, raw } = previousTx([{ amount: 50n * DOGE, script: `76a914${'00'.repeat(20)}88ac` }])
  await doge.refused([{ txid, reported: 50n * DOGE, answer: () => jsonResponse({ hex: raw }) }], DOGE, /does not belong to this wallet/)
})

await test('two coins of one transaction need it only once, and only coins that are spent are looked up', async () => {
  const { txid, raw } = previousTx([{ amount: 9n * DOGE, script: doge.script }, { amount: 8n * DOGE, script: doge.script }])
  const answer = () => jsonResponse({ hex: raw })
  const { asked, tx } = await doge.send([doge.coinOf(DOGE), { txid, reported: 9n * DOGE, answer }, { txid, reported: 8n * DOGE, vout: 1, answer }], 15n * DOGE)
  assert.deepEqual([asked, tx.map((t) => t.spent.length)], [[txid], [2]])
})

// ---- Dash special transactions ----

const COINBASE = { version: 0x0005_0003, payload: '0603007f7f27' }

await test('a coin from a Dash special transaction is spent when its payload comes along', async () => {
  const { tx } = await dash.send([dash.coinOf(5n * DOGE, 5n * DOGE, COINBASE)], DOGE)
  assert.equal(tx.length, 1)
})

/** As BlockCypher gives it: the id covers the payload, the raw transaction lacks it. */
const withoutPayload = (holds: bigint): FakeCoin => {
  const { raw } = previousTx([{ amount: holds, script: dash.script }], { version: COINBASE.version })
  return { ...dash.coinOf(holds, holds, COINBASE), answer: () => jsonResponse({ hex: raw }) }
}

await test('a Dash coin whose special transaction lacks its payload is passed over for the next one', async () => {
  const usable = dash.coinOf(4n * DOGE)
  const { tx } = await dash.send([withoutPayload(5n * DOGE), usable], DOGE)
  assert.deepEqual(tx.map((t) => t.spent), [[`${usable.txid}:0`]])
})

await test('when only such coins are left, the reason is named', async () => {
  await dash.refused([withoutPayload(5n * DOGE)], DOGE, /^Not enough DASH.*1 coin from special transactions \(mining or masternode payouts\) was left out/)
})

// ---- many coins ----

await test('a send that needs more coins than can be looked up in an hour is refused before any lookup', async () => {
  const coins = Array.from({ length: 95 }, (_, i) => doge.coinOf(DOGE + BigInt(i)))
  const r = await doge.send(coins, 93n * DOGE)
  assert.match(String(r.error?.message), /more than 90 coins.*Send a smaller amount/)
  assert.deepEqual([r.asked, r.tx], [[], []])
  // The limit is BlockCypher's, not that of the user's own endpoint.
  const own = await doge.send(coins, 93n * DOGE, 'https://my.node/v1/doge/main')
  assert.deepEqual([own.error, own.tx.length], [undefined, 1])
})

// ---- reading a raw transaction ----

await test('an output is read past a longer one, with its exact amount', () => {
  const { txid, raw } = previousTx([{ amount: 1n, script: 'ab'.repeat(300) }, { amount: 2n ** 60n + 1n, script: '51' }])
  assert.deepEqual(previousOutput(hex.decode(raw), txid, 1), { amount: 2n ** 60n + 1n, script: Uint8Array.of(0x51) })
})

await test('real transactions are read: a Dogecoin one, and a Dash special one only with its payload', () => {
  const dogecoin = '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff06031988630101ffffffff0160208fd9e80000001976a91408749eea59a874dd0e71ea5f6a6d857746a80a4e88ac00000000'
  assert.equal(previousOutput(hex.decode(dogecoin), 'eb2c8a439c27079f7aa2eb72ee0e127c837707f9b91349e395c454eff9e3581f', 0).amount, 1_000_082_448_480n)
  const withoutPayload =
    '03000500010000000000000000000000000000000000000000000000000000000000000000ffffffff2e037f7f27182f5669614254432f4d696e6564206279207a77383030312f10779c65008471ef99182a53af277f1200ffffffff03611f7402000000001976a914bc89d6071dabc5b4494d303af761a052a5c70d5788ac1b6fc10200000000016a06ef9a04000000001976a914444c5f1988c1d7d0b49afa8efb50127293db2fcc88ac00000000'
  const payload =
    'af03007f7f27004cb8a456951d834a070bc0b44511c66d204dd26cac0ba7396e7a238b1d05f462e51c31f38d9311b821fccc3e04038a362ce8312c1cd9068449f2ab907d20a0d300a6bba2c2c445668d985ca3638882f42cf4bbd7f50fa5d606cf76924fdba8db4fe448502e4281f218ddbd1e4012b99e3d1606abeb87e139d04aa1c49ab65c6ce0abcfde0fe466544d10f0f95c5ee30a88ed3c41d2c2ae2922946b66ffb19e90066f62ef80d4080000'
  const id = '043f343bbc6fda27ed5dc75727b8eaa884725834044d47ad2ac13e619ab43425'
  assert.equal(previousOutput(hex.decode(withoutPayload + payload), id, 0).amount, 41_164_641n)
  assert.throws(() => previousOutput(hex.decode(withoutPayload), id, 0), /does not match its id/)
})
