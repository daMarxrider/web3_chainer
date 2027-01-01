import { NotSentError } from '../errors.ts'
import type { ChainAdapter, SentDetails } from '../types.ts'

/** A chain adapter that says how to sign; `sign` returns the finished transaction in the form the node takes. */
type SigningAdapter = Omit<ChainAdapter, 'send'> & {
  sign: ChainAdapter['send']
  /** What to keep of a signed transaction for `waitForConfirmation`, asked right before the broadcast. Must not throw. */
  detailsOf?(transaction: string): Promise<SentDetails | undefined>
}

/**
 * Makes `send` from signing and broadcasting. Whatever fails while signing is certain not to have gone out
 * (NotSentError); only the broadcast itself can leave that open.
 */
export function signThenBroadcast(broadcast: (transaction: string) => Promise<string>, { sign, detailsOf, ...adapter }: SigningAdapter): ChainAdapter {
  return {
    ...adapter,
    async send(action, signer, keep) {
      let transaction: string
      try {
        transaction = await sign(action, signer)
      } catch (err) {
        throw new NotSentError(err instanceof Error ? err.message : String(err), { cause: err })
      }
      const details = await detailsOf?.(transaction)
      if (details) keep?.(details)
      return broadcast(transaction)
    },
  }
}
