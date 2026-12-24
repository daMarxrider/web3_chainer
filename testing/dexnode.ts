/** A fake EVM node that holds Uniswap v3 style pools, for the tests of the direct exchange providers. */
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, multicall3Abi, parseAbi, type Address, type Hex } from 'viem'
import type { FetchFn } from '../packages/core/src/index.ts'
import { bodyText, jsonResponse, ZERO_ADDRESS } from './kit.ts'

export interface FakePool {
  a: string
  b: string
  fee: number
  liquidity: bigint | number
  /** Units of `b` per unit of `a`; the other direction is its inverse. */
  rate: number
}
export interface FakeNode {
  factory: string
  wrapped: string
  router: string
  quoter: string
  pools: FakePool[]
  gasPrice?: bigint
  receipt?: unknown
  /** The node refuses every request with this error. */
  down?: string
}

const abi = parseAbi([
  'function factory() view returns (address)',
  'function WETH9() view returns (address)',
  'function getPool(address, address, uint24) view returns (address)',
  'function liquidity() view returns (uint128)',
  'function quoteExactInput(bytes path, uint256 amountIn) returns (uint256, uint160[], uint32[], uint256)',
])
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const poolAddress = (index: number): Address => `0x${String(index + 1).padStart(40, 'a')}`

/** Splits a v3 path into its hops. */
export function hopsOf(path: Hex): { from: string; fee: number; to: string }[] {
  const hex = path.slice(2)
  const hops = []
  for (let i = 0; i + 86 <= hex.length; i += 46) hops.push({ from: `0x${hex.slice(i, i + 40)}`, fee: parseInt(hex.slice(i + 40, i + 46), 16), to: `0x${hex.slice(i + 46, i + 86)}` })
  return hops
}

/** Answers the contract reads of a swap; undefined for anything that is not one or that reverts. */
export function dexReader(node: FakeNode): { read: (target: string, data: Hex) => Hex | undefined; quoted: string[] } {
  const quoted: string[] = []
  const find = (from: string, to: string, fee: number) => node.pools.findIndex((p) => p.fee === fee && ((same(p.a, from) && same(p.b, to)) || (same(p.a, to) && same(p.b, from))))

  function quote(path: Hex, amount: bigint): Hex | undefined {
    quoted.push(path)
    let out = Number(amount)
    for (const hop of hopsOf(path)) {
      const pool = node.pools[find(hop.from, hop.to, hop.fee)] as FakePool | undefined
      if (!pool) return undefined
      out *= (same(pool.a, hop.from) ? pool.rate : 1 / pool.rate) * (1 - hop.fee / 1e6)
    }
    return encodeFunctionResult({ abi, functionName: 'quoteExactInput', result: [BigInt(Math.floor(out)), [], [], 100_000n] })
  }

  function read(target: string, data: Hex): Hex | undefined {
    const call = decodeFunctionData({ abi, data })
    if (call.functionName === 'liquidity') return encodeAbiParameters([{ type: 'uint128' }], [BigInt(node.pools[Number.parseInt(target.replace(/^0xa+/i, ''), 10) - 1].liquidity)])
    if (call.functionName === 'getPool') {
      const index = find(...call.args)
      return encodeAbiParameters([{ type: 'address' }], [index < 0 ? ZERO_ADDRESS : poolAddress(index)])
    }
    if (call.functionName === 'quoteExactInput') return same(target, node.quoter) ? quote(...call.args) : undefined
    if (!same(target, node.router) && !same(target, node.quoter)) return undefined
    return encodeAbiParameters([{ type: 'address' }], [(call.functionName === 'factory' ? node.factory : node.wrapped) as Address])
  }

  return { read, quoted }
}

export function dexNode(node: FakeNode): { fetchFn: FetchFn; quoted: string[] } {
  const { read, quoted } = dexReader(node)

  function rpc(method: string, params: unknown[]): unknown {
    if (method === 'eth_gasPrice') return `0x${(node.gasPrice ?? 1_000_000_000n).toString(16)}`
    if (method === 'eth_getTransactionReceipt') return node.receipt ?? null
    if (method !== 'eth_call') throw new Error(`The fake node does not know ${method}`)
    const { data } = params[0] as { data: Hex }
    const [calls] = decodeFunctionData({ abi: multicall3Abi, data }).args as unknown as [{ target: string; callData: Hex }[]]
    const result = calls.map((c) => {
      const returnData = read(c.target, c.callData)
      return { success: returnData !== undefined, returnData: returnData ?? '0x' }
    })
    return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result })
  }

  return {
    quoted,
    fetchFn: (_url, init) => {
      const { id, method, params } = JSON.parse(bodyText(init)) as { id: number; method: string; params: unknown[] }
      const answer = node.down ? { error: { code: -32000, message: node.down } } : { result: rpc(method, params) }
      return Promise.resolve(jsonResponse({ jsonrpc: '2.0', id, ...answer }))
    },
  }
}
