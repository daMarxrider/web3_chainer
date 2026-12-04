/** Reads a raw Bitcoin-family transaction back, for tests that check what was really broadcast. */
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
