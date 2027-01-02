import { utxoKey } from '../derive.ts'
import { NotSentError } from '../errors.ts'
import type { Chain, ChainAdapter, FetchFn, Signer } from '../types.ts'
import { waitUntilConfirmed } from './confirmation.ts'
import { addressCodec, bytesToHex, dataScript, hexToBytes, isDashSpecial, outputScript, previousOutput, signLegacyTx, txIdOf, WrongTransactionError, type LegacyInput, type LegacyOutput } from './legacy-tx.ts'
import { signThenBroadcast } from './sending.ts'
import { sendAllCost, type UtxoCoin } from './utxo-coins.ts'

interface Coin {
  txid: string
  vout: number
  value: bigint
}

/** One data source: what the adapter needs from it, in the coin's own units. */
interface Backend {
  balance(address: string): Promise<bigint>
  /** Confirmed coins only, so a coin that a pending transaction already spends is not picked twice. */
  coins(address: string): Promise<Coin[]>
  /** Suggested fee in smallest units per byte, when the source gives one. */
  feeRate?(): Promise<number | undefined>
  broadcast(hex: string): Promise<string>
  /** A transaction as it is on the chain, in hex. Needed for every coin whose signatures do not commit to amounts. */
  rawTransaction?(txid: string): Promise<string | undefined>
  /** Throws when the source gives no usable answer, so that "not yet" always comes from the source itself. */
  confirmed(txid: string): Promise<boolean>
}

/** Longest memo that fits in a standard transaction, in bytes. */
const MAX_MEMO = 80

/**
 * BlockCypher answers 3 requests a second and 100 an hour without a token, and counts each transaction of a
 * batch as one. So previous transactions are asked for one by one with a pause, and only so many that the
 * broadcast and the first look at the confirmation still fit into the hour.
 */
const LOOKUP_PAUSE_MS = 500
const MAX_LOOKUPS = 90
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Call = (path: string, init?: RequestInit) => Promise<Response>

async function json<T>(call: Call, path: string, init?: RequestInit): Promise<T> {
  const res = await call(path, init)
  if (!res.ok) throw new Error(`The node responded ${res.status} for ${path.split('?')[0]}: ${(await res.text()).slice(0, 200)}`)
  return (await res.json()) as T
}
const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const sat = (n: number | string) => BigInt(Math.round(Number(n)))

// BlockCypher (Dogecoin, Dash). Amounts in the smallest unit, fees per kB.
const blockcypher = (call: Call): Backend => ({
  async balance(a) {
    return sat((await json<{ final_balance: number }>(call, `/addrs/${a}/balance`)).final_balance)
  },
  async coins(a) {
    type Page = { txrefs?: { tx_hash: string; tx_output_n: number; block_height: number; value: number; double_spend: boolean }[]; hasMore?: boolean }
    const coins: Coin[] = []
    let path = `/addrs/${a}?unspentOnly=true&limit=200`
    for (let before = Infinity; ; ) {
      const { txrefs = [], hasMore } = await json<Page>(call, path)
      coins.push(...txrefs.filter((t) => !t.double_spend).map((t) => ({ txid: t.tx_hash, vout: t.tx_output_n, value: sat(t.value) })))
      if (!hasMore) return coins
      // Newest block first, and a page never ends within a block. 2000 is the most one answer holds.
      const lowest = txrefs.at(-1)?.block_height
      if (lowest === undefined || !(lowest < before)) throw new Error('The node did not give all coins of this wallet; try again later')
      before = lowest
      path = `/addrs/${a}?unspentOnly=true&limit=2000&before=${before}`
    }
  },
  async feeRate() {
    const r = await json<{ medium_fee_per_kb?: number }>(call, '')
    return r.medium_fee_per_kb ? r.medium_fee_per_kb / 1000 : undefined
  },
  async rawTransaction(txid) {
    return (await json<{ hex?: string }>(call, `/txs/${txid}?limit=1&includeHex=true`)).hex
  },
  async broadcast(hex) {
    const res = await call('/txs/push', post({ tx: hex }))
    const body = await res.text()
    if (!res.ok) throw new Error(`The node refused the transaction: ${body.slice(0, 300)}`)
    return (JSON.parse(body) as { tx: { hash: string } }).tx.hash
  },
  async confirmed(txid) {
    return ((await json<{ confirmations?: number }>(call, `/txs/${txid}?limit=1`)).confirmations ?? 0) > 0
  },
})

// bitcoin.com-style REST v2 in front of a Bitcoin Cash node.
const bchRest = (call: Call): Backend => ({
  async balance(a) {
    const r = await json<{ balanceSat: number; unconfirmedBalanceSat: number }>(call, `/address/details/${a}`)
    return sat(r.balanceSat + r.unconfirmedBalanceSat)
  },
  async coins(a) {
    const r = await json<{ utxos: { txid: string; vout: number; satoshis: number; confirmations?: number }[] }>(call, `/address/utxo/${a}`)
    return r.utxos.filter((u) => (u.confirmations ?? 0) > 0).map((u) => ({ txid: u.txid, vout: u.vout, value: sat(u.satoshis) }))
  },
  async broadcast(hex) {
    const res = await call(`/rawtransactions/sendRawTransaction/${hex}`)
    const body = (await res.text()).trim()
    // The node answers with the transaction id, as a JSON string or as plain text. Anything else, such as a
    // plain-text refusal ("txn-mempool-conflict"), must never be taken for an id: the transfer would look sent.
    let answer: unknown = body
    try {
      answer = JSON.parse(body)
    } catch {
      // plain text: checked below like a JSON string
    }
    if (!res.ok || typeof answer !== 'string' || !/^[0-9a-f]{64}$/i.test(answer)) throw new Error(`The node refused the transaction: ${body.slice(0, 300)}`)
    return answer
  },
  async confirmed(txid) {
    return ((await json<{ confirmations?: number }>(call, `/transaction/details/${txid}`)).confirmations ?? 0) > 0
  },
})

const BACKENDS = { blockcypher, 'bch-rest': bchRest } as const

/** Bytes one plain coin adds to a transaction. */
const INPUT_SIZE = 148
/** Size of a transaction with plain inputs: 148 bytes each, 34 per standard output, 10 for the rest, and the memo output. */
const txSize = (inputs: number, memoBytes: number) => 10 + INPUT_SIZE * inputs + 34 + 34 + (memoBytes ? 11 + memoBytes : 0)

/** Whether these coins, taken in order, cover the amount and the fee of spending them at some point. */
function enough(coins: Coin[], amount: bigint, feeFor: (inputs: number) => bigint): boolean {
  let have = 0n
  return coins.some((c, i) => (have += c.value) >= amount + feeFor(i + 1))
}

export function legacyUtxoAdapter(chain: Chain, coin: UtxoCoin, opts: { fetch: FetchFn; rpcUrl?: string; blockcypher?: boolean; pauseMs?: number }): ChainAdapter {
  const backendFactory = BACKENDS[coin.backend as keyof typeof BACKENDS]
  if (!backendFactory) throw new Error(`${coin.name} has no data source`)
  const urls = opts.rpcUrl ? [opts.rpcUrl] : chain.rpcUrls.length ? chain.rpcUrls : coin.endpoints
  const codec = addressCodec(coin)
  const forkId = Boolean(coin.cashAddrPrefix)

  const requireAllowed = () => {
    if (coin.backend === 'blockcypher' && !opts.rpcUrl && !opts.blockcypher) {
      throw new Error(
        `${chain.name} is read through BlockCypher, whose documentation asks for an API token on broadcasts. It is off until you allow it: chainer config set blockcypher on (or use your own endpoint: chainer config rpc ${chain.key} <url>)`,
      )
    }
  }
  const call: Call = async (path, init) => {
    requireAllowed()
    let last: Error = new Error('No endpoint')
    let turnedAway = 0
    for (const base of urls) {
      try {
        const res = await opts.fetch(`${base.replace(/\/$/, '')}${path}`, init)
        if (res.status === 429) turnedAway++
        if (res.status === 429 || res.status >= 500) throw new Error(`${new URL(base).host} responded ${res.status}`)
        return res
      } catch (err) {
        last = err as Error
      }
    }
    // A rate limit turns a request away before it is looked at, so a broadcast that met nothing else did not go out.
    if (turnedAway === urls.length) throw new NotSentError(`${last.message}: too many requests, try again later`, { cause: last })
    throw last
  }
  const backend = backendFactory(call)
  const feeRate = async () => Math.max(coin.minFeeRate, (await backend.feeRate?.()) ?? 0)

  /**
   * Gives what a coin really holds, read from the transaction that created it, or undefined for a coin that
   * cannot be checked because its Dash special transaction came without the payload its id covers (BlockCypher
   * leaves it out). Anything else that cannot be checked throws: nothing may be signed then.
   */
  function coinChecker(own: Uint8Array): (c: Coin) => Promise<bigint | undefined> {
    // Bitcoin Cash signatures commit to the amounts: with a wrong one the network refuses the transaction.
    if (forkId) return (c) => Promise.resolve(c.value)
    const fetched = new Map<string, Uint8Array>()
    const transaction = async (txid: string): Promise<Uint8Array> => {
      const known = fetched.get(txid)
      if (known) return known
      await sleep(opts.pauseMs ?? LOOKUP_PAUSE_MS)
      let raw: string | undefined
      try {
        if (!backend.rawTransaction) throw new Error('the data source does not offer it')
        raw = await backend.rawTransaction(txid)
        if (typeof raw !== 'string' || !/^([0-9a-f]{2})+$/i.test(raw)) throw new Error('the answer holds no raw transaction')
      } catch (err) {
        throw new Error(`What a coin of this wallet holds could not be checked, as its transaction ${txid} could not be fetched (${(err as Error).message}); nothing was signed or sent. Try again later.`, { cause: err })
      }
      const bytes = hexToBytes(raw)
      fetched.set(txid, bytes)
      return bytes
    }
    return async (c) => {
      const raw = await transaction(c.txid)
      let output: LegacyOutput
      try {
        output = previousOutput(raw, c.txid, c.vout)
      } catch (err) {
        if (err instanceof WrongTransactionError && chain.key === 'dash' && isDashSpecial(raw)) return undefined
        throw new Error(`What a coin of this wallet holds could not be checked: ${(err as Error).message}; nothing was signed or sent`, { cause: err })
      }
      if (bytesToHex(output.script) !== bytesToHex(own)) throw new Error(`The coin ${c.txid}:${c.vout} does not belong to this wallet; nothing was signed or sent`)
      return output.amount
    }
  }

  return signThenBroadcast((raw) => backend.broadcast(raw), {
    chain,
    validateAddress(address) {
      try {
        codec.decode(address)
        return true
      } catch {
        return false
      }
    },

    async getBalances(address, tokens) {
      const balance = await backend.balance(address)
      return tokens.map(() => balance)
    },

    /** A send that spends every coin of the address worth its fee and carries the longest memo. */
    async sendCost(address) {
      const [coins, rate] = await Promise.all([backend.coins(address), feeRate()])
      return sendAllCost(coins.map((c) => c.value), INPUT_SIZE * rate, txSize(0, MAX_MEMO) * rate)
    },

    async prepare() {},

    async sign(action, signer: Signer) {
      if (action.kind === 'utxo-psbt') throw new Error(`${chain.name} cannot sign a PSBT from a route source; use a route that deposits to an address (THORChain, Maya)`)
      if (action.kind !== 'utxo-send') throw new Error(`${chain.name} cannot run a "${action.kind}" action`)
      if (!signer.seed) throw new Error(`This wallet has no ${chain.name} key: it was made from a single EVM private key`)
      const key = utxoKey(signer.seed, chain.key)
      const own = outputScript(codec.decode(key.address))
      const memo = action.memo ? new TextEncoder().encode(action.memo) : undefined
      if (memo && memo.length > MAX_MEMO) throw new Error('A memo longer than 80 bytes does not fit in a standard transaction')

      const recipient = outputScript(codec.decode(action.to))
      const coins = (await backend.coins(key.address)).sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0))
      const rate = await feeRate()
      const feeFor = (inputs: number) => BigInt(Math.ceil(txSize(inputs, memo?.length ?? 0) * rate))

      // With no usable coin at all, the need is stated with the fee of the one input a send takes at least.
      const notEnough = (held: bigint, count: number) => new Error(`Not enough ${chain.nativeSymbol}: need ${action.amount + feeFor(Math.max(1, count))} including the fee, the wallet holds ${held} (confirmed)`)
      // First by the reported values, which cost no further requests: what is hopeless stops here.
      const reported = coins.reduce((sum, c) => sum + c.value, 0n)
      if (!enough(coins, action.amount, feeFor)) throw notEnough(reported, coins.length)
      if (!forkId && !opts.rpcUrl && !enough(coins.slice(0, MAX_LOOKUPS), action.amount, feeFor)) {
        throw new Error(`This amount needs more than ${MAX_LOOKUPS} coins of this wallet, and no more can be checked in an hour before signing. Send a smaller amount, or use your own endpoint: chainer config rpc ${chain.key} <url>`)
      }

      const holds = coinChecker(own)
      const chosen: Coin[] = []
      let have = 0n
      let leftOut = 0
      for (const c of coins) {
        const value = await holds(c)
        if (value === undefined) {
          leftOut++
          continue
        }
        chosen.push({ ...c, value })
        have += value
        if (have >= action.amount + feeFor(chosen.length)) break
      }
      const fee = feeFor(chosen.length)
      if (have < action.amount + fee) {
        const error = notEnough(have, chosen.length)
        if (leftOut > 0) error.message += `; ${leftOut} coin${leftOut === 1 ? '' : 's'} from special transactions (mining or masternode payouts) ${leftOut === 1 ? 'was' : 'were'} left out, as the data source does not give those in full`
        throw error
      }
      if (fee > (action.amount * 5n) / 100n + coin.maxFeeFloor) throw new Error(`The network fee of ${fee} is too high for this amount right now`)

      const inputs: LegacyInput[] = chosen.map((c) => ({ txid: c.txid, vout: c.vout, value: c.value, script: own }))
      const outputs: LegacyOutput[] = [{ script: recipient, amount: action.amount }]
      if (memo) outputs.push({ script: dataScript(memo), amount: 0n })
      const change = have - action.amount - fee
      if (change >= coin.dust) outputs.push({ script: own, amount: change })
      const raw = signLegacyTx({ inputs, outputs, privateKey: key.privateKey, publicKey: key.publicKey, forkId })
      return bytesToHex(raw)
    },

    identify: (raw) => ({ txId: txIdOf(hexToBytes(raw)) }),

    async waitForConfirmation(txId) {
      // A setting that is off does not fix itself, so it is reported at once instead of after the retries.
      requireAllowed()
      return waitUntilConfirmed(txId, () => backend.confirmed(txId))
    },
  })
}
