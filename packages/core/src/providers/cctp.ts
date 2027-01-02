import { encodeFunctionData, pad, type Address, type Hex } from 'viem'
import { SOLANA_DEVNET_USDC } from '../chains/utxo-coins.ts'
import { evmReader } from '../chains/evm-read.ts'
import { solanaRpc } from '../chains/solana.ts'
import { estimateGasUsd } from '../gastopup.ts'
import { fetchJson } from '../http.ts'
import type { Action, BridgeProvider, Chain, FetchFn, Quote, QuoteRequest, TransferStatus } from '../types.ts'
import { isMinted, mintByHand, type MintTarget } from './cctp-by-hand.ts'
import { FORWARD_HOOK, forwardHookWithSetup, SOLANA_DOMAIN, solanaBurnTransaction, solanaBurnUsd, solanaRecipient } from './cctp-solana.ts'

/**
 * Circle CCTP v2, called directly: USDC is burned on the source chain and minted on the
 * destination by Circle's Forwarding Service, so the wallet never needs gas on the
 * destination chain and the app only ever signs one transaction. The Iris attestation API
 * is public and keyless. Solana's side is in cctp-solana.ts. Terms: see "Third-party terms" in docs/PLAN.md (Circle CCTP).
 */
const IRIS = { mainnet: 'https://iris-api.circle.com', testnet: 'https://iris-api-sandbox.circle.com' }

const TOKEN_MESSENGER = { mainnet: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d', testnet: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA' } as const

interface CctpChain {
  /** The app's chain id: the EVM chain id, or for Solana the id in the chain list. */
  id: number
  /** Circle's domain number for the chain. */
  domain: number
  usdc: string
  testnet: boolean
}

/** Chains where both CCTP v2 and the Forwarding Service are live (Circle's supported-chains page). */
export const CCTP_CHAINS: CctpChain[] = [
  { id: 1, domain: 0, usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', testnet: false },
  { id: 43114, domain: 1, usdc: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', testnet: false },
  { id: 10, domain: 2, usdc: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', testnet: false },
  { id: 42161, domain: 3, usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', testnet: false },
  { id: 8453, domain: 6, usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', testnet: false },
  { id: 137, domain: 7, usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', testnet: false },
  { id: 130, domain: 10, usdc: '0x078D782b760474a361dDA0AF3839290b0EF57AD6', testnet: false },
  { id: 59144, domain: 11, usdc: '0x176211869cA2b568f2A7D4EE941E073a821EE1ff', testnet: false },
  { id: 146, domain: 13, usdc: '0x29219dd400f2Bf60E5a23d13Be72B486D4038894', testnet: false },
  { id: 480, domain: 14, usdc: '0x79A02482A880bCe3F13E09da970dC34dB4cD24D1', testnet: false },
  { id: 1329, domain: 16, usdc: '0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392', testnet: false },
  { id: 50, domain: 18, usdc: '0xfA2958CB79b0491CC627c1557F441eF849Ca8eb1', testnet: false },
  { id: 999, domain: 19, usdc: '0xb88339CB7199b77E23DB6E890353E22632Ba630f', testnet: false },
  { id: 57073, domain: 21, usdc: '0x2D270e6886d130D724215A266106e6832161EAEd', testnet: false },
  { id: 98866, domain: 22, usdc: '0x222365EF19F7947e5484218551B56bb3965Aa7aF', testnet: false },
  { id: 1151111081099710, domain: SOLANA_DOMAIN, usdc: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', testnet: false },
  { id: 11155111, domain: 0, usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', testnet: true },
  { id: 43113, domain: 1, usdc: '0x5425890298aed601595a70AB815c96711a31Bc65', testnet: true },
  { id: 11155420, domain: 2, usdc: '0x5fd84259d66Cd46123540766Be93DFE6D43130D7', testnet: true },
  { id: 421614, domain: 3, usdc: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d', testnet: true },
  { id: 84532, domain: 6, usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', testnet: true },
  { id: 80002, domain: 7, usdc: '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582', testnet: true },
  { id: 1301, domain: 10, usdc: '0x31d0220469e10c4E71834a79b1f276d740d3768F', testnet: true },
  { id: 59141, domain: 11, usdc: '0xFEce4462D57bD51A6A552365A011b95f0E16d9B7', testnet: true },
  { id: 4801, domain: 14, usdc: '0x66145f38cBAC35Ca6F1Dfb4914dF98F1614aeA88', testnet: true },
  { id: 5042002, domain: 26, usdc: '0x3600000000000000000000000000000000000000', testnet: true },
  { id: 1151111081099711, domain: SOLANA_DOMAIN, usdc: SOLANA_DEVNET_USDC, testnet: true },
]

const isSolana = (chain: CctpChain) => chain.domain === SOLANA_DOMAIN
/** Whether an address is the chain's USDC. Letter case only means nothing on EVM chains. */
const isUsdc = (chain: CctpChain, address: string) => (isSolana(chain) ? address === chain.usdc : address.toLowerCase() === chain.usdc.toLowerCase())

const FAST = 1000
const STANDARD = 2000

interface FeeEntry {
  finalityThreshold: number
  /** CCTP protocol fee in basis points of the amount. */
  minimumFee: number
  /** Forwarding Service fee in USDC subunits (6 decimals), by priority. */
  forwardFee: { low: number; med: number; high: number }
}

/** How long an attested burn may wait for its mint before the user is told how to mint it; normally it takes seconds. */
const MINT_OVERDUE_MS = 10 * 60_000

interface IrisMessages {
  messages?: {
    status?: string
    /** The message as the destination chain takes it, in hex. */
    message?: string | null
    /**
     * Circle's API reference shows PENDING and COMPLETE. Its own SDK (@circle-fin/provider-cctp-v2) also has
     * CONFIRMED, sent but not final yet, and FAILED.
     */
    forwardState?: string | null
    /** The mint as sent by Circle; it can be there while the state is still PENDING. */
    forwardTxHash?: string | null
    /** The mint as seen on the destination chain. */
    destinationMintTxHash?: string | null
    decodedMessage?: { destinationDomain?: string } | null
  }[]
}

const burnAbi = [
  {
    type: 'function',
    name: 'depositForBurnWithHook',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'amount', type: 'uint256' },
      { name: 'destinationDomain', type: 'uint32' },
      { name: 'mintRecipient', type: 'bytes32' },
      { name: 'burnToken', type: 'address' },
      { name: 'destinationCaller', type: 'bytes32' },
      { name: 'maxFee', type: 'uint256' },
      { name: 'minFinalityThreshold', type: 'uint32' },
      { name: 'hookData', type: 'bytes' },
    ],
    outputs: [],
  },
] as const

/** Protocol fee (basis points, may be fractional) of an amount, rounded up so maxFee always covers it. */
const protocolFee = (amount: bigint, bps: number) => (amount * BigInt(Math.round(bps * 100)) + 999_999n) / 1_000_000n

interface CctpRaw {
  fromId: number
  maxFee: string
  threshold: number
  /** The fee includes creating the recipient's USDC account on Solana. */
  setup?: boolean
}

function evmBurn(quote: Quote, from: CctpChain, destinationDomain: number, mint: { recipient: Hex; hook: Hex }): Action {
  const { request } = quote
  const raw = quote.raw as CctpRaw
  const messenger = (from.testnet ? TOKEN_MESSENGER.testnet : TOKEN_MESSENGER.mainnet) as Address
  const data = encodeFunctionData({
    abi: burnAbi,
    functionName: 'depositForBurnWithHook',
    args: [request.amount, destinationDomain, mint.recipient, from.usdc as Address, pad('0x', { size: 32 }), BigInt(raw.maxFee), raw.threshold, mint.hook],
  })
  return {
    kind: 'evm-tx',
    chainKey: request.from.chainKey,
    to: messenger,
    data,
    value: 0n,
    approval: { token: from.usdc, spender: messenger, amount: request.amount },
  }
}

/** The burned amount is what the wallet sends; these fees come out of it on the destination chain. */
const feeLimit = (amount: bigint, fee: FeeEntry) => BigInt(fee.forwardFee.med) + protocolFee(amount, fee.minimumFee)

/**
 * What the burn costs on the source chain. On EVM chains the gas of the approval and the burn: about
 * 250 000 used, 300 000 assumed, at the node's current price.
 * Without it there is no quote: counted as $0, the route would look cheaper than it is and could win.
 */
async function burnGasUsd(chains: Chain[], chainKey: string, fetchFn: FetchFn): Promise<number> {
  const chain = chains.find((c) => c.key === chainKey)
  if (!chain) throw new Error(`Unknown chain "${chainKey}"`)
  if (chain.family === 'solana') {
    const burn = await solanaBurnUsd(chain, fetchFn)
    // Test SOL has no price, and costs nothing.
    if (burn === undefined && !chain.testnet) throw new Error(`the cost of the transfer on ${chain.name} is unknown, so there is no quote`)
    return burn ?? 0
  }
  const { usd, why } = await estimateGasUsd(chain, fetchFn, 300_000n)
  if (usd === undefined) throw new Error(`the gas cost on ${chain.name} is unknown, so there is no quote: ${why}`)
  return usd
}

/** Whether a transaction went through on its chain; false while that is not known, also when the node does not answer. */
async function succeeded(chain: Chain, fetchFn: FetchFn, txId: string): Promise<boolean> {
  try {
    if (chain.family !== 'solana') return (await evmReader(chain, fetchFn, { rpc: {} }).getTransactionReceipt({ hash: txId as Hex })).status === 'success'
    const { value } = await solanaRpc(chain.rpcUrls, fetchFn)<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>('getSignatureStatuses', [[txId], { searchTransactionHistory: true }])
    return !!value[0] && !value[0].err && ['confirmed', 'finalized'].includes(value[0].confirmationStatus ?? '')
  } catch {
    // Not mined yet or no answer: asked again with the next status.
    return false
  }
}

export function cctpProvider(fetchFn: FetchFn, chains: Chain[]): BridgeProvider {
  const find = (chainKey: string) => {
    const chain = chains.find((c) => c.key === chainKey)
    return CCTP_CHAINS.find((c) => c.id === chain?.id && chain.family === (isSolana(c) ? 'solana' : 'evm'))
  }
  const chainOf = (chainKey: string) => {
    const chain = chains.find((c) => c.key === chainKey)
    if (!chain) throw new Error(`Chain "${chainKey}" is no longer listed`)
    return chain
  }
  const recipientOnSolana = (request: QuoteRequest, to: CctpChain) => solanaRecipient(chainOf(request.to.chainKey), fetchFn, request.toAddress, to.usdc)

  /** Circle's fees for a transfer. A Solana wallet that never held USDC has no account for it; Circle makes one (`setup`) for a higher fee. */
  const feesFor = async (request: QuoteRequest, from: CctpChain, to: CctpChain) => {
    const setup = isSolana(to) && !(await recipientOnSolana(request, to)).exists
    const url = `${from.testnet ? IRIS.testnet : IRIS.mainnet}/v2/burn/USDC/fees/${String(from.domain)}/${String(to.domain)}?forward=true${setup ? '&includeRecipientSetup=true' : ''}`
    return { fees: await fetchJson<FeeEntry[]>(fetchFn, url), setup }
  }

  /** Where the USDC is minted and the hook that goes with it. On Solana the account is looked up again: it can change after the quote. */
  const mintTarget = async (quote: Quote, to: CctpChain): Promise<{ recipient: Hex; hook: Hex }> => {
    const { request } = quote
    if (!isSolana(to)) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(request.toAddress)) throw new Error('The CCTP destination must be an EVM address')
      return { recipient: pad(request.toAddress as Hex, { size: 32 }), hook: FORWARD_HOOK }
    }
    const { mintRecipient, exists } = await recipientOnSolana(request, to)
    if (exists) return { recipient: mintRecipient, hook: FORWARD_HOOK }
    if (!(quote.raw as CctpRaw).setup) throw new Error('The recipient has no USDC account on Solana any more, and the quoted fee does not cover making one; get a new quote')
    return { recipient: mintRecipient, hook: forwardHookWithSetup(request.toAddress) }
  }

  /** When each burn was first seen attested but not minted. Counted anew after a restart. */
  const attestedAt = new Map<string, number>()
  const isOverdue = (txId: string) => {
    const since = attestedAt.get(txId) ?? Date.now()
    attestedAt.set(txId, since)
    return Date.now() - since >= MINT_OVERDUE_MS
  }

  return {
    name: 'cctp',
    traits: { nonCustodial: true, needsApiKey: false },

    async getQuotes(request: QuoteRequest): Promise<Quote[]> {
      const from = find(request.from.chainKey)
      const to = find(request.to.chainKey)
      if (!from || !to || from.id === to.id || from.testnet !== to.testnet) return []
      if (!isUsdc(from, request.from.address) || !isUsdc(to, request.to.address)) return []

      const { fees, setup } = await feesFor(request, from, to)

      const usable = fees.filter((f) => (f.finalityThreshold === FAST || f.finalityThreshold === STANDARD) && request.amount > feeLimit(request.amount, f))
      if (usable.length === 0) return []
      const gasUsd = await burnGasUsd(chains, request.from.chainKey, fetchFn)
      return usable.map((fee) => {
        const maxFee = feeLimit(request.amount, fee)
        const worstFee = BigInt(fee.forwardFee.high) + protocolFee(request.amount, fee.minimumFee)
        const received = request.amount - maxFee
        const fast = fee.finalityThreshold === FAST
        return {
          provider: 'cctp',
          tool: fast ? 'cctp-fast' : 'cctp-standard',
          request,
          // Circle takes at most maxFee, so a transfer never gets less than the expected amount for the same quote. The forwarding fee moves between
          // quotes, though, so the worst case a run guards against is priced at Circle's "high" fee level.
          toAmount: received,
          toAmountMin: request.amount > worstFee ? request.amount - worstFee : received,
          toAmountUsd: Number(received) / 1e6,
          // Gas of the approval and the burn on the source chain; the forwarding fee is already inside maxFee.
          costUsd: gasUsd,
          etaSeconds: fast ? 30 : 1200,
          viaSymbols: ['USDC'],
          raw: { fromId: from.id, toId: to.id, maxFee: maxFee.toString(), threshold: fee.finalityThreshold, setup },
          statusRef: { srcDomain: from.domain, testnet: from.testnet ? 1 : 0, expected: received.toString() },
        }
      })
    },

    async buildActions(quote: Quote): Promise<Action[]> {
      const { request } = quote
      const raw = quote.raw as CctpRaw
      const from = CCTP_CHAINS.find((c) => c.id === raw.fromId)!
      const to = find(request.to.chainKey)!
      const target = await mintTarget(quote, to)
      if (!isSolana(from)) return [evmBurn(quote, from, to.domain, target)]
      const transaction = await solanaBurnTransaction(chainOf(request.from.chainKey), fetchFn, {
        owner: request.fromAddress,
        mint: from.usdc,
        amount: request.amount,
        destinationDomain: to.domain,
        recipient: request.toAddress as Hex,
        maxFee: BigInt(raw.maxFee),
        finality: raw.threshold,
      })
      return [{ kind: 'solana-tx', chainKey: request.from.chainKey, transaction }]
    },

    async getStatus(txId, ref): Promise<TransferStatus> {
      const host = ref.testnet ? IRIS.testnet : IRIS.mainnet
      const messageUrl = `${host}/v2/messages/${ref.srcDomain}?transactionHash=${txId}`
      let body: IrisMessages
      try {
        body = await fetchJson<IrisMessages>(fetchFn, messageUrl)
      } catch (err) {
        // Iris answers 404 until it has seen the burn: that is the normal first state, not an error.
        const text = (err as Error).message
        return { state: 'pending', detail: /responded 404\b/.test(text) ? 'Waiting for Circle to see the burn' : `Could not reach Circle (${text}); trying again` }
      }
      const message = body.messages?.[0]
      if (!message) return { state: 'pending', detail: 'Waiting for Circle to see the burn' }
      const state = message.forwardState?.toUpperCase()
      const mint = message.destinationMintTxHash ?? message.forwardTxHash ?? undefined
      const done: TransferStatus = { state: 'done', detail: 'Minted by the Forwarding Service', destTxId: mint }

      const to = CCTP_CHAINS.find((c) => String(c.domain) === message.decodedMessage?.destinationDomain && c.testnet === !!ref.testnet)
      const chain = chains.find((c) => c.id === to?.id)
      const target: MintTarget | undefined = chain && to && { chain, domain: to.domain, usdc: to.usdc }
      const mintedAnyway = async () => !!target && (await isMinted(fetchFn, target, message.message))
      const byHand: TransferStatus = { state: 'done', detail: 'Minted on the destination chain' }

      if (state === 'FAILED') {
        // Somebody may have minted it since. What Circle names here can be its own failed try, so the chain decides.
        if (chain && message.destinationMintTxHash && (await succeeded(chain, fetchFn, message.destinationMintTxHash))) return { ...byHand, destTxId: message.destinationMintTxHash }
        if (await mintedAnyway()) return byHand
        return { state: 'failed', detail: `Circle's Forwarding Service reported a failure. The USDC is burned but not lost: it can still be minted by hand. ${mintByHand(target, messageUrl, message.message)}` }
      }
      if (state === 'COMPLETE' || message.destinationMintTxHash) return done

      let detail = message.status === 'complete' ? 'Attested; waiting for the mint on the destination chain' : 'Waiting for the attestation'
      // Any other state with a transaction, also one Circle adds later: the destination chain decides, so it cannot wait for ever.
      if (mint && state !== 'PENDING') {
        if (chain && (await succeeded(chain, fetchFn, mint))) return done
        detail = `${state ? `Circle reports the mint as "${state}"` : 'Circle has sent the mint'}; waiting until it is confirmed on ${chain?.name ?? 'the destination chain'}`
      }
      if (message.status !== 'complete' || !isOverdue(txId)) return { state: 'pending', detail }
      if (await mintedAnyway()) return byHand
      return { state: 'pending', detail: `${detail}. That takes unusually long. It can still come, but need not be waited for: the USDC can also be minted by hand. ${mintByHand(target, messageUrl, message.message)}` }
    },
  }
}
