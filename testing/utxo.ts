/** Reads a raw Bitcoin-family transaction back, for tests that check what was really broadcast. */
import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import * as btc from '@scure/btc-signer'

export interface TxOutput {
  amount: bigint
  /** The output script, in hex. */
  script: string
}
export interface DecodedTx {
  /** "txid:index" of every coin spent. */
  spent: string[]
  outputs: TxOutput[]
}
/** The parts of the library's decoded form that are read here. */
interface RawTx {
  inputs: { txid: Uint8Array; index: number }[]
  outputs: { amount: bigint; script: Uint8Array }[]
}

export function decodeTx(rawHex: string): DecodedTx {
  const tx = btc.RawTx.decode(hex.decode(rawHex)) as RawTx
  return {
    spent: tx.inputs.map((input) => `${hex.encode(input.txid)}:${String(input.index)}`),
    outputs: tx.outputs.map((o) => ({ amount: o.amount, script: hex.encode(o.script) })),
  }
}

export const totalOut = (tx: DecodedTx) => tx.outputs.reduce((sum, o) => sum + o.amount, 0n)
/** A data output (OP_RETURN) that carries no coins: a memo. */
export const isMemo = (o: TxOutput) => o.amount === 0n && o.script.startsWith('6a')

const littleEndian = (n: bigint, bytes: number) => Array.from({ length: bytes }, (_, i) => Number((n >> BigInt(8 * i)) & 255n))
const size = (n: number) => (n < 253 ? [n] : [253, n & 255, n >> 8])

/**
 * The raw transaction that created coins, as a node gives it, with its id. `version` and `payload` are for
 * Dash's special transactions: their type is in the upper half of the version, their payload at the end.
 */
export function previousTx(outputs: TxOutput[], { version = 1, payload = '' } = {}): { txid: string; raw: string } {
  const head = [...littleEndian(BigInt(version), 4), 1, ...Array<number>(36).fill(7), 0, 255, 255, 255, 255, ...size(outputs.length)]
  const body = outputs.flatMap((o) => [...littleEndian(o.amount, 8), ...size(o.script.length / 2), ...hex.decode(o.script)])
  const bytes = Uint8Array.from([...head, ...body, 0, 0, 0, 0, ...hex.decode(payload)])
  return { txid: hex.encode(sha256(sha256(bytes)).reverse()), raw: hex.encode(bytes) }
}
