/**
 * Thrown by a chain adapter's `send` only when it is certain that the transaction did not go out:
 * something failed before broadcasting, or every node that was asked refused it outright. Any other
 * error leaves open whether it went out, and the transfer is then never sent again automatically.
 */
export class NotSentError extends Error {}

/** Runs the steps before a broadcast; whatever fails in them, nothing has been sent. */
export async function beforeBroadcast<T>(steps: () => Promise<T>): Promise<T> {
  try {
    return await steps()
  } catch (err) {
    throw new NotSentError(err instanceof Error ? err.message : String(err), { cause: err })
  }
}
