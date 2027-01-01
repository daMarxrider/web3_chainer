// What LI.FI returns is held against the transfer the user confirmed, before anything is signed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { address, appendTransactionMessageInstructions, blockhash, compileTransaction, createTransactionMessage, getBase64EncodedWireTransaction, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash } from '@solana/kit'
import { bodyText, jsonResponse, must, requestOf, urlOf } from '../../../testing/kit.ts'
import { MY_USDC, MY_USDT, MY_WSOL, ownAccount, SOL_COIN, SOLANA, STRANGER, USDC, USDC_TOKEN, USDT, WALLET } from '../../../testing/raydium.ts'
import { DEPOSIT, solanaAddress, solanaAnswer, tokenAccountOf, unsignedTransaction, walletAccount, type Accounts, type FakeSolana } from '../../../testing/solananode.ts'
import { lifiChains, lifiProvider, normalizeLifiStep, type Chain, type FetchFn, type LifiStep, type QuoteRequest, type Token } from '../src/index.ts'

const SETTINGS = { lifi: { allowBridges: [], denyBridges: [] } }

/** Asks the provider for the transaction; `answer` is what LI.FI returns, `quoted` the step the user saw. */
async function build(answer: LifiStep, request: QuoteRequest, chains: Chain[], { quoted = answer, node }: { quoted?: LifiStep; node?: FakeSolana } = {}) {
  const fetchFn: FetchFn = (input, init) => {
    if (urlOf(input).host === 'li.quest') return Promise.resolve(jsonResponse(answer))
    const { id, method, params } = JSON.parse(bodyText(init)) as { id: number; method: string; params: unknown[] }
    return Promise.resolve(jsonResponse({ jsonrpc: '2.0', id, result: solanaAnswer(must(node, 'a Solana node'), method, params) }))
  }
  return must((await lifiProvider(fetchFn, chains, SETTINGS).buildActions(normalizeLifiStep(quoted, request)))[0], 'an action')
}

// ---- EVM, with LI.FI's recorded answers ----

interface Recorded {
  exchanges: { url: string; answer: unknown }[]
}
const recorded = JSON.parse(readFileSync(new URL('../../../testing/bridges/snapshot.json', import.meta.url), 'utf8')) as Recorded
const answerTo = (path: string) => must(recorded.exchanges.find((e) => e.url.includes(path)), path).answer
const CHAINS = await lifiChains(() => Promise.resolve(jsonResponse(answerTo('/v1/chains'))))
const chain = (key: string) => must(CHAINS.find((c) => c.key === key), key)
/** 25 USDC from Base to Arbitrum, with the transaction LI.FI built for it. */
const real = () => structuredClone(answerTo('/stepTransaction')) as LifiStep
const DIAMOND = '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE'
const ELSEWHERE = '0x9999999999999999999999999999999999999999'
const SENDER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const ETH_BASE: Token = { chainKey: 'bas', address: '0x0000000000000000000000000000000000000000', symbol: 'ETH', decimals: 18 }
const tokenOf = (t: LifiStep['action']['fromToken'], chainKey: string): Token => ({ chainKey, address: t.address, symbol: t.symbol, decimals: t.decimals })
const confirmed = (): QuoteRequest => ({ ...requestOf(tokenOf(real().action.fromToken, 'bas'), tokenOf(real().action.toToken, 'arb'), 25_000_000n), fromAddress: SENDER, toAddress: SENDER })

const buildEvm = (change: (step: LifiStep) => void, request = confirmed(), chains = CHAINS) => {
  const step = real()
  change(step)
  return build(step, request, chains)
}
const txOf = (step: LifiStep) => must(step.transactionRequest, 'a transaction')

await test('the transaction LI.FI really built for a transfer passes', async () => {
  const action = await buildEvm(() => undefined)
  assert.deepEqual([action.kind, action.kind === 'evm-tx' && action.to, chain('bas').lifiContract], ['evm-tx', DIAMOND, DIAMOND])
})

const OTHER_TRANSFER: [string, (a: LifiStep['action']) => void][] = [
  ['source chain', (a) => (a.fromChainId = 1)],
  ['destination chain', (a) => (a.toChainId = 1)],
  ['token to send', (a) => (a.fromToken.address = ELSEWHERE)],
  ['token to receive', (a) => (a.toToken.address = ELSEWHERE)],
  ['amount', (a) => (a.fromAmount = '25000001')],
  ['amount', (a) => delete a.fromAmount],
  ['sender', (a) => (a.fromAddress = ELSEWHERE)],
  ['recipient', (a) => (a.toAddress = ELSEWHERE)],
  ['recipient', (a) => delete a.toAddress],
]
for (const [what, change] of OTHER_TRANSFER) {
  await test(`a step for another ${what} is refused`, async () => {
    await assert.rejects(buildEvm((s) => change(s.action)), new RegExp(`nothing was signed: it is for another transfer.*different: ${what}\\)`))
  })
}

const WRONG_TRANSACTION: [string, (s: LifiStep) => void, RegExp][] = [
  ['to another contract', (s) => (txOf(s).to = ELSEWHERE), /goes to 0x9{40}, not to LI\.FI's contract on Base/],
  ['that approves another contract', (s) => (s.estimate.approvalAddress = ELSEWHERE), /asks to let 0x9{40} spend the token/],
  ['without the recipient in it', (s) => (txOf(s).data = txOf(s).data.replaceAll(SENDER.slice(2).toLowerCase(), '99'.repeat(20))), /recipient does not appear/],
  ['for another chain', (s) => (txOf(s).chainId = 1), /for the chain 1, not for Base/],
  ['from another wallet', (s) => (txOf(s).from = ELSEWHERE), /for another wallet/],
  ['that takes much more coin than any fee', (s) => (txOf(s).value = `0x${(10n ** 17n).toString(16)}`), /takes 100000000000000000 wei of ETH on top/],
]
for (const [what, change, why] of WRONG_TRANSACTION) {
  await test(`a transaction ${what} is refused`, async () => {
    await assert.rejects(buildEvm(change), why)
  })
}

await test('a contract missing in the chain list leaves the check that approval and transaction agree', async () => {
  const unlisted = CHAINS.map((c) => ({ ...c, lifiContract: undefined }))
  assert.equal((await buildEvm(() => undefined, confirmed(), unlisted)).kind, 'evm-tx')
  await assert.rejects(buildEvm((s) => (txOf(s).to = ELSEWHERE), confirmed(), unlisted), /spend the token/)
})

await test('a messaging fee as seen live (0.00016 ETH) passes, a large one only when the quote showed it', async () => {
  const withValue = (wei: bigint, shownUsd?: string) => buildEvm((s) => {
    txOf(s).value = `0x${wei.toString(16)}`
    if (shownUsd) s.estimate.feeCosts = [{ amountUSD: shownUsd, included: false }]
  })
  assert.equal((await withValue(160_000_000_000_000n)).kind, 'evm-tx')
  // 0.01 ETH is about 15.6 USD at the recorded price.
  await assert.rejects(withValue(10n ** 16n), /on top of the amount/)
  assert.equal((await withValue(10n ** 16n, '15.6')).kind, 'evm-tx')
})

await test('on a chain whose coin has no price nothing may be taken on top, except on a test network', async () => {
  const priceless = (testnet: boolean) => CHAINS.map((c) => ({ ...c, nativePriceUsd: undefined, testnet }))
  const feeOf = (testnet: boolean) => buildEvm((s) => (txOf(s).value = '0x1'), confirmed(), priceless(testnet))
  await assert.rejects(feeOf(false), /on top of the amount; at most 0/)
  assert.equal((await feeOf(true)).kind, 'evm-tx')
})

await test('sending the chain’s coin takes the amount and little more, never less', async () => {
  const amount = 10n ** 18n
  const sendEth = (value: bigint) => buildEvm((s) => {
    s.action.fromToken.address = ETH_BASE.address
    s.action.fromAmount = amount.toString()
    txOf(s).value = `0x${value.toString(16)}`
  }, { ...confirmed(), from: ETH_BASE, amount })
  assert.equal((await sendEth(amount)).kind, 'evm-tx')
  await assert.rejects(sendEth(2n * amount), /on top of the amount/)
  await assert.rejects(sendEth(amount - 1n), /sends less than the amount/)
})

await test('a Bitcoin transaction may not send more than the amount', async () => {
  const step = structuredClone((recorded.exchanges.find((e) => JSON.stringify(e.answer).includes('layerswap'))?.answer as { routes: { steps: LifiStep[] }[] }).routes[0]?.steps[0])
  const quoted = must(step, 'the recorded Bitcoin route')
  const { action } = quoted
  const request: QuoteRequest = { ...requestOf(tokenOf(action.fromToken, 'btc'), tokenOf(action.toToken, 'eth'), 1_000_000n), fromAddress: must(action.fromAddress, 'a sender'), toAddress: must(action.toAddress, 'a recipient') }
  const send = (value: string) => build({ ...quoted, transactionRequest: { to: 'bc1qdeposit', data: '00', value } }, request, CHAINS)
  assert.equal((await send('1000000')).kind, 'utxo-psbt')
  await assert.rejects(send('1000001'), /sends 1000001, more than the amount/)
})

// ---- Solana: the test run ----

const BRIDGE = solanaAddress('bridge')
const VAULT = solanaAddress('vault')
const NEW_ACCOUNT = solanaAddress('message')
const MINT_ACCOUNTS = [MY_USDC, MY_USDT, MY_WSOL]
const START = 10_000_000_000
const ARB_USDC: Token = { chainKey: 'arb', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', symbol: 'USDC', decimals: 6 }
const usdc = (amount: bigint, over = {}) => tokenAccountOf({ mint: USDC, owner: WALLET, amount, ...over })
const usdt = (amount: bigint, over = {}) => tokenAccountOf({ mint: USDT, owner: WALLET, amount, ...over })

interface Case {
  from?: Token
  to?: Token
  toAddress?: string
  before?: Accounts
  after: FakeSolana['after']
  /** More accounts the transaction names. */
  names?: string[]
  transaction?: string
  price?: number
  fails?: FakeSolana['fails']
}
/** A transfer of 100 units (USDC) or 1 SOL out of Solana, or within it, as its test run ends. */
function runOnSolana({ from = USDC_TOKEN, to = ARB_USDC, toAddress = to.chainKey === 'sol' ? WALLET : SENDER, before = {}, after, names = [], transaction, price = 100, fails }: Case) {
  const amount = from === SOL_COIN ? 1_000_000_000n : 100_000_000n
  const ids = { sol: SOLANA.id, arb: 42161 } as Record<string, number>
  const side = (t: Token) => ({ address: t.address, chainId: must(ids[t.chainKey], 'an id'), symbol: t.symbol, decimals: t.decimals })
  const tx = transaction ?? unsignedTransaction(WALLET, [{ program: BRIDGE, accounts: [`s:${WALLET}`, ...MINT_ACCOUNTS.map((a) => `w:${a}`), `w:${VAULT}`, `w:${NEW_ACCOUNT}`, ...names.map((a) => `w:${a}`)], data: new Uint8Array([1]) }])
  const step: LifiStep = {
    tool: 'mayan',
    action: { fromToken: side(from), toToken: side(to), fromChainId: side(from).chainId, toChainId: side(to).chainId, fromAmount: amount.toString(), fromAddress: WALLET, toAddress },
    estimate: { approvalAddress: DIAMOND, toAmount: '99000000', toAmountMin: '98000000', executionDuration: 60, gasCosts: [{ amountUSD: '0.01' }] },
    transactionRequest: { data: tx },
  }
  const node: FakeSolana = { accounts: { [WALLET]: walletAccount(START), [MY_USDC]: usdc(500_000_000n), [MY_USDT]: usdt(70_000_000n), ...before }, after, fails }
  const chains = [{ ...SOLANA, nativePriceUsd: price || undefined }, chain('arb')]
  return build(step, { ...requestOf(from, to, amount), fromAddress: WALLET, toAddress }, chains, { node })
}
const FEE = 135_000
const PAID = { [WALLET]: walletAccount(START - FEE), [MY_USDC]: usdc(400_000_000n) }

await test('Solana: a transfer that takes the amount, the network fee and a deposit passes', async () => {
  assert.equal((await runOnSolana({ after: { ...PAID, [WALLET]: walletAccount(START - FEE - DEPOSIT) } })).kind, 'solana-tx')
  assert.equal((await runOnSolana({ from: SOL_COIN, after: { [WALLET]: walletAccount(START - 1_000_000_000 - FEE) } })).kind, 'solana-tx')
})

await test('Solana: a transaction in the old format is checked too', async () => {
  const transaction = getBase64EncodedWireTransaction(
    compileTransaction(
      pipe(
        createTransactionMessage({ version: 'legacy' }),
        (m) => setTransactionMessageFeePayer(address(WALLET), m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash(solanaAddress('blockhash')), lastValidBlockHeight: 1n }, m),
        (m) => appendTransactionMessageInstructions([{ programAddress: address(BRIDGE), accounts: [{ address: address(MY_USDC), role: 1 }] }], m),
      ),
    ),
  )
  assert.equal((await runOnSolana({ transaction, after: PAID })).kind, 'solana-tx')
  await assert.rejects(runOnSolana({ transaction, after: { ...PAID, [MY_USDC]: usdc(0n) } }), /500000000 units of the token/)
})

const BAD_RUNS: [string, Case, RegExp][] = [
  ['takes more of the token than the amount', { after: { ...PAID, [MY_USDC]: usdc(399_999_999n) } }, /100000001 units of the token EPj.* 100000000 were agreed/],
  ['takes another token too', { after: { ...PAID, [MY_USDT]: usdt(69_999_999n) } }, /1 units of the token Es9.* 0 were agreed/],
  ['closes an account that still held another token', { after: { ...PAID, [MY_USDT]: null } }, /70000000 units of the token Es9/],
  ['takes SOL on top of a token', { after: { ...PAID, [WALLET]: walletAccount(START - 1_000_000_000) } }, /loses 1000000000 lamports/],
  ['takes much more SOL than the amount', { from: SOL_COIN, after: { [WALLET]: walletAccount(START - 2_000_000_000) } }, /loses 2000000000 lamports/],
  ['lets somebody else spend a token later', { after: { ...PAID, [MY_USDT]: usdt(70_000_000n, { delegate: STRANGER }) } }, /changes who controls/],
  ['gives a token account away', { after: { ...PAID, [MY_USDT]: usdt(70_000_000n, { owner: STRANGER }) } }, /changes who controls/],
  ['hands the wallet to a program', { after: { ...PAID, [WALLET]: walletAccount(START, BRIDGE) } }, /hands it to a program/],
  ['empties the wallet', { after: { ...PAID, [WALLET]: null } }, /empties the wallet/],
  ['touches staked SOL', { names: [solanaAddress('stake')], before: { [solanaAddress('stake')]: walletAccount(5, 'Stake11111111111111111111111111111111111111') }, after: PAID }, /staked SOL/],
  ['costs SOL whose price is unknown', { price: 0, after: PAID }, /at most 0 fit/],
]
for (const [what, run, why] of BAD_RUNS) {
  await test(`Solana: a transaction that ${what} in the test run is refused`, async () => {
    await assert.rejects(runOnSolana(run), why)
  })
}

await test('Solana: a transaction that another wallet signs, or that fails in the test run, is refused', async () => {
  const transaction = unsignedTransaction(STRANGER, [{ program: BRIDGE, accounts: [`w:${MY_USDC}`], data: new Uint8Array([1]) }])
  await assert.rejects(runOnSolana({ transaction, after: PAID }), /for another wallet/)
  await assert.rejects(runOnSolana({ after: PAID, fails: { err: 'InsufficientFunds', logs: [] } }), /test run of the transaction failed/)
})

await test('Solana: a swap must deliver the worst case to the recipient, whoever that is', async () => {
  const USDT_TOKEN: Token = { chainKey: 'sol', address: USDT, symbol: 'USDT', decimals: 6 }
  const THEIR_USDT = await ownAccount(USDT, STRANGER)
  const self = (got: bigint) => runOnSolana({ to: USDT_TOKEN, after: { ...PAID, [MY_USDT]: usdt(70_000_000n + got) } })
  const other = (got: bigint) => runOnSolana({ to: USDT_TOKEN, toAddress: STRANGER, names: [THEIR_USDT], after: { ...PAID, [THEIR_USDT]: usdt(got, { owner: STRANGER }) } })
  for (const swap of [self, other]) {
    assert.equal((await swap(98_000_000n)).kind, 'solana-tx')
    await assert.rejects(swap(97_999_999n), /97999999 units arrive at the recipient; at least 98000000/)
  }
})

await test('Solana: a swap into SOL counts what the wallet gains, less the costs', async () => {
  const swap = (gained: number) => runOnSolana({ to: SOL_COIN, after: { ...PAID, [WALLET]: walletAccount(START + gained) } })
  assert.equal((await swap(98_000_000 - FEE)).kind, 'solana-tx')
  await assert.rejects(swap(0), /units arrive at the recipient; at least 98000000/)
})
