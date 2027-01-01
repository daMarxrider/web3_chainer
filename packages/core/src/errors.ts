/**
 * Thrown by a chain adapter's `waitForConfirmation` only when it is certain that the sent transaction is not
 * on the chain and never can be, so that the money is still in the wallet. The transfer may then start again.
 */
export class NeverLandedError extends Error {}

/** Thrown by `waitForConfirmation` when another transaction that does the same took the place of the sent one (a speed-up). */
export class ReplacedError extends Error {
  readonly txId: string
  constructor(txId: string) {
    super(`Replaced by transaction ${txId}`)
    this.txId = txId
  }
}

/**
 * Thrown by a chain adapter's `send` only when it is certain that the transaction did not go out:
 * something failed before broadcasting, or every node that was asked refused it outright. Any other
 * error leaves open whether it went out, and the transfer is then never sent again automatically.
 */
export class NotSentError extends Error {}

/** The run is being carried out somewhere else, so this side must leave it alone: sign nothing and write nothing. */
export class RunBusyError extends Error {}
