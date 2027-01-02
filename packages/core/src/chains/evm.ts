import {
  BaseError,
  ContractFunctionExecutionError,
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  fallback,
  http,
  isAddress,
  InsufficientFundsError,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { NotSentError } from '../errors.ts'
import type { Chain, ChainAdapter, FetchFn } from '../types.ts'
import { confirmEvmTransaction, evmSentDetails } from './evm-confirmation.ts'

/**
 * Passes requests on and remembers how every broadcast was answered, so a failed send can tell
 * "did not go out" (nothing was broadcast, or each node refused it for lack of coin) from "unclear".
 * `onSigned` gets the signed transaction before each broadcast.
 */
function watchBroadcasts(fetchFn: FetchFn, onSigned: (signed: Hex) => void): { fetch: FetchFn; notSent: () => boolean } {
  const refused: boolean[] = []
  return {
    fetch: async (input, init) => {
      if (typeof init?.body !== 'string' || !init.body.includes('"eth_sendRawTransaction"')) return fetchFn(input, init)
      onSigned((JSON.parse(init.body) as { params: [Hex] }).params[0])
      const attempt = refused.push(false) - 1
      const res = await fetchFn(input, init)
      refused[attempt] = InsufficientFundsError.nodeMessage.test(await res.clone().text())
      return res
    },
    notSent: () => refused.every(Boolean),
  }
}

/** Gas units assumed for a bridge deposit or a swap paid in the chain's own coin. */
const SEND_GAS_UNITS = 300_000n

export function evmAdapter(chain: Chain, opts: { fetch: FetchFn; rpcUrl?: string }): ChainAdapter {
  const urls = opts.rpcUrl ? [opts.rpcUrl] : chain.rpcUrls
  if (urls.length === 0) throw new Error(`No RPC endpoint known for ${chain.name}; set one with "chainer config rpc ${chain.key} <url>"`)

  const viemChain = defineChain({
    id: chain.id,
    name: chain.name,
    nativeCurrency: { name: chain.nativeSymbol, symbol: chain.nativeSymbol, decimals: 18 },
    rpcUrls: { default: { http: urls } },
    contracts: chain.multicall ? { multicall3: { address: chain.multicall as Address } } : undefined,
  })
  const transportOver = (fetchFn: FetchFn) => fallback(urls.map((url) => http(url, { fetchFn })))
  const transport = transportOver(opts.fetch)
  const client = createPublicClient({ chain: viemChain, transport })
  const each = urls.map((url) => createPublicClient({ chain: viemChain, transport: http(url, { fetchFn: opts.fetch, batch: true }) }))

  return {
    chain,
    validateAddress: (address) => isAddress(address),

    async getBalances(address, tokens) {
      const owner = address as Address
      const erc20 = tokens.filter((t) => t.address.toLowerCase() !== zeroAddress)
      const [native, results] = await Promise.all([
        tokens.length > erc20.length ? client.getBalance({ address: owner }) : 0n,
        erc20.length === 0
          ? []
          : client.multicall({
              allowFailure: true,
              contracts: erc20.map((t) => ({ address: t.address as Address, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }) as const),
            }),
      ])
      let i = 0
      return tokens.map((t) => {
        if (t.address.toLowerCase() === zeroAddress) return native
        const r = results[i++]!
        return r.status === 'success' ? (r.result as bigint) : zeroIfRefused(r.error, chain)
      })
    },

    async prepare(action, signer, onEvent) {
      if (action.kind !== 'evm-tx' || !action.approval) return
      const wallet = createWalletClient({ account: signer.evm, chain: viemChain, transport })
      const token = action.approval.token as Address
      const spender = action.approval.spender as Address
      const allowance = await client.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [signer.evm.address, spender] })
      if (allowance >= action.approval.amount) return

      const approve = async (amount: bigint) => {
        const hash = await wallet.writeContract({ address: token, abi: erc20Abi, functionName: 'approve', args: [spender, amount] })
        const receipt = await client.waitForTransactionReceipt({ hash })
        if (receipt.status !== 'success') throw new Error(`Token approval reverted (${hash})`)
      }
      // Some tokens (USDT on Ethereum) refuse to change a non-zero allowance directly.
      if (allowance > 0n) {
        onEvent('Resetting existing token allowance')
        await approve(0n)
      }
      onEvent('Approving the bridge contract to spend the token')
      await approve(action.approval.amount)
    },

    async send(action, signer, keep) {
      if (action.kind !== 'evm-tx') throw new NotSentError(`An EVM chain cannot run a "${action.kind}" action`)
      const watch = watchBroadcasts(opts.fetch, (signed) => keep?.(evmSentDetails(action, signer.evm.address, signed)))
      const wallet = createWalletClient({ account: signer.evm, chain: viemChain, transport: transportOver(watch.fetch) })
      try {
        return await wallet.sendTransaction({ to: action.to as Address, data: action.data as Hex, value: action.value, gas: action.gasLimit })
      } catch (err) {
        if (watch.notSent()) throw new NotSentError((err as Error).message, { cause: err })
        throw err
      }
    },

    async sendCost() {
      return (await client.getGasPrice()) * SEND_GAS_UNITS
    },

    waitForConfirmation: (txId, details, isOfAnother) => confirmEvmTransaction({ any: client, each }, txId as Hex, details, isOfAnother),
  }
}

/**
 * The balance of a token whose read failed. Only a token contract that itself refuses "balanceOf" counts as
 * holding nothing (it cannot be moved either). When the node failed, the balance is unknown, and that is an error.
 */
function zeroIfRefused(error: Error, chain: Chain): bigint {
  // viem gives the error of the whole batch ("aggregate3") to every token in it.
  if (error instanceof ContractFunctionExecutionError && error.functionName === 'balanceOf') return 0n
  throw new Error(`The token balances on ${chain.name} could not be read: ${error instanceof BaseError ? error.shortMessage : error.message}`, { cause: error })
}
