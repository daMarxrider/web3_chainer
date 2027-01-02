import assert from 'node:assert/strict'
import { test } from 'node:test'
import { base58 } from '@scure/base'
import { mnemonicToSeedSync } from '@scure/bip39'
import { address, getBase64Encoder, getTransactionDecoder } from '@solana/kit'
import { mnemonicToAccount } from 'viem/accounts'
import { BUILTIN_CHAINS, cctpProvider, executeQuote, lifiToken, lifiTokens, solanaAdapter, walletAddresses, type Chain, type Quote, type QuoteRequest, type Signer, type Store, type Token } from '../src/index.ts'
import { solanaBurnInstruction } from '../src/providers/cctp-solana.ts'

// ---- fixtures ----

const base: Chain = { family: 'evm', key: 'bas', id: 8453, name: 'Base', nativeSymbol: 'ETH', nativePriceUsd: 1000, rpcUrls: ['https://base.node'], testnet: false }
const solana: Chain = { family: 'solana', key: 'sol', id: 1151111081099710, name: 'Solana', nativeSymbol: 'SOL', nativePriceUsd: 100, rpcUrls: ['https://sol.node'], testnet: false }
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const BASE_USDC: Token = { chainKey: 'bas', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC', decimals: 6 }
const SOL_USDC: Token = { chainKey: 'sol', address: MINT, symbol: 'USDC', decimals: 6 }
const EVM_WALLET = '0x1111111111111111111111111111111111111111'

/**
 * A real transfer Circle forwarded from Base to Solana, making the recipient's account on the way
 * (mint 2UTdebkayTq1zGwmDkZUQzNxTNiweGL56FiuyKwMDsXhz9Kf5NMMv73pzSPiaCWR1p273CWB2mWA1sbdTMZwtvnG):
 * the owner and the token account are the ones in its message.
 */
const OWNER = 'D9RfyLUskEYjD3exfTFMV87pUzJfTbUuFdV8UnrUo3RL'
const TOKEN_ACCOUNT = 'FUkREzrrPCVVzwMBqubFY7hJiB114VkdpNfXgZTiHzip'
const TOKEN_ACCOUNT_HEX = 'd71f64434034acf8f1be43cdd47215c98fc0b32270186347f3c19ae93b34ea4d'
const SETUP_HOOK = '636374702d666f7277617264000000000000000000000000000000000000002101b474c9457f5cd92ed9336030829a5501f2839b04442228773c20f4715ac6eb0b'
const PLAIN_HOOK = '636374702d666f72776172640000000000000000000000000000000000000000'

const SYSTEM = '11111111111111111111111111111111'
const SPL_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const wallet = { owner: SYSTEM, data: ['', 'base64'] }
const tokenAccount = (change: Record<string, string> = {}) => ({ owner: SPL_PROGRAM, data: { parsed: { info: { owner: OWNER, mint: MINT, state: 'initialized', ...change } } } })

const FEES = [{ finalityThreshold: 1000, minimumFee: 1.3, forwardFee: { low: 70_000, med: 73_276, high: 86_815 } }]
const FEES_WITH_SETUP = [{ finalityThreshold: 1000, minimumFee: 1.3, forwardFee: { low: 117_424, med: 118_826, high: 132_365 } }]

interface World {
  /** What the node says about the recipient's wallet and token account. */
  accounts?: unknown[]
  simulation?: unknown
  messages?: unknown
}
const blockhash = { value: { blockhash: base58.encode(new Uint8Array(32).fill(7)), lastValidBlockHeight: 1000 } }

/** Circle and a Solana node at the fetch boundary; `world` can be changed between calls. */
function services(world: World) {
  const circle: string[] = []
  const sent: string[] = []
  const node: Record<string, (params: unknown[]) => unknown> = {
    getMultipleAccounts: () => ({ value: world.accounts }),
    getMinimumBalanceForRentExemption: (params) => (params[0] === 460 ? 1_514_100 : 0),
    getLatestBlockhash: () => blockhash,
    simulateTransaction: () => world.simulation ?? { value: { err: null, logs: [] } },
    sendTransaction: (params) => {
      sent.push(String(params[0]))
      return 'BurnSignature'
    },
    getSignatureStatuses: () => ({ value: [{ err: null, confirmationStatus: 'confirmed' }] }),
  }
  const fetchFn: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.startsWith('https://base.node')) return Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result: '0x3b9aca00' }))
    if (!url.startsWith('https://sol.node')) {
      circle.push(url)
      const fees = url.includes('includeRecipientSetup=true') ? FEES_WITH_SETUP : FEES
      return Promise.resolve(Response.json(url.includes('/fees/') ? fees : world.messages))
    }
    const { method, params } = JSON.parse(init?.body as string) as { method: string; params: unknown[] }
    return Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result: node[method]?.(params) }))
  }
  return { fetchFn, circle, sent, provider: cctpProvider(fetchFn, [base, solana]) }
}

const toSolana = (toAddress = OWNER): QuoteRequest => ({ from: BASE_USDC, to: SOL_USDC, amount: 10_000_000n, fromAddress: EVM_WALLET, toAddress, slippage: 0 })
const only = (quotes: Quote[]): Quote => {
  const [quote, ...more] = quotes
  assert.ok(quote && more.length === 0, 'exactly one quote')
  return quote
}
const quoteToSolana = async (s: ReturnType<typeof services>, toAddress?: string) => only(await s.provider.getQuotes(toSolana(toAddress), 'cheapest'))

/** The calldata of the burn as Circle's contract reads it, one 32-byte word per line. */
const word = (value: string) => value.padStart(64, '0')
const calldata = (maxFee: number, hook: string) =>
  [
    '0x779b432d',
    word((10_000_000).toString(16)),
    word('5'),
    TOKEN_ACCOUNT_HEX,
    word('833589fcd6edb6e08f4c7c32d4f71b54bda02913'),
    word('0'),
    word(maxFee.toString(16)),
    word((1000).toString(16)),
    word('100'),
    word((hook.length / 2).toString(16)),
    hook.padEnd(Math.ceil(hook.length / 64) * 64, '0'),
  ].join('')

// ---- to Solana ----

await test('a burn for a Solana wallet mints to its USDC account, with the plain hook when the account exists', async () => {
  const s = services({ accounts: [wallet, tokenAccount()] })
  const [action] = await s.provider.buildActions(await quoteToSolana(s))
  assert.ok(action?.kind === 'evm-tx')
  // 73 276 forwarding + 1 300 protocol (1.3 bps of 10 USDC)
  assert.equal(action.data, calldata(74_576, PLAIN_HOOK))
})

await test('a wallet without a USDC account gets one made: the hook names the owner, as in a real forwarded transfer', async () => {
  const s = services({ accounts: [wallet, null] })
  const [action] = await s.provider.buildActions(await quoteToSolana(s))
  assert.ok(action?.kind === 'evm-tx')
  assert.equal(action.data, calldata(120_126, SETUP_HOOK))
})

await test('the fee for making the account is asked from Circle only when it is needed', async () => {
  const missing = services({ accounts: [null, null] })
  const present = services({ accounts: [wallet, tokenAccount()] })
  await quoteToSolana(missing)
  await quoteToSolana(present)
  const url = 'https://iris-api.circle.com/v2/burn/USDC/fees/6/5?forward=true'
  assert.deepEqual([missing.circle, present.circle], [[`${url}&includeRecipientSetup=true`], [url]])
})

await test('an account address that only holds stray SOL still has to be made', async () => {
  const s = services({ accounts: [wallet, wallet] })
  assert.equal((await quoteToSolana(s)).toAmount, 10_000_000n - 120_126n)
})

await test('an account closed between quote and burn stops the burn, as the fee does not cover a new one', async () => {
  const world: World = { accounts: [wallet, tokenAccount()] }
  const s = services(world)
  const quote = await quoteToSolana(s)
  world.accounts = [wallet, null]
  await assert.rejects(s.provider.buildActions(quote), /no USDC account on Solana any more.*get a new quote$/)
})

const REFUSED: [string, string, unknown[], RegExp][] = [
  ['an EVM address', EVM_WALLET, [null, null], /must be a Solana address$/],
  ['the token account itself instead of its wallet', TOKEN_ACCOUNT, [tokenAccount(), null], /is not a wallet address/],
  ['a mint', MINT, [{ ...wallet, owner: SPL_PROGRAM }, null], /not a Solana wallet address but an account of the program Token/],
  ['a USDC account handed over to somebody else', OWNER, [wallet, tokenAccount({ owner: MINT })], /does not belong to that wallet/],
  ['a USDC account of another token', OWNER, [wallet, tokenAccount({ mint: OWNER })], /does not belong to that wallet/],
  ['a frozen USDC account', OWNER, [wallet, tokenAccount({ state: 'frozen' })], /is frozen and cannot receive USDC$/],
  ['an incomplete answer from the node', OWNER, [], /did not say whether/],
]
for (const [what, recipient, accounts, reason] of REFUSED) {
  await test(`refused as a recipient, with no quote: ${what}`, async () => {
    await assert.rejects(services({ accounts }).provider.getQuotes(toSolana(recipient), 'cheapest'), reason)
  })
}

await test('a mint address with other letter case is another token on Solana, not USDC', async () => {
  const request = { ...toSolana(), to: { ...SOL_USDC, address: MINT.toLowerCase() } }
  assert.deepEqual(await services({ accounts: [wallet, null] }).provider.getQuotes(request, 'cheapest'), [])
})

// ---- from Solana ----

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const signer: Signer = { evm: mnemonicToAccount(MNEMONIC), seed: mnemonicToSeedSync(MNEMONIC) }
const PAYER = walletAddresses(signer).sol ?? ''
const fromSolana: QuoteRequest = { from: SOL_USDC, to: BASE_USDC, amount: 10_000_000n, fromAddress: PAYER, toAddress: EVM_WALLET, slippage: 0 }

/** Burn f3GhkAifq8GfBsrhfP1yUH7Xx7Mg1GSDaA2kbfJJYVg3s6cayJZTNdzXDoDa3DxyTQCUhMz5ketvJESFbvmUapY on mainnet, 207.15 USDC to domain 19. */
const REAL_BURN = {
  accounts: [
    '6tEXG1uiyjDFk9Siawb4i84fB3KmuaSxEpnwU9Jm4WFQ', '6tEXG1uiyjDFk9Siawb4i84fB3KmuaSxEpnwU9Jm4WFQ', '45hzrGLQ2EGo1Ln7QpXjDwb589GDQ9H2aEXXw6ds6BFE',
    '5vWhtGZWWxmnJuKoNFThT6DGD4AqiQDTJzDs1GdV9PQ4', 'GkXDSz9gu2jL4QHtfuzM5ij3m1fTkLzLjWf2ERwZjsRW', 'W1k5ijkaSTo5iA5zChNpfzcy796fLhkBxfmJuR8W8HU',
    'AawthJCGRmggpfv9MMWV6Jmo9cue4gL9wUZgRBShg58W', '3WG7G3vPxz4a6bdBb9Xic2YL4QM84ru1YcVYskcweVHY', 'E1bQJ8eMMn3zmeSewW3HQ8zmJr7KR75JonbwAtWx2bux',
    'CRBBbuLCyrkQy4dCTHxqstSmDQv4ajBeUVb9qUdMVaP1', MINT, 'Bs5MEER7XYGv14oGKfF5gJUod5VUeJ11gziKrPHACmTQ', 'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC',
    'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe', SPL_PROGRAM, SYSTEM, '6TCCnJ9R1m1RXFzyoH7GYH2J6NJDtZaUvfipPuLWxHNd', 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe',
  ],
  /** Up to and including the recipient, then the fee limit (263 160) and the finality. */
  head: '6ff53e83cc6cdf9bb0db580c0000000013000000000000000000000000000000b21d281dedb17ae5b501f6aa8256fe38c4e45757',
  tail: 'f803040000000000e8030000',
}

await test('the burn on Solana has the accounts and the encoding of a real one', async () => {
  const [owner = '', , , , , , , , , , , event = ''] = REAL_BURN.accounts
  const burn = { owner, mint: MINT, amount: 207_150_000n, destinationDomain: 19, recipient: '0xb21d281dedb17ae5b501f6aa8256fe38c4e45757', maxFee: 263_160n, finality: 1000 } as const
  const ix = await solanaBurnInstruction(burn, address(event))
  assert.deepEqual(ix.accounts?.map((a) => a.address), REAL_BURN.accounts)
  // That sender let only its own contract mint and added hook data of its own; here anyone may mint and the hook is the plain one.
  assert.equal(Buffer.from(ix.data ?? []).toString('hex'), `${REAL_BURN.head}${'0'.repeat(64)}${REAL_BURN.tail}20000000${PLAIN_HOOK}`)
})

await test('a quote from Solana counts the deposit for the message account and both signatures as cost', async () => {
  const quote = only(await services({}).provider.getQuotes(fromSolana, 'cheapest'))
  // (1 514 100 + 10 000 lamports) at $100 per SOL
  assert.equal(quote.costUsd, 0.15241)
})

await test('without a price for SOL there is no quote from Solana, as its cost would count as $0', async () => {
  const { nativePriceUsd: _, ...unpriced } = solana
  await assert.rejects(cctpProvider(services({}).fetchFn, [base, unpriced]).getQuotes(fromSolana, 'cheapest'), /the cost of the transfer on Solana is unknown, so there is no quote/)
})

await test('test SOL has no price and costs nothing, so a transfer from Solana Devnet is still offered', async () => {
  const devnet: Chain = { family: 'solana', key: 'sold', id: 1151111081099711, name: 'Solana Devnet', nativeSymbol: 'SOL', rpcUrls: ['https://sol.node'], testnet: true }
  const baseSepolia: Chain = { ...base, key: 'bassep', id: 84532, testnet: true }
  const request: QuoteRequest = {
    ...fromSolana,
    from: { chainKey: 'sold', address: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', symbol: 'USDC', decimals: 6 },
    to: { chainKey: 'bassep', address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', symbol: 'USDC', decimals: 6 },
  }
  const quote = only(await cctpProvider(services({}).fetchFn, [baseSepolia, devnet]).getQuotes(request, 'cheapest'))
  assert.equal(quote.costUsd, 0)
})

await test('a transfer from Solana is signed by the wallet, sent once and followed to the mint', async () => {
  const s = services({ messages: { messages: [{ status: 'complete', forwardState: 'COMPLETE', forwardTxHash: '0xminted' }] } })
  const files = new Map<string, string>()
  const store: Store = {
    get: (k) => Promise.resolve(files.get(k) ?? null),
    set: (k, v) => {
      files.set(k, v)
      return Promise.resolve()
    },
    keys: (prefix) => Promise.resolve([...files.keys()].filter((k) => k.startsWith(prefix))),
  }
  const quote = only(await s.provider.getQuotes(fromSolana, 'cheapest'))
  const record = await executeQuote(quote, 'main', signer, { store, provider: s.provider, adapter: solanaAdapter(solana, { fetch: s.fetchFn }), onEvent: () => undefined })
  const { signatures } = getTransactionDecoder().decode(getBase64Encoder().encode(s.sent[0] ?? ''))
  // The id is the payer's signature, whatever the node answers.
  const id = base58.encode(Object.values(signatures)[0] ?? new Uint8Array())
  assert.deepEqual([record.state, record.txId, record.destTxId], ['done', id, '0xminted'])
  assert.equal(s.circle.at(-1), `https://iris-api.circle.com/v2/messages/5?transactionHash=${id}`)
  assert.equal(s.sent.length, 1)
  assert.equal(Object.keys(signatures)[0], PAYER)
  assert.deepEqual(Object.values(signatures).map((x) => x?.some((b) => b !== 0)), [true, true])
})

await test('a burn the node would refuse is reported with its reason and never sent', async () => {
  const logs = ['Program log: AnchorError thrown. Error Message: Denylisted account.', 'Program failed: custom program error: 0x1']
  const s = services({ simulation: { value: { err: { InstructionError: [0, { Custom: 1 }] }, logs } } })
  const quote = only(await s.provider.getQuotes(fromSolana, 'cheapest'))
  await assert.rejects(s.provider.buildActions(quote), /^Error: Solana would refuse this burn, so nothing was sent \(.*Denylisted account\.\)/)
  assert.deepEqual(s.sent, [])
})

await test('a transfer from Solana to something that is not an EVM address is refused', async () => {
  const s = services({})
  const quote = only(await s.provider.getQuotes({ ...fromSolana, toAddress: OWNER }, 'cheapest'))
  await assert.rejects(s.provider.buildActions(quote), /^Error: The CCTP destination must be an EVM address$/)
})

// ---- devnet tokens ----

await test('Solana Devnet offers SOL and Circle’s test USDC without asking LI.FI, which does not know it', async () => {
  const devnet = BUILTIN_CHAINS.find((c) => c.key === 'sold')
  assert.ok(devnet)
  const noNetwork: typeof fetch = () => Promise.reject(new Error('no request expected'))
  assert.deepEqual((await lifiTokens(noNetwork, devnet)).map((t) => t.symbol), ['SOL', 'USDC'])
  assert.equal((await lifiToken(noNetwork, devnet, 'usdc')).address, '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU')
  await assert.rejects(lifiToken(noNetwork, devnet, 'BONK'), /^Error: Solana Devnet only has SOL and USDC here$/)
})

await test('a mint on Solana in a state not known here is looked up on Solana', async () => {
  const messages = { messages: [{ status: 'complete', forwardState: 'SOMETHING_NEW', forwardTxHash: 'MintSignature', decodedMessage: { destinationDomain: '5' } }] }
  const status = await services({ messages }).provider.getStatus('0xabc', { srcDomain: 6, testnet: 0, expected: '1' })
  assert.deepEqual([status.state, status.destTxId], ['done', 'MintSignature'])
})
