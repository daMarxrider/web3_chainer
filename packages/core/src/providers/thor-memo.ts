/** What a deposit's memo has to say: the memo alone decides which asset is paid out and to whom. */
export interface MemoTerms {
  network: string
  /** The network's short codes, each for one asset. */
  shortAssets: Record<string, string>
  /** The asset to pay out, as the pool names it ("ETH.USDC-0XA0B8…"). */
  asset: string
  destination: string
  /** Where a refund may go when the memo names an address for it: the sender. */
  refund: string
  /** The least to be paid out, with the network's 8 decimals. */
  limit: bigint
  /** Most bytes the source chain has room for, if it has a limit. */
  maxBytes?: number
}

/** Hex addresses may differ in upper and lower case; in all others the case counts. */
const sameAddress = (a: string, b: string) => a === b || (/^0x/i.test(b) && a.toLowerCase() === b.toLowerCase())

/** Whether a memo's asset means `asset`: its short code, its full name, or the name with the contract left out or cut to its end. */
function namesAsset(written: string, asset: string, shortAssets: Record<string, string>): boolean {
  if (Object.hasOwn(shortAssets, written)) return shortAssets[written] === asset
  const [name, contract = ''] = written.toUpperCase().split('-')
  const [wantedName, wantedContract = ''] = asset.toUpperCase().split('-')
  return name === wantedName && (!written.includes('-') || (contract !== '' && wantedContract.endsWith(contract)))
}

/**
 * The node's swap memo with the minimum payout filled in, so that the network refunds the deposit instead
 * of paying less. The node is not trusted: a memo that is not the swap asked for is refused.
 *
 * Form: "=:ASSET:DESTINATION[/REFUND][:LIMIT/INTERVAL/QUANTITY]" (https://dev.thorchain.org/concepts/memos.html#swap).
 * Interval and quantity split the swap into parts for a better price.
 */
export function swapMemo(memo: string, terms: MemoTerms): string {
  const refuse = (why: string): never => {
    throw new Error(`Unexpected ${terms.network} memo "${memo}" (${why}); refusing to send`)
  }
  const fields = memo.split(':')
  const [action, asset = '', target = '', split = '0/0/0'] = fields
  const parts = /^0?(\/\d+\/\d+)$/.exec(split)?.[1]
  if (action !== '=' || fields.length > 4 || parts === undefined) return refuse('not a plain swap')
  if (!namesAsset(asset, terms.asset, terms.shortAssets)) return refuse(`it does not pay out ${terms.asset}`)
  const [destination = '', ...refunds] = target.split('/')
  if (!sameAddress(destination, terms.destination)) return refuse('it pays another address than the recipient')
  if (refunds.length > 1 || !refunds.every((a) => sameAddress(a, terms.refund))) return refuse('it sends refunds to another address than the sender')

  const limited = `=:${asset}:${target}:${terms.limit.toString()}`
  // Where there is no room for the split it is left out; the network then decides on one itself.
  const room = (terms.maxBytes ?? Infinity) - limited.length
  return fields.length < 4 || parts.length > room ? limited : limited + parts
}
