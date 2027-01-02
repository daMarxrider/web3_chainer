/**
 * A chain on which two identical transfers can turn out to be one transaction, for tests of who owns it.
 * The adapter signs and broadcasts through the app's own `signThenBroadcast`.
 */
import { signThenBroadcast } from '../packages/core/src/chains/sending.ts'
import { NeverLandedError, ReplacedError, type BridgeProvider, type Chain, type ChainAdapter, type Signer } from '../packages/core/src/index.ts'
import { quoteOf, requestOf, token } from './kit.ts'

/** What is on the chain, in order: each entry is one payment. */
export interface Ledger {
  mined(): string[]
  /** Throws when the transaction is there already. */
  add(id: string): void
}

/**
 * "nonce": the same nonce and fees give the same transaction; "fees": the same nonce, but each transfer has
 * fees of its own; "blockhash": as on Solana, every transfer gives the same transaction for a while.
 */
export type Kind = 'nonce' | 'fees' | 'blockhash'
/** Where a transfer can be held up, or its app be killed. */
export type Gate = 'signed' | 'broadcast' | 'answer' | 'confirm'

const CHAIN: Chain = { family: 'evm', key: 'a', id: 1, name: 'A', nativeSymbol: 'ETH', rpcUrls: [], testnet: true }
const nonceOf = (id: string) => Number(id.split('/')[0])

export function twinAdapter(ledger: Ledger, kind: Kind, name: string, pass: (gate: Gate) => Promise<void> = () => Promise.resolve()): ChainAdapter {
  const broadcast = async (id: string) => {
    await pass('broadcast')
    if (kind !== 'blockhash' && ledger.mined().length > nonceOf(id)) throw new Error('nonce too low')
    ledger.add(id)
    await pass('answer')
  }
  return signThenBroadcast(broadcast, {
    chain: CHAIN,
    validateAddress: () => true,
    getBalances: () => Promise.resolve([]),
    prepare: () => Promise.resolve(),
    sendCost: () => Promise.resolve(1n),
    async sign() {
      const id = kind === 'blockhash' ? 'same' : `${String(ledger.mined().length)}/${kind === 'fees' ? name : 'same'}`
      await pass('signed')
      return id
    },
    identify: (id) => ({ txId: id }),
    async waitForConfirmation(id, _, isOfAnother) {
      await pass('confirm')
      if (ledger.mined().includes(id)) return true
      const other = kind === 'blockhash' ? undefined : ledger.mined()[nonceOf(id)]
      if (other === undefined) throw new Error('it is in no block yet')
      if (await isOfAnother?.(other)) throw new NeverLandedError('the other one took its place')
      throw new ReplacedError(other)
    },
  })
}

export const TWIN_QUOTE = quoteOf(requestOf(token('a', 'USDC'), token('b', 'USDC'), 1000n))
export const TWIN_SIGNER = {} as Signer
export const TWIN_BRIDGE: BridgeProvider = {
  name: TWIN_QUOTE.provider,
  traits: { nonCustodial: true, needsApiKey: false },
  getQuotes: () => Promise.resolve([]),
  buildActions: () => Promise.resolve([{ kind: 'evm-tx', chainKey: 'a', to: '0x1', data: '0x', value: 0n }]),
  getStatus: () => Promise.resolve({ state: 'done' }),
}
