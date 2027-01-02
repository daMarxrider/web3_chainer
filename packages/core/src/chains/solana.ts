import { getAddMemoInstruction } from '@solana-program/memo'
import { getTransferSolInstruction } from '@solana-program/system'
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token'
import {
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromPrivateKeyBytes,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  isAddress,
  lamports,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
} from '@solana/kit'
import { solanaSecretKey } from '../derive.ts'
import { NeverLandedError, NotSentError } from '../errors.ts'
import { isNative } from '../tokens.ts'
import type { Chain, ChainAdapter, FetchFn, Signer } from '../types.ts'
import { signThenBroadcast } from './sending.ts'
import { askEveryNode, outcomeOf, solanaSentDetails, type SignatureStatus } from './solana-confirmation.ts'

/** Token-2022 (token extensions) program; classic SPL tokens use TOKEN_PROGRAM_ADDRESS. */
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' as Address

interface RpcReply<T> {
  result?: T
  error?: { code: number; message: string }
}

/** The node ran the transaction before forwarding it, it failed there, and the node dropped it (Solana RPC error codes). */
const PREFLIGHT_FAILED = -32002
/** The same error code when the chain has the very transaction already: then it did go out. */
const ALREADY_ON_CHAIN = /already been processed|AlreadyProcessed/i

/** Minimal JSON-RPC client that tries each endpoint in turn. */
export function solanaRpc(urls: string[], fetchFn: FetchFn) {
  return async function call<T>(method: string, params: unknown[] = []): Promise<T> {
    let last: Error | undefined
    for (const url of urls) {
      try {
        const res = await fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        const body = (await res.json().catch(() => ({}))) as RpcReply<T>
        // A host that turns the request away (PublicNode answers 403 to token account lookups) says nothing about the chain: ask the next one.
        if (body.error && !res.ok) throw new Error(`${new URL(url).host} responded ${String(res.status)}: ${body.error.message}`)
        if (body.error) {
          // A failed trial run means this node did not pass the transaction on. An endpoint asked before it still may have.
          const refused = body.error.code === PREFLIGHT_FAILED && !last && !ALREADY_ON_CHAIN.test(JSON.stringify(body.error))
          // A reply from the chain (bad transaction, ...) is final; another endpoint would say the same.
          throw Object.assign(refused ? new NotSentError(body.error.message) : new Error(body.error.message), { final: true })
        }
        if (!res.ok || body.result === undefined) throw new Error(`${new URL(url).host} responded ${res.status}`)
        return body.result
      } catch (err) {
        if ((err as { final?: boolean }).final) throw err
        last = err as Error
      }
    }
    throw last ?? new Error('No RPC endpoint')
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * The network fee is a few thousand lamports; the rest covers opening a token account (2 039 280) and the
 * minimum a wallet has to keep (890 880).
 */
const SEND_LAMPORTS = 3_000_000n

export function solanaAdapter(chain: Chain, opts: { fetch: FetchFn; rpcUrl?: string }): ChainAdapter {
  const urls = opts.rpcUrl ? [opts.rpcUrl] : chain.rpcUrls
  if (urls.length === 0) throw new Error(`No RPC endpoint known for ${chain.name}; set one with "chainer config rpc ${chain.key} <url>"`)
  const rpc = solanaRpc(urls, opts.fetch)

  const keyPair = async (signer: Signer) => {
    if (!signer.seed) throw new Error('This wallet has no Solana key: it was made from a single EVM private key')
    return createKeyPairSignerFromPrivateKeyBytes(solanaSecretKey(signer.seed))
  }

  const broadcast = async (wire: string): Promise<string> =>
    rpc<string>('sendTransaction', [wire, { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 5 }])

  return signThenBroadcast(broadcast, {
    chain,
    validateAddress: (a) => isAddress(a),

    async getBalances(owner, tokens) {
      const wantsSol = tokens.some(isNative)
      const [sol, classic, extended] = await Promise.all([
        wantsSol ? rpc<{ value: number }>('getBalance', [owner, { commitment: 'confirmed' }]) : { value: 0 },
        tokens.length > (wantsSol ? 1 : 0) ? tokenBalances(owner, TOKEN_PROGRAM_ADDRESS) : new Map<string, bigint>(),
        tokens.length > (wantsSol ? 1 : 0) ? tokenBalances(owner, TOKEN_2022) : new Map<string, bigint>(),
      ])
      return tokens.map((t) => (isNative(t) ? BigInt(sol.value) : (classic.get(t.address) ?? 0n) + (extended.get(t.address) ?? 0n)))
    },

    async prepare() {},

    async sign(action, signer) {
      const payer = await keyPair(signer)
      if (action.kind === 'solana-tx') {
        const bytes = getBase64Encoder().encode(action.transaction)
        const tx = getTransactionDecoder().decode(bytes)
        if (!(payer.address in tx.signatures)) throw new Error('The route asks for a signature from an address that is not this wallet; refusing to sign')
        const signed = await partiallySignTransaction([payer.keyPair], tx)
        return getBase64EncodedWireTransaction(signed)
      }
      if (action.kind !== 'solana-transfer') throw new Error(`Solana cannot run a "${action.kind}" action`)

      const destination = address(action.to)
      const instructions: Instruction[] = []
      if (!action.mint) {
        instructions.push(getTransferSolInstruction({ source: payer, destination, amount: lamports(action.amount) }))
      } else {
        const mint = address(action.mint)
        const mintInfo = await rpc<{ value: { owner: string; data: { parsed: { info: { decimals: number } } } } | null }>('getAccountInfo', [action.mint, { encoding: 'jsonParsed' }])
        if (!mintInfo.value) throw new Error(`Token ${action.mint} does not exist on ${chain.name}`)
        const tokenProgram = mintInfo.value.owner as Address
        const [source] = await findAssociatedTokenPda({ owner: payer.address, mint, tokenProgram })
        const [target] = await findAssociatedTokenPda({ owner: destination, mint, tokenProgram })
        instructions.push(
          getCreateAssociatedTokenIdempotentInstruction({ payer, ata: target, owner: destination, mint, tokenProgram }),
          getTransferCheckedInstruction(
            { source, mint, destination: target, authority: payer, amount: action.amount, decimals: mintInfo.value.data.parsed.info.decimals },
            { programAddress: tokenProgram },
          ),
        )
      }
      if (action.memo) instructions.push(getAddMemoInstruction({ memo: action.memo }))

      const { value: blockhash } = await rpc<{ value: Parameters<typeof setTransactionMessageLifetimeUsingBlockhash>[0] }>('getLatestBlockhash', [{ commitment: 'confirmed' }])
      const message = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(payer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
        (m) => appendTransactionMessageInstructions(instructions, m),
      )
      const signed = await signTransactionMessageWithSigners(message)
      return getBase64EncodedWireTransaction(signed)
    },

    async identify(transaction) {
      const txId = getSignatureFromTransaction(getTransactionDecoder().decode(getBase64Encoder().encode(transaction)))
      return { txId, details: await solanaSentDetails(rpc, transaction) }
    },

    sendCost: () => Promise.resolve(SEND_LAMPORTS),

    async waitForConfirmation(txId, details) {
      // A transaction that never lands stops being valid after about 90 seconds; wait a bit longer than that.
      for (let i = 0; i < 80; i++) {
        const { value } = await rpc<{ value: SignatureStatus[] }>('getSignatureStatuses', [[txId], { searchTransactionHistory: true }])
        const status = value[0]
        const outcome = outcomeOf(status)
        if (outcome !== undefined) return outcome
        // Every 20 seconds only, as it takes several requests.
        const elsewhere = !status && i % 10 === 0 ? await askEveryNode(urls, opts.fetch, txId, details) : 'unclear'
        if (typeof elsewhere === 'boolean') return elsewhere
        if (elsewhere === 'gone') {
          throw new NeverLandedError(`The transaction ${txId} never landed on ${chain.name} and no longer can, as its blockhash has expired. The funds did not leave the wallet`)
        }
        await sleep(2000)
      }
      throw new Error(`Transaction ${txId} was not seen on ${chain.name} after waiting; it may not have been accepted. Check an explorer before sending again.`)
    },
  })

  async function tokenBalances(owner: string, programId: string): Promise<Map<string, bigint>> {
    const { value } = await rpc<{ value: { account: { data: { parsed: { info: { mint: string; tokenAmount: { amount: string } } } } } }[] }>('getTokenAccountsByOwner', [
      owner,
      { programId },
      { encoding: 'jsonParsed', commitment: 'confirmed' },
    ])
    const sums = new Map<string, bigint>()
    for (const { account } of value) {
      const { mint, tokenAmount } = account.data.parsed.info
      sums.set(mint, (sums.get(mint) ?? 0n) + BigInt(tokenAmount.amount))
    }
    return sums
  }
}
