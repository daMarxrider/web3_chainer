import type { Settings } from './settings.ts'
import type { Token } from './types.ts'

const usd = (n: number) => `$${n.toFixed(2)}`

/**
 * Why the user's limit per transfer (`maxUsdPerTransfer`) forbids sending this, or undefined when it does
 * not. `quotedUsd` is what the quote says arrives: it counts when it is higher than the token's own price,
 * which may be old, and it stands in when the token has none. A value nobody knows cannot be under a limit.
 */
export function limitProblem(settings: Settings, token: Token, amount: bigint, quotedUsd?: number): string | undefined {
  const limit = settings.maxUsdPerTransfer
  if (limit === null) return undefined
  // Price lists write 0 for a price they do not know.
  const own = token.priceUsd ? (Number(amount) / 10 ** token.decimals) * token.priceUsd : 0
  const value = Math.max(own, quotedUsd ?? 0)
  if (value === 0) return `The value of this ${token.symbol} transfer is unknown, so it cannot be checked against your limit of ${usd(limit)}; nothing was sent`
  return value > limit ? `This transfer is worth about ${usd(value)}, above your limit of ${usd(limit)}; nothing was sent` : undefined
}

/** Throws when the limit per transfer forbids sending this. */
export function checkTransferLimit(settings: Settings, token: Token, amount: bigint, quotedUsd?: number): void {
  const problem = limitProblem(settings, token, amount, quotedUsd)
  if (problem) throw new Error(problem)
}
