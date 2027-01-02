import type { Account } from 'viem'

export type FetchFn = typeof fetch
export type Prefer = 'cheapest' | 'fastest'

/** Chain families; each has one ChainAdapter. More are added per milestone. */
export type ChainFamily = 'evm' | 'solana' | 'bitcoin'

export interface Chain {
  family: ChainFamily
  /** Short unique key, e.g. "arb". */
  key: string
  /** Native chain id (EVM chain id). For other families the id LI.FI uses, or one made up here for test networks. */
  id: number
  name: string
  nativeSymbol: string
  /** Price of the chain's own coin in USD, when the source of the chain list knows it. Used to price gas. */
  nativePriceUsd?: number
  /** JSON-RPC endpoints (EVM, Solana) or Esplora-compatible REST endpoints (Bitcoin family). */
  rpcUrls: string[]
  /** Multicall3 contract, used to read many balances in one request. */
  multicall?: string
  /** LI.FI's contract on an EVM chain, as its chain list names it: its transactions go there. */
  lifiContract?: string
  testnet: boolean
}

export interface Token {
  chainKey: string
  /** Contract address; the zero address means the chain's native coin. */
  address: string
  symbol: string
  decimals: number
  priceUsd?: number
  /** Full name, when the token list gives one. */
  name?: string
  /** LI.FI's token screening: "flagged" tokens are not offered or sent. */
  screening?: 'verified' | 'flagged' | 'unverified'
}

export interface QuoteRequest {
  from: Token
  to: Token
  /** Amount of `from` in its smallest unit. */
  amount: bigint
  fromAddress: string
  toAddress: string
  /** Fraction, e.g. 0.005 for 0.5 %. */
  slippage: number
}

/** A thing to sign and send. Plain data: providers build these, adapters execute them. */
export interface EvmTxAction {
  kind: 'evm-tx'
  chainKey: string
  to: string
  data: string
  value: bigint
  gasLimit?: bigint
  /** ERC-20 allowance that must exist before the transaction is sent. */
  approval?: { token: string; spender: string; amount: bigint }
}
/** A finished Solana transaction (base64, versioned) that still needs the wallet's signature. */
export interface SolanaTxAction {
  kind: 'solana-tx'
  chainKey: string
  transaction: string
}
/** Plain Solana transfer of SOL or an SPL token to a deposit address, with an optional memo. */
export interface SolanaTransferAction {
  kind: 'solana-transfer'
  chainKey: string
  to: string
  /** SPL token mint; absent for SOL. */
  mint?: string
  amount: bigint
  memo?: string
}
/** A PSBT (hex) prepared by a route source; the wallet signs the inputs it owns and broadcasts. */
export interface UtxoPsbtAction {
  kind: 'utxo-psbt'
  chainKey: string
  psbt: string
  /** What the user means to send; the adapter refuses a PSBT that pays anyone else more than this. */
  to: string
  amount: bigint
}
/** Send coins to an address, optionally with an OP_RETURN memo (THORChain, Maya). The adapter picks inputs. */
export interface UtxoSendAction {
  kind: 'utxo-send'
  chainKey: string
  to: string
  amount: bigint
  memo?: string
}
export type Action = EvmTxAction | SolanaTxAction | SolanaTransferAction | UtxoPsbtAction | UtxoSendAction

export interface Quote {
  provider: string
  /** Bridge or exchange the provider would use, e.g. "across". */
  tool: string
  request: QuoteRequest
  toAmount: bigint
  /**
   * Worst case after slippage. `buildActions` reads it when called, not from the quote's `raw`: a run may have
   * raised it to `confirmedMin`.
   */
  toAmountMin: bigint
  /** The worst case the user confirmed, set by the run. A transaction that does not promise at least this is not sent. */
  confirmedMin?: bigint
  toAmountUsd?: number
  /** Gas and fees paid on top of the amount sent (fees already deducted from toAmount are not repeated). */
  costUsd: number
  /** Expected loss from price movement before the swap settles (thin liquidity), in USD. Counts against the route when ranking. */
  riskUsd?: number
  etaSeconds: number
  /** Symbols of every token the route passes through, for the avoid list. */
  viaSymbols: string[]
  /** Provider-specific data needed to build the transaction when the quote is executed. */
  raw: unknown
  /** Opaque data the provider needs later to look up the transfer status. */
  statusRef: Record<string, string | number>
}

export type TransferState = 'pending' | 'done' | 'failed'
export interface TransferStatus {
  state: TransferState
  detail?: string
  receivedAmount?: bigint
  destTxId?: string
  /**
   * Set with "failed", and only when it is certain that the money is back in the sender's wallet in the
   * coin that was sent. Without it a failed transfer is never started again.
   */
  returned?: boolean
}

export interface ProviderTraits {
  /** The service never holds the user's funds. Providers without this are refused. */
  nonCustodial: boolean
  /** Needs an API key, i.e. an account with the service. Off unless the user supplies a key. */
  needsApiKey: boolean
}

/** What the engine hands a self-driving provider (one that runs a multi-step swap itself). */
export interface RunContext {
  signer: Signer
  adapterFor(chainKey: string): ChainAdapter
  /** Progress the provider saved earlier for this transfer; set when resuming. */
  state?: Record<string, unknown>
  /**
   * Writes progress to the journal. A `txId` means money has left (or is about to leave) the
   * wallet and moves the transfer to "submitted", so it can be resumed after a crash. Call it
   * with the id before sending, not after.
   */
  checkpoint(patch: { txId?: string; state?: Record<string, unknown> }): Promise<void>
  /**
   * Must be asked right before each step that signs something, and before progress is saved after a long
   * wait. Throws when another window or process has taken the run over: then nothing may be sent any more.
   */
  beforeSign(): Promise<void>
  say(message: string): void
}

export interface BridgeProvider {
  name: string
  traits: ProviderTraits
  getQuotes(request: QuoteRequest, prefer: Prefer): Promise<Quote[]>
  /** Turns a quote into the transactions to sign. Called only when the quote is executed. */
  buildActions(quote: Quote): Promise<Action[]>
  getStatus(txId: string, statusRef: Quote['statusRef']): Promise<TransferStatus>
  /**
   * Self-driving providers (SDK swaps with several steps over time: open, pay, wait, claim or
   * refund) run the whole transfer here instead of through buildActions and getStatus.
   */
  run?(quote: Quote, ctx: RunContext): Promise<TransferStatus>
  /** Continues a run that stopped after its first checkpoint with a txId; `ctx.state` holds what `run` saved. */
  resume?(ctx: RunContext): Promise<TransferStatus>
}

/**
 * Keys able to sign. `evm` always exists. `seed` (the BIP-39 seed) exists for seed-phrase
 * wallets only; the other families derive their keys from it, so a wallet made from a single
 * imported EVM private key cannot use them.
 */
export interface Signer {
  evm: Account
  seed?: Uint8Array
}

/** What an adapter needs later to tell whether a transaction it sent can still land. Kept in the journal. */
export type SentDetails = Record<string, string | number>

/** A signed transaction that is about to be broadcast: the id it will have on the chain, and what to keep of it. */
export interface SentTransaction {
  txId: string
  details?: SentDetails
}

/** Writes down a signed transaction. Awaited before the broadcast: when it throws, nothing is sent. */
export type KeepSent = (sent: SentTransaction) => Promise<void>

export interface ChainAdapter {
  chain: Chain
  validateAddress(address: string): boolean
  /** Balances in smallest units, in the same order as `tokens`. */
  getBalances(address: string, tokens: Token[]): Promise<bigint[]>
  /** Anything needed before the main transaction (token approvals). Each transaction it sends is given to `keep` first, as in `send`. */
  prepare(action: Action, signer: Signer, onEvent: (message: string) => void, keep?: KeepSent): Promise<void>
  /**
   * Signs and broadcasts; returns the transaction id. Throws a NotSentError only when it is certain that nothing
   * went out. Waits for `keep` before broadcasting, so that the id is known whatever happens afterwards.
   */
  send(action: Action, signer: Signer, keep?: KeepSent): Promise<string>
  /**
   * What one bridge or swap transaction from `address` costs at the current fee, in smallest units of the
   * chain's own coin, estimated on the high side. Throws when the fee cannot be read.
   */
  sendCost(address: string): Promise<bigint>
  /**
   * Resolves true once confirmed, false if the transaction reverted for good. Throws a NeverLandedError when it is certain
   * that it cannot land any more, and a ReplacedError when one that does the same took its place. Any other
   * error leaves open what becomes of it. `details` is what `send` kept; absent for older journal entries.
   * `isOfAnother` tells whether a transaction is the payment of another transfer: that one never counts as a replacement.
   */
  waitForConfirmation(txId: string, details?: SentDetails, isOfAnother?: (txId: string) => Promise<boolean>): Promise<boolean>
}

/** Minimal key/value persistence so core runs in Node and in a webview. */
export interface Store {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  keys(prefix: string): Promise<string[]>
  /** How long a write may take until other windows see it (local storage). Absent when they see it at once (files). */
  settleMs?: number
}
