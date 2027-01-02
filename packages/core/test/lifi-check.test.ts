// What LI.FI returns is held against the transfer the user confirmed, before anything is signed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { address, appendTransactionMessageInstructions, getAddressEncoder, blockhash, compileTransaction, createTransactionMessage, getBase64EncodedWireTransaction, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash } from '@solana/kit'
import { lifiData, type Changes } from '../../../testing/lifidata.ts'
import { bodyText, jsonResponse, must, requestOf, urlOf } from '../../../testing/kit.ts'
import { MY_USDC, MY_USDT, MY_WSOL, ownAccount, SOL_COIN, SOLANA, STRANGER, USDC, USDC_TOKEN, USDT, WALLET } from '../../../testing/raydium.ts'
import { DEPOSIT, solanaAddress, solanaAnswer, tokenAccountOf, unsignedTransaction, walletAccount, type Accounts, type FakeSolana } from '../../../testing/solananode.ts'
import { KNOWN_CALLS } from '../src/providers/lifi-data.ts'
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
/** Replaces one 32-byte word of the recorded data: 8 is BridgeData.receiver, 9 minAmount, 10 destinationChainId, 38 Polymer's refundRecipient. */
const setWord = (step: LifiStep, n: number, hex: string) => {
  const at = 10 + n * 64
  txOf(step).data = txOf(step).data.slice(0, at) + hex.slice(2).padStart(64, '0') + txOf(step).data.slice(at + 64)
}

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
  ['that pays somebody else', (s) => setWord(s, 8, ELSEWHERE), /it pays 0x9{40}, not the recipient/],
  ['that pays somebody else and names the recipient behind it', (s) => {
    setWord(s, 8, ELSEWHERE)
    txOf(s).data += SENDER.slice(2).padStart(64, '0')
  }, /unusual layout/],
  ['that gives what the swap leaves over to somebody else', (s) => setWord(s, 38, ELSEWHERE), /left over goes to 0x9{40}/],
  ['that bridges more than the amount', (s) => setWord(s, 9, '0x5d21dba00'), /it bridges 25000000000 units of the token; 25000000 were agreed/],
  ['that goes to another chain', (s) => setWord(s, 10, '0x1'), /goes to the chain 1, not to Arbitrum/],
  ['whose data has no known form', (s) => (txOf(s).data = `0xdeadbeef${SENDER.slice(2).padStart(64, '0')}`), /data cannot be read/],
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
  const unlisted = CHAINS.map((c) => ({ ...c, lifiContract: undefined }))
  const sendEth = (value: bigint, chains = CHAINS) => buildEvm((s) => {
    s.action.fromToken.address = ETH_BASE.address
    s.action.fromAmount = amount.toString()
    txOf(s).value = `0x${value.toString(16)}`
    txOf(s).data = lifiData(s)
  }, { ...confirmed(), from: ETH_BASE, amount }, chains)
  assert.equal((await sendEth(amount)).kind, 'evm-tx')
  await assert.rejects(sendEth(2n * amount), /on top of the amount/)
  await assert.rejects(sendEth(amount - 1n), /sends less than the amount/)
  await assert.rejects(sendEth(amount, unlisted), /lists no contract on Base/)
})

await test('the costs shown may double, and 2 USD more may be taken, but not more', async () => {
  const price = 2000
  const priced = CHAINS.map((c) => ({ ...c, nativePriceUsd: price }))
  const taking = (usd: number) => buildEvm((s) => {
    txOf(s).value = `0x${(BigInt(Math.round((usd / price) * 1e9)) * 10n ** 9n).toString(16)}`
    s.estimate.feeCosts = [{ amountUSD: '10', included: false }]
  }, confirmed(), priced)
  assert.equal((await taking(22)).kind, 'evm-tx')
  await assert.rejects(taking(22.01), /on top of the amount/)
})

// ---- what the contract is told to do ----

/** The recorded step with data made up for it. */
const madeUp = (changes: Changes, { request = confirmed(), edit = () => undefined }: { request?: QuoteRequest; edit?: (s: LifiStep) => void } = {}) => buildEvm((s) => {
  edit(s)
  txOf(s).data = lifiData(s, changes)
}, request)
const other = (fromAmount: bigint) => ({ sendingAssetId: ELSEWHERE, fromAmount } as const)

await test('swaps before a bridge may take the token sent, up to the amount, and nothing else', async () => {
  assert.equal((await madeUp({ swaps: [{ fromAmount: 62_500n }, { fromAmount: 24_937_500n }] })).kind, 'evm-tx')
  // The second swap uses what the first one gave; that is not taken from the wallet.
  assert.equal((await madeUp({ swaps: [{}, { ...other(99n), requiresDeposit: false }] })).kind, 'evm-tx')
  await assert.rejects(madeUp({ swaps: [{ fromAmount: 62_501n }, { fromAmount: 24_937_500n }] }), /takes 25000001 units of the token; 25000000 were agreed/)
  await assert.rejects(madeUp({ swaps: [{}, other(1n)] }), /takes another token from the wallet/)
  await assert.rejects(madeUp({ bridge: { sendingAssetId: ELSEWHERE } }), /takes another token from the wallet/)
})

await test('another contract as the recipient is refused, also when it says that a swap follows on arrival', async () => {
  const viaContract = { receiver: ELSEWHERE, bridge: { hasDestinationCall: true } } as const
  await assert.rejects(madeUp(viaContract), /it pays 0x9{40}/)
})

await test('only known functions in the layout LI.FI writes are accepted, each for its own purpose', async () => {
  const withData = (change: (data: string, s: LifiStep) => string) => buildEvm((s) => (txOf(s).data = change(lifiData(s), s)))
  assert.equal((await withData((d) => d)).kind, 'evm-tx')
  await assert.rejects(withData((d) => `0xdeadbeef${d.slice(10)}`), /data cannot be read.*unknown function 0xdeadbeef/)
  await assert.rejects(withData((d) => `${d}${'00'.repeat(32)}`), /data cannot be read.*unusual layout/)
  await assert.rejects(withData((_, s) => lifiData({ ...s, action: { ...s.action, toChainId: s.action.fromChainId } })), /no transfer to another chain/)
  await assert.rejects(madeUp({ bridge: { hasSourceSwaps: true } }), /unclear whether it swaps first/)
})

await test('every function LI.FI publishes for a bridge is known, with and without a swap before it', () => {
  const names = [...KNOWN_CALLS.values()].map((c) => c.name)
  assert.equal(new Set(names).size, KNOWN_CALLS.size)
  assert.deepEqual([names.filter((n) => n.startsWith('startBridge')).length, names.filter((n) => n.startsWith('swapAndStart')).length, names.filter((n) => n.startsWith('swapTokens')).length], [32, 32, 6])
})

await test('a swap on one chain pays the recipient, takes the amount and holds the worst case', async () => {
  const request = { ...confirmed(), to: tokenOf({ ...real().action.toToken, address: `0x${'77'.repeat(20)}` }, 'bas') }
  const edit = (s: LifiStep) => {
    s.action.toChainId = 8453
    s.action.toToken.address = request.to.address
  }
  const swap = (changes: Changes) => madeUp(changes, { request, edit })
  assert.equal((await swap({})).kind, 'evm-tx')
  await assert.rejects(swap({ receiver: ELSEWHERE }), /it pays 0x9{40}/)
  await assert.rejects(swap({ minAmountOut: 1n }), /lets 1 units arrive/)
  // These functions take the token whether or not the data says so.
  await assert.rejects(swap({ swaps: [{ fromAmount: 25_000_001n, requiresDeposit: false }] }), /takes 25000001 units/)
  await assert.rejects(buildEvm((s) => {
    edit(s)
    txOf(s).data = `0xdeadbeef${SENDER.slice(2).padStart(64, '0')}`
  }, request), /data cannot be read.*unknown function 0xdeadbeef/)
})

await test('USDC to Solana over Polymer is minted into the recipient’s own account', async () => {
  const solana = must(CHAINS.find((c) => c.family === 'solana'), 'Solana')
  const request = { ...confirmed(), to: { ...USDC_TOKEN, chainKey: solana.key }, toAddress: WALLET }
  const key = (a: string) => `0x${Buffer.from(getAddressEncoder().encode(address(a))).toString('hex')}`
  const send = (owner: string, account: string) => buildEvm((s) => {
    Object.assign(s.action, { toChainId: solana.id, toAddress: WALLET })
    s.action.toToken.address = USDC
    setWord(s, 8, '0x11f111f111f111F111f111f111F111f111f111F1')
    setWord(s, 10, `0x${solana.id.toString(16)}`)
    setWord(s, 35, key(owner))
    setWord(s, 36, key(account))
  }, request)
  assert.equal((await send(WALLET, MY_USDC)).kind, 'evm-tx')
  await assert.rejects(send(WALLET, MY_USDT), /pays another recipient/)
  await assert.rejects(send(STRANGER, MY_USDC), /pays another recipient/)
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
  ['raises what somebody else may spend', { before: { [MY_USDT]: usdt(70_000_000n, { delegate: STRANGER, delegatedAmount: 1n }) }, after: { ...PAID, [MY_USDT]: usdt(70_000_000n, { delegate: STRANGER, delegatedAmount: 2n }) } }, /changes who controls/],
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
