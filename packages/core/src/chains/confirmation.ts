const EVERY_MS = 30_000
/** Blocks take ten minutes on average on Bitcoin; a few hours is still normal when fees spike. */
const MAX_CHECKS = 6 * 60 * 2
/** Failed checks in a row, 15 minutes, before the wait stops: long enough for a short outage or an hourly rate limit. */
const MAX_FAILED = 30

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Waits until a transaction that was already sent is confirmed. `confirmed` throws when the node gives
 * no usable answer: that is retried, and reported once it keeps happening. Stopping says nothing about the
 * transaction itself, so this throws (the transfer stays "submitted" and can be resumed) and never
 * returns false, which would mean the transaction failed.
 */
export async function waitUntilConfirmed(txId: string, confirmed: () => Promise<boolean>): Promise<true> {
  let failed = 0
  for (let i = 0; i < MAX_CHECKS; i++) {
    try {
      if (await confirmed()) return true
      failed = 0
    } catch (err) {
      failed++
      if (failed >= MAX_FAILED) throw new Error(`Transaction ${txId} was sent, but its confirmation could not be checked for 15 minutes: ${(err as Error).message}. Resume later to go on waiting; it is not sent again.`, { cause: err })
    }
    await sleep(EVERY_MS)
  }
  throw new Error(`Transaction ${txId} is still unconfirmed after 6 hours. Check an explorer; it may have been dropped.`)
}
