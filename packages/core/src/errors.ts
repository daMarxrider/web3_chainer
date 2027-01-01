/**
 * Thrown by a chain adapter's `waitForConfirmation` only when it is certain that the sent transaction is not
 * on the chain and never can be, so that the money is still in the wallet. The transfer may then start again.
 */
export class NeverLandedError extends Error {}

/**
 * Thrown by a chain adapter's `send` only when it is certain that the transaction did not go out:
 * something failed before broadcasting, or every node that was asked refused it outright. Any other
 * error leaves open whether it went out, and the transfer is then never sent again automatically.
 */
export class NotSentError extends Error {}
