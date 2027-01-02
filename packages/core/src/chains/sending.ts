import { NotSentError } from '../errors.ts'
import type { ChainAdapter, KeepSent, SentTransaction } from '../types.ts'

interface Steps {
  /** Returns the finished transaction in the form the node takes. */
  sign(): Promise<string>
  /** The id the signed transaction will have on the chain, and what to keep of it for `waitForConfirmation`. */
  identify(transaction: string): SentTransaction | Promise<SentTransaction>
  keep?: KeepSent
  broadcast(transaction: string): Promise<unknown>
}

/**
 * Signs, lets the caller write down what is about to go out, and only then broadcasts. Whatever fails before the
 * broadcast, also the writing, is certain not to have gone out (NotSentError); only the broadcast itself can leave
 * that open. The id is the one worked out here, as it is in the journal already, not what the node answers.
 */
export async function signKeepBroadcast({ sign, identify, keep, broadcast }: Steps): Promise<string> {
  let transaction: string
  let sent: SentTransaction
  try {
    transaction = await sign()
    sent = await identify(transaction)
    await keep?.(sent)
  } catch (err) {
    throw new NotSentError(err instanceof Error ? err.message : String(err), { cause: err })
  }
  await broadcast(transaction)
  return sent.txId
}

/** A chain adapter that says how to sign and how to identify what it signed. */
type SigningAdapter = Omit<ChainAdapter, 'send'> & Pick<Steps, 'identify'> & { sign(...args: Parameters<ChainAdapter['send']>): Promise<string> }

/** Makes `send` from signing, identifying and broadcasting. */
export function signThenBroadcast(broadcast: Steps['broadcast'], { sign, identify, ...adapter }: SigningAdapter): ChainAdapter {
  return { ...adapter, send: (action, signer, keep) => signKeepBroadcast({ sign: () => sign(action, signer), identify, keep, broadcast }) }
}
