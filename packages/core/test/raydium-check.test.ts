// What Raydium's server could put into a transaction, and that none of it gets as far as the wallet.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
import { solanaRpc } from '../src/index.ts'
import { readSolanaTx } from '../src/chains/solana-tx.ts'
import { checkInstructions, COMPUTE_BUDGET, RAYDIUM_ROUTER, type OwnAccount, type SwapTerms, TOKEN_2022, WSOL } from '../src/providers/raydium-check.ts'
import { bodyText, jsonResponse } from '../../../testing/kit.ts'
import {
  buildSwap, bytes, computeLimit, createStep, FEE, mintAccount, MY_USDC, MY_USDT, MY_WSOL, ownAccount, programAccount, solToUsdc, STRANGER, TABLE, THEIR_USDC, tableAccount, tokenAccountOf, tokenStep, transferStep, u64,
  USDC, usdcToSol, USDT, WALLET, walletAccount, type Swap,
} from '../../../testing/raydium.ts'
import { DEPOSIT, solanaAddress, type Step } from '../../../testing/solananode.ts'

const step = (swap: Swap, program: string): Step => {
  const found = swap.steps.find((s) => s.program === program)
  if (!found) throw new Error(`The test swap has no step for ${program}`)
  return found
}
/** Replaces one account of a step, keeping its w: or s: mark. */
const replace = (s: Step, from: string, to: string) => {
  s.accounts = s.accounts.map((a) => a.replace(from, to))
}

type Tamper = [name: string, reason: RegExp, change: (swap: Swap) => void]

async function refusesAll(build: () => Swap, cases: Tamper[]): Promise<void> {
  await describe(build.name, async () => {
    for (const [name, reason, change] of cases) {
      await test(name, async () => {
        const swap = build()
        change(swap)
        await assert.rejects(buildSwap(swap), reason)
      })
    }
  })
}

await test('an honest swap from SOL and one to SOL pass, unchanged', async () => {
  for (const build of [solToUsdc, usdcToSol]) {
    const actions = await buildSwap(build())
    assert.deepEqual(actions.map((a) => [a.kind, a.chainKey]), [['solana-tx', 'sol']])
  }
})

const hidden = solanaAddress('hidden')
const router = (swap: Swap) => step(swap, RAYDIUM_ROUTER)

await refusesAll(solToUsdc, [
  // Who signs and pays
  ['another fee payer', /another wallet is the fee payer/, (s) => (s.payer = STRANGER)],
  ['a second signature', /asks for 2 signatures/, (s) => router(s).accounts.push(`s:${STRANGER}`)],
  ['a priority fee that eats the wallet', /lamports to be included sooner/, (s) => (step(s, COMPUTE_BUDGET).data = bytes(3, u64(10_000_000n)))],
  ['no limit on the priority fee', /0 instructions of the kind "limit"/, (s) => (s.steps = s.steps.filter((x) => x.data[0] !== 2 || x.program !== COMPUTE_BUDGET))],
  ['an unknown compute budget instruction', /unknown compute budget/, (s) => s.steps.push({ program: COMPUTE_BUDGET, accounts: [], data: computeLimit(1).with(0, 4) })],
  // Programs
  ['a program that has no part in a swap', /calls the program/, (s) => s.steps.push({ program: hidden, accounts: [`s:${WALLET}`], data: bytes(1) })],
  ['the Token-2022 program called directly', /calls the program Tokenz/, (s) => s.steps.push({ program: TOKEN_2022, accounts: [`w:${MY_USDC}`, STRANGER, `s:${WALLET}`], data: bytes(4, u64(1n)) })],
  [
    'an unknown program hidden among the pool accounts',
    /could call the program/,
    (s) => {
      router(s).accounts.push(hidden)
      s.node.accounts[hidden] = programAccount()
    },
  ],
  // SOL
  ['SOL sent to a stranger', /sends SOL somewhere else/, (s) => s.steps.push(transferStep(STRANGER, 1n))],
  ['more SOL wrapped than agreed', /wraps 2000000000 lamports/, (s) => (s.steps[1] = transferStep(MY_WSOL, 2_000_000_000n))],
  ['SOL wrapped twice', /2 instructions of the kind "wrap"/, (s) => s.steps.push(transferStep(MY_WSOL, 1_000_000_000n))],
  ['the wallet handed to a program', /system instruction that is not a transfer/, (s) => s.steps.push({ program: '11111111111111111111111111111111', accounts: [`s:${WALLET}`], data: bytes(1, 0, 0, 0, new Uint8Array(32)) })],
  // Token instructions
  ['a token transfer', /not part of a swap/, (s) => s.steps.push(tokenStep(3, [`w:${MY_USDC}`, `w:${THEIR_USDC}`, `s:${WALLET}`], u64(1n)))],
  ['a token approval', /not part of a swap/, (s) => s.steps.push(tokenStep(4, [`w:${MY_USDC}`, STRANGER, `s:${WALLET}`], u64(1n)))],
  ['a change of authority', /not part of a swap/, (s) => s.steps.push(tokenStep(6, [`w:${MY_USDC}`, `s:${WALLET}`], bytes(2, 1, new Uint8Array(32))))],
  ['the wrapped SOL closed to a stranger', /not wrapping or unwrapping/, (s) => s.steps.push(tokenStep(9, [`w:${MY_WSOL}`, `w:${STRANGER}`, `s:${WALLET}`]))],
  ['another account of the user closed', /not wrapping or unwrapping/, (s) => s.steps.push(tokenStep(9, [`w:${MY_USDC}`, `w:${WALLET}`, `s:${WALLET}`]))],
  ['a token account paid for a stranger', /not the user's own for this swap/, (s) => s.steps.push(createStep(THEIR_USDC, STRANGER, USDC))],
  // The swap itself
  ['more swapped than agreed', /swaps 1000000001 units/, (s) => (router(s).data = bytes(0, u64(1_000_000_001n), u64(99_500_000n)))],
  ['a lower minimum than quoted', /less than the minimum of 99500000/, (s) => (router(s).data = bytes(0, u64(1_000_000_000n), u64(99_499_999n)))],
  ['the output sent to a stranger', /another account than the recipient/, (s) => { replace(router(s), MY_USDC, THEIR_USDC) }],
  ['a hop paid out to a stranger', /user's own account/, (s) => { replace(router(s), MY_USDT, THEIR_USDC) }],
  ['a hop through another token', /user's own account/, (s) => { replace(router(s), USDT, STRANGER) }],
  ['payment from another account of the user', /pays from another account/, (s) => { replace(router(s), MY_WSOL, MY_USDT) }],
  ['another router instruction', /unknown instruction/, (s) => (router(s).data = router(s).data.with(0, 9))],
  ['router data that is longer than known', /unknown instruction/, (s) => (router(s).data = bytes(router(s).data, 0))],
  ['a second swap', /2 instructions of the kind "swap"/, (s) => s.steps.push(router(s))],
  ['a pool fewer than quoted', /pools of the quote/, (s) => (router(s).accounts = router(s).accounts.slice(0, 16))],
  ["one of the user's accounts posing as a pool's", /as part of a pool/, (s) => router(s).accounts.push(`w:${WALLET}`)],
  [
    'another token account of the user involved',
    /another token account of the user/,
    (s) => {
      router(s).accounts.push(`w:${hidden}`)
      s.node.accounts[hidden] = tokenAccountOf({ mint: USDC, owner: WALLET, amount: 5n })
    },
  ],
])

/** Puts an address behind the lookup table and lets the table hold something else. */
const swapTable = (honest: string, real: string) => (s: Swap) => {
  s.tables[TABLE] = [honest, ...s.tables[TABLE]]
  s.node.accounts[TABLE] = tableAccount([real, ...s.tables[TABLE].slice(1)])
}
await refusesAll(solToUsdc, [
  ['a lookup table that hides a stranger as the recipient', /another account than the recipient/, (s) => {
    // The account exists already, so nothing but the swap names it.
    s.steps = s.steps.filter((x) => !(x.data[0] === 1 && x.accounts.includes(`w:${MY_USDC}`)))
    swapTable(MY_USDC, THEIR_USDC)(s)
  }],
  ['a lookup table that hides an unknown program', /pools of the quote|could call the program/, (s) => {
    swapTable(solanaAddress('oneconfig'), hidden)(s)
    s.node.accounts[hidden] = programAccount()
  }],
  ['a lookup table that is another kind of account', /which it is not/, (s) => (s.node.accounts[TABLE] = tableAccount(s.tables[TABLE], TOKEN_PROGRAM_ADDRESS))],
  ['a lookup table that is too short', /not in its lists/, (s) => (s.node.accounts[TABLE] = tableAccount(s.tables[TABLE].slice(0, 2)))],
])

const received = (over: Partial<Parameters<typeof tokenAccountOf>[0]> = {}) => tokenAccountOf({ mint: USDC, owner: WALLET, amount: 99_900_000n, ...over })
const honest = 4_000_000_000 - FEE - 2 * DEPOSIT
const after = (changes: NonNullable<Swap['node']['after']>) => (s: Swap) => (s.node.after = { ...s.node.after, ...changes })
await refusesAll(solToUsdc, [
  ['a test run that fails', /test run of the transaction failed.*slippage/, (s) => (s.node.fails = { err: { Custom: 38 }, logs: ['Program log: Error: exceeds slippage'] })],
  ['a test run that costs one lamport more', /wallet's SOL changes by/, after({ [WALLET]: walletAccount(honest - 1) })],
  ['a test run that delivers less than the minimum', /at least 99500000 was agreed/, after({ [MY_USDC]: received({ amount: 99_499_999n }) })],
  ['a test run that delivers nothing', /holds what was bought/, after({ [MY_USDC]: null })],
  ['a test run that delivers nothing and takes no deposit for it', /holds what was bought/, after({ [MY_USDC]: null, [WALLET]: walletAccount(honest + 2 * DEPOSIT) })],
  ['a test run that leaves an approval behind', /who controls/, after({ [MY_USDC]: received({ delegate: STRANGER }) })],
  ['a test run that lets a stranger close the account', /who controls/, after({ [MY_USDC]: received({ closeAuthority: STRANGER }) })],
  ['a test run after which a stranger owns the account', /who controls/, after({ [MY_USDC]: received({ owner: STRANGER }) })],
  ['a test run that hands the wallet to a program', /hands it to a program/, after({ [WALLET]: walletAccount(honest, hidden) })],
])

await refusesAll(usdcToSol, [
  ['SOL that stays wrapped', /does not unwrap the SOL/, (s) => (s.steps = s.steps.filter((x) => x.program !== TOKEN_PROGRAM_ADDRESS))],
  ['SOL taken although a token is sold', /sends SOL somewhere else/, (s) => s.steps.push(transferStep(MY_WSOL, 1n))],
  ['a test run that takes more tokens than agreed', /at least -100000000 was agreed/, after({ [MY_USDC]: tokenAccountOf({ mint: USDC, owner: WALLET, amount: 149_999_999n }) })],
  ['a test run that closes the account paid from', /closes the user's account/, after({ [MY_USDC]: null })],
  ['a test run that brings too little SOL', /at least 994895000 was agreed/, after({ [WALLET]: walletAccount(1_994_894_999) })],
])

await test('an approval the user gave earlier does not block a swap', async () => {
  const swap = usdcToSol()
  const held = (amount: bigint) => tokenAccountOf({ mint: USDC, owner: WALLET, amount, delegate: STRANGER })
  swap.node.accounts[MY_USDC] = held(250_000_000n)
  swap.node.after = { ...swap.node.after, [MY_USDC]: held(150_000_000n) }
  assert.equal((await buildSwap(swap)).length, 1)
})

// ---- transactions Raydium really built ----

interface Sample {
  name: string
  wallet: string
  amount: string
  minimum: string
  mints: string[]
  transaction: string
  /** The entries of the lookup tables that the transaction uses, by position. */
  tables: Record<string, Record<string, string>>
}
const samples = JSON.parse(readFileSync(new URL('../../../testing/raydium-samples.json', import.meta.url), 'utf8')) as Sample[]
/** These are Token-2022 tokens; the others belong to the older token program. */
const NEWER = new Set(['pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn', '2s9ycNwMgVCB4SWtXmTu14w1ospd88MVYZdHLVEHLdVC', 'Pren1FvFX6J3E4kXhJuCiAD5aDmGEb7qJRncwA8Lkhw', 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh'])

const filled = (entries: Record<string, string>) => Array.from({ length: 256 }, (_, i) => (i in entries ? entries[i] : solanaAddress('unused')))
const nodeFor = (s: Sample) =>
  solanaRpc(['https://sol.node'], (_, init) => {
    const { params } = JSON.parse(bodyText(init)) as { params: [string[]] }
    return Promise.resolve(jsonResponse({ result: { value: params[0].map((a) => tableAccount(filled(s.tables[a]))) } }))
  })

async function termsOf(s: Sample): Promise<SwapTerms> {
  const accounts = await Promise.all(
    s.mints.map(async (mint): Promise<OwnAccount> => {
      const program = NEWER.has(mint) ? TOKEN_2022 : TOKEN_PROGRAM_ADDRESS
      return { mint, program, address: await ownAccount(mint, s.wallet, program) }
    }),
  )
  return { wallet: s.wallet, amount: BigInt(s.amount), minimum: BigInt(s.minimum), accounts, paysSol: s.mints[0] === WSOL, getsSol: s.mints[s.mints.length - 1] === WSOL }
}

for (const sample of samples) {
  await test(`a real transaction passes, and not for a unit less: ${sample.name}`, async () => {
    const tx = await readSolanaTx(nodeFor(sample), sample.transaction)
    const terms = await termsOf(sample)
    assert.equal(checkInstructions(tx, terms), 105_001n)
    assert.throws(() => checkInstructions(tx, { ...terms, minimum: terms.minimum + 1n }), /less than the minimum/)
    assert.throws(() => checkInstructions(tx, { ...terms, wallet: STRANGER }), /fee payer/)
  })
}

await test('a mint that is not a token is refused before anything is built', async () => {
  const swap = usdcToSol()
  const world = buildSwap({ ...swap, node: { ...swap.node, accounts: { ...swap.node.accounts, [USDC]: mintAccount(hidden) } } })
  await assert.rejects(world, /is not a token on Solana/)
})

