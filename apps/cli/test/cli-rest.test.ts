// The real chainer command against a fake network: the remaining paths (terminal-only behaviour,
// Ctrl-C, stop-over gas, unusual wallets and every setting).
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { coinOverEthereum } from '../../../testing/fakenet/worlds.ts'
import { chainer, DIAMOND, home, KEY, lastError, ME, PASSWORD, type Run, SEED, standardWorld, TOKENS, ZERO, noCtrlC, noTerminal } from './run.ts'
import type { World } from '../../../testing/fakenet/world.ts'

const settingsOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
const send100 = ['send', '100', 'USDC', 'arb', 'bas']
const OTHER_SEED = 'legal winner thank year wave sausage worth useful legal winner thank yellow'

/** USDC from Arbitrum to LINK on Ethereum through a USDC stop-over on Ethereum, where the wallet has no ETH. */
const viaEthereum = (over: Partial<World> = {}) =>
  standardWorld({
    balances: { [ME]: { [`arb:${TOKENS.usdcArb.address}`]: '1000000000', [`arb:${ZERO}`]: '10000000000000000' } },
    routes: [
      { from: 'USDC@arb', to: 'USDC@eth', tool: 'stargate', rate: 0.999 },
      { from: 'USDC@eth', to: 'LINK@eth', tool: '1inch', rate: 0.0666 },
      { from: 'USDC@arb', to: 'ETH@eth', tool: 'stargate', rate: 0.000333 },
    ],
    ...over,
  })
const toLink = ['send', '100', 'USDC', 'arb', 'LINK', 'eth']

describe('remaining paths', { concurrency: 4 }, () => {
  // ---- display ----

  test('a route that takes hours shows its time in hours', async (t) => {
    const world = standardWorld({ routes: [{ from: 'USDC@arb', to: 'USDC@bas', tool: 'stargate', rate: 0.999, seconds: 7200 }] })
    assert.match((await chainer(await home(t), world, ['quote', '1', 'USDC', 'arb', 'bas'])).out, /\s2\.0 h$/m)
  })

  test('the wallet list shows each wallet’s addresses, and transit wallets with their chain', async (t) => {
    const dir = await home(t, { more: [{ name: 'transit-arb-1', secret: OTHER_SEED, transit: { chainKey: 'arb', createdAt: '2026-11-26T00:00:00Z' } }] })
    const r = await chainer(dir, standardWorld(), ['wallet', 'list'])
    assert.deepEqual([r.out.split('\n')[0]!.split(/\s+/), new RegExp(`^main\\s+seed\\s+${ME}\\s`, 'm').test(r.out), /^transit-arb-1\s+transit \(arb\)\s+0x/m.test(r.out)], [['NAME', 'TYPE', 'EVM', 'SOL', 'BTC', 'LTC', 'DOGE', 'BCH', 'DASH'], true, true])
  })

  test('a wallet from a private key shows a dash for chains it has no address on', async (t) => {
    const r = await chainer(await home(t, { secret: KEY }), standardWorld(), ['wallet', 'list'])
    assert.match(r.out, /^main\s+key\s+0x\S+\s+-\s+-\s+-\s+-\s+-\s+-$/m)
  })

  // ---- wallets without an address on a chain ----

  test('a wallet from a private key has no address on Litecoin and says to import a seed phrase', async (t) => {
    const r = await chainer(await home(t, { secret: KEY }), standardWorld(), ['balances', 'ltc'])
    assert.equal(lastError(r.err), 'Error: Wallet "main" was made from a single EVM private key and has no address on Litecoin. Import a seed phrase to use it.')
  })

  test('an older seed wallet without a Litecoin address is told to refresh', async (t) => {
    const dir = await home(t)
    const ks = JSON.parse(readFileSync(join(dir, 'keystore.json'), 'utf8'))
    delete ks.accounts[0].addresses.ltc
    writeFileSync(join(dir, 'keystore.json'), JSON.stringify(ks))
    assert.equal(lastError((await chainer(dir, standardWorld(), ['balances', 'ltc'])).err), 'Error: Wallet "main" has no Litecoin address stored yet. Run "chainer wallet refresh" once to add the new chains.')
  })

  // ---- settings ----

  test('the preference can be set to fastest', async (t) => {
    const dir = await home(t)
    await chainer(dir, standardWorld(), ['config', 'set', 'prefer', 'fastest'])
    assert.equal(settingsOf(dir).prefer, 'fastest')
  })

  test('the gas top-up mode can be set', async (t) => {
    const dir = await home(t)
    await chainer(dir, standardWorld(), ['config', 'set', 'gasTopUpMode', 'fixed'])
    assert.equal(settingsOf(dir).gasTopUp.mode, 'fixed')
  })

  test('an unknown gas top-up mode is refused', async (t) => {
    assert.equal(lastError((await chainer(await home(t), standardWorld(), ['config', 'set', 'gasTopUpMode', 'sometimes'])).err), 'Error: gasTopUpMode must be "off", "multiplier" or "fixed"')
  })

  test('the gas top-up multiplier can be set', async (t) => {
    const dir = await home(t)
    await chainer(dir, standardWorld(), ['config', 'set', 'gasTopUpMultiplier', '3'])
    assert.deepEqual([settingsOf(dir).gasTopUp.mode, settingsOf(dir).gasTopUp.multiplier], ['multiplier', 3])
  })

  test('the fixed gas top-up can be set in dollars', async (t) => {
    const dir = await home(t)
    await chainer(dir, standardWorld(), ['config', 'set', 'gasTopUpFixedUsd', '5'])
    assert.deepEqual([settingsOf(dir).gasTopUp.mode, settingsOf(dir).gasTopUp.fixedUsd], ['fixed', 5])
  })

  test('an unknown config subcommand shows how to use it', async (t) => {
    assert.equal(lastError((await chainer(await home(t), standardWorld(), ['config', 'reset'])).err), 'Error: Use: chainer config show | set <key> <value> | rpc <chain> <url|default> | avoid <add|remove> <token>')
  })

  // ---- stop-over gas ----

  test('a limit lowered while the confirmation is open stops the command before any gas is sent', { skip: noTerminal }, async (t) => {
    const dir = await home(t)
    const lowerThenAgree = () => {
      writeFileSync(join(dir, 'settings.json'), JSON.stringify({ maxUsdPerTransfer: 50 }))
      return 'y\r'
    }
    const r = await chainer(dir, viaEthereum(), toLink, { tty: true, answers: [[/\[y\/N\] /, lowerThenAgree]] })
    assert.match(r.out, /above your limit of \$50\.00; nothing was sent/)
    assert.equal(r.broadcasts.length, 0)
  })

  test('gas for a stop-over is sent first, then the route', async (t) => {
    const r = await chainer(await home(t), viaEthereum(), [...toLink, '--yes'])
    const at = (s: string) => r.out.indexOf(s)
    assert.deepEqual([at('Sending gas to eth first') >= 0, at('Sending gas to eth first') < at('Done. Received')], [true, true])
  })

  const deposits = (r: Run) => r.broadcasts.filter((b) => b.to === DIAMOND.toLowerCase()).length

  /** Like viaEthereum, with a bridge that keeps `keeps` base units of every gas transfer to Ethereum. */
  const gasFee = (keeps: string) => viaEthereum({ routes: viaEthereum().routes!.map((r) => (r.to === 'ETH@eth' ? { ...r, keeps } : r)) })

  test('the gas for a stop-over allows for the bridge’s fee', async (t) => {
    const r = await chainer(await home(t), gasFee('200000'), [...toLink, '--dry-run'])
    // Twice the quoted $0.10 has to arrive, with 0.2 USDC of fee and the slippage on top: $0.40.
    assert.match(r.out, /^Gas ahead: 0\.40\d* USDC -> ETH on eth/m)
  })

  test('nothing is sent when the fee for the stop-over’s gas is out of proportion, as the main transfer would be stuck there', async (t) => {
    const r = await chainer(await home(t), gasFee('450000'), [...toLink, '--yes'])
    assert.match(lastError(r.err) ?? '', /^Error: Cannot send gas ahead to Ethereum: the fees are out of proportion, more than 3 times as much would have to be sent for \$0\.20 of gas/)
    assert.deepEqual([r.code, r.broadcasts], [1, []])
  })

  test('a stop-over gas transfer that fails stops the command before the main transfer', async (t) => {
    const r = await chainer(await home(t), viaEthereum({ status: 'FAILED' }), [...toLink, '--yes'])
    assert.deepEqual([r.code, lastError(r.err), deposits(r)], [1, 'Error: The gas for eth did not arrive, so the main transfer was not started', 1])
  })

  test('a plan does not start when its stop-over gas failed', async (t) => {
    const world = viaEthereum({ status: 'FAILED' })
    const dir = await home(t)
    const plan = join(dir, 'plan.yaml')
    writeFileSync(plan, 'legs:\n  - { amount: 100, from: USDC@arb, to: USDC@eth }\n  - { amount: all, from: USDC@eth, to: LINK@eth }\n')
    const r = await chainer(dir, world, ['pipeline', 'run', plan, '--yes'], { input: 'yes\n' })
    assert.deepEqual([r.code, lastError(r.err), deposits(r)], [1, 'Error: The gas for eth did not arrive, so the main transfer was not started', 1])
  })

  test('a main transfer that fails gets no gas top-up', async (t) => {
    const world = viaEthereum({ status: 'FAILED', routes: [{ from: 'USDC@arb', to: 'USDC@eth', tool: 'stargate', rate: 0.999 }, { from: 'USDC@arb', to: 'ETH@eth', tool: 'stargate', rate: 0.000333 }] })
    const r = await chainer(await home(t), world, ['send', '100', 'USDC', 'arb', 'eth', '--yes'])
    assert.deepEqual([r.code, r.out.includes('Extra:'), r.out.includes('Gas top-up:'), deposits(r)], [1, true, false, 1])
  })

  test('stop-over gas without a route to the chain’s coin stops before anything is sent', async (t) => {
    const world = viaEthereum({ routes: viaEthereum().routes!.slice(0, 2) })
    const r = await chainer(await home(t), world, [...toLink, '--yes'])
    assert.deepEqual([lastError(r.err), r.broadcasts], ['Error: Cannot send gas ahead to Ethereum: No route found, also not through other chains.. Turn the gas top-up off (--gas-topup off) or get some ETH there first.', []])
  })

  test('stop-over gas that cannot be priced stops before anything is sent', async (t) => {
    // The next leg is quoted without cost and the chain's coin has no price, so the gas cannot be sized.
    const world = viaEthereum({ chains: standardWorld().chains.map((c) => (c.key === 'eth' ? { ...c, price: undefined } : c)), routes: [{ from: 'USDC@arb', to: 'USDC@eth', tool: 'stargate', rate: 0.999 }, { from: 'USDC@eth', to: 'LINK@eth', tool: '1inch', rate: 0.0666, gasUsd: 0 }] })
    const r = await chainer(await home(t), world, [...toLink, '--yes'])
    assert.match(lastError(r.err) ?? '', /^Error: Cannot send gas ahead to Ethereum: the gas price of the destination chain is unknown/)
  })

  test('a plan’s dry run notes stop-over gas it cannot arrange instead of stopping', async (t) => {
    const dir = await home(t)
    const plan = join(dir, 'plan.yaml')
    writeFileSync(plan, 'legs:\n  - { amount: 100, from: USDC@arb, to: USDC@eth }\n  - { amount: all, from: USDC@eth, to: LINK@eth }\n')
    const world = viaEthereum({ routes: viaEthereum().routes!.slice(0, 2) })
    const r = await chainer(dir, world, ['pipeline', 'run', plan, '--dry-run'])
    assert.match(r.out, /^Note: Cannot send gas ahead to Ethereum: /m)
  })

  test('a plan run that cannot arrange its stop-over gas stops before anything is sent', async (t) => {
    const dir = await home(t)
    const plan = join(dir, 'plan.yaml')
    writeFileSync(plan, 'legs:\n  - { amount: 100, from: USDC@arb, to: USDC@eth }\n  - { amount: all, from: USDC@eth, to: LINK@eth }\n')
    const r = await chainer(dir, viaEthereum({ routes: viaEthereum().routes!.slice(0, 2) }), ['pipeline', 'run', plan, '--yes'])
    assert.deepEqual([r.code, r.broadcasts], [1, []])
  })

  test('a sweep transfer that cannot pay its stop-over gas is reported and the command fails', async (t) => {
    const world = viaEthereum({ routes: viaEthereum().routes!.slice(0, 2) })
    // The whole USDC balance is swept, so nothing is left to pay the stop-over gas with.
    const r = await chainer(await home(t), world, ['sweep', 'arb', 'eth', '--target', 'LINK', '--tokens', 'USDC', '--yes'])
    assert.deepEqual([r.code, /^ {2}USDC: The wallet cannot pay the gas for Ethereum \(about 0\.20 USD\) on top of the transfer; send a smaller amount, or turn the gas top-up off \(--gas-topup off\)$/m.test(r.out), r.broadcasts], [1, true, []])
  })

  test('a sweep shows the worst case and the gas it sends ahead before it asks', async (t) => {
    const r = await chainer(await home(t), coinOverEthereum(), ['sweep', 'arb', 'eth', '--target', 'LINK'], { input: 'n\n' })
    assert.match(r.out, /^TOKEN\s+AMOUNT\s+-> RECEIVE\s+AT WORST\s/m)
    assert.match(r.out, /^Gas ahead: 0\.000067 ETH -> ETH on eth \(needed for the next leg\), via lifi\/stargate, gas and fees \$0\.10$/m)
    assert.deepEqual([r.out.indexOf('Gas ahead') < r.out.indexOf('Cancelled.'), r.broadcasts], [true, []])
  })

  test('a confirmed sweep sends the gas ahead, then the transfer', async (t) => {
    const r = await chainer(await home(t), coinOverEthereum(), ['sweep', 'arb', 'eth', '--target', 'LINK', '--yes'])
    assert.deepEqual([r.code, r.broadcasts.filter((b) => b.to === DIAMOND.toLowerCase()).map((b) => b.chain)], [0, ['arb', 'arb', 'eth']])
  })

  test('a plan shows its gas top-up, and that its costs are not known yet, before it asks', async (t) => {
    const dir = await home(t)
    const plan = join(dir, 'plan.yaml')
    writeFileSync(plan, 'legs:\n  - { amount: 100, from: USDC@arb, to: USDC@eth }\n')
    const world = viaEthereum({ routes: [{ from: 'USDC@arb', to: 'USDC@eth', tool: 'stargate', rate: 0.999 }, { from: 'USDC@arb', to: 'ETH@eth', tool: 'stargate', rate: 0.000333 }] })
    const r = await chainer(dir, world, ['pipeline', 'run', plan], { input: 'n\n' })
    assert.match(r.out, /^Extra: {5}0\.905666 USDC -> ETH on Ethereum after the transfer \(the recipient has none\), via lifi\/stargate, gas and fees \$0\.10$/m)
    assert.match(r.out, /^Gas and fees of the legs are not known yet: each leg is quoted when it starts\.$/m)
    assert.deepEqual([r.out.trim().split('\n').at(-1), r.broadcasts], ['Cancelled.', []])
  })

  test('a scheduled sweep waits while its total fees are above the limit', async (t) => {
    const dir = await home(t)
    const world = standardWorld({ routes: [{ from: 'USDC@arb', to: 'USDC@bas', tool: 'stargate', rate: 0.999, gasUsd: 0.5 }] })
    await chainer(dir, world, ['route', 'save-sweep', 'tidy', 'arb', 'bas', '--tokens', 'USDC'])
    await chainer(dir, world, ['schedule', 'add', 'tidy', '--when-fees-below', '0.1'], { input: 'yes\n' })
    const r = await chainer(dir, world, ['daemon', '--once'])
    assert.deepEqual([r.out.includes('Gas and fees are $0.50 in total, above the limit of $0.10; waiting.'), r.broadcasts], [true, []])
  })

  // ---- Ctrl-C ----

  test('Ctrl-C while a transfer is under way says it continues on chain and how to pick it up', { skip: noCtrlC }, async (t) => {
    // The bridge never finishes, so the run is still following it when Ctrl-C comes.
    const r = await chainer(await home(t), standardWorld({ status: 'PENDING' }), [...send100, '--yes'], { signalWhen: ({ log }) => log.filter((l) => l.kind === 'request' && l.url.includes('/v1/status')).length > 0 })
    assert.deepEqual([r.code, /Stopped\. A transaction already submitted continues on-chain; pick the run up again with "chainer resume [0-9a-f]{8}"\./.test(r.err)], [130, true])
  })

  test('the daemon keeps checking until Ctrl-C, then stops', { skip: noCtrlC }, async (t) => {
    const r = await chainer(await home(t), standardWorld(), ['daemon', '--poll', '60'], { signalWhen: ({ stdout }) => stdout.includes('Daemon started') })
    assert.deepEqual([r.out.includes('Daemon started, checking every 60 s; Ctrl-C stops it'), r.out.trim().split('\n').at(-1)!.endsWith('Daemon stopped')], [true, true])
  })

  // ---- on a terminal ----

  test('on a terminal the run is drawn as a list that updates in place', { skip: noTerminal }, async (t) => {
    const r = await chainer(await home(t), standardWorld(), [...send100, '--yes'], { tty: true })
    assert.deepEqual([r.out.includes('\x1b[J'), /✔ 1\. 100 USDC arb -> USDC bas via lifi\/stargate: received 99\.9 USDC/.test(r.out)], [true, true])
  })

  test('on a terminal the seed phrase is typed hidden, and backspace corrects it', { skip: noTerminal }, async (t) => {
    const dir = await home(t, { wallet: false })
    // "abandonX" corrected with backspace to "abandon", then the rest of the phrase.
    const typed = `${SEED.replace('abandon', 'abandonX\x7f')}\r`
    const r = await chainer(dir, standardWorld(), ['wallet', 'import'], { tty: true, answers: [[/Seed phrase or private key \(input hidden\): /, typed]] })
    assert.deepEqual([r.out.includes(`Wallet "main" saved. EVM address: ${ME}`), r.out.includes('abandon abandon')], [true, false])
  })

  test('on a terminal Ctrl-C at a hidden prompt cancels', { skip: noTerminal }, async (t) => {
    const dir = await home(t, { wallet: false })
    const r = await chainer(dir, standardWorld(), ['wallet', 'import'], { tty: true, answers: [[/Seed phrase or private key/, '\x03']] })
    assert.match(r.out, /Error: Cancelled/)
  })

  test('without CHAINER_PASSWORD the password is asked once on the terminal and kept for the run', { skip: noTerminal }, async (t) => {
    const r = await chainer(await home(t), standardWorld(), [...send100], { tty: true, password: null, answers: [[/\[y\/N\] /, 'y\r'], [/Wallet password: /, `${PASSWORD}\r`]] })
    assert.deepEqual([r.out.match(/Wallet password: /g)?.length, r.out.includes('Done. Received 99.9 USDC')], [1, true])
  })

  test('a new wallet’s password is asked twice on the terminal', { skip: noTerminal }, async (t) => {
    const dir = await home(t, { wallet: false })
    const r = await chainer(dir, standardWorld(), ['wallet', 'import'], {
      tty: true,
      password: null,
      answers: [
        [/Seed phrase or private key/, `${SEED}\r`],
        [/Choose a wallet password/, `${PASSWORD}\r`],
        [/Repeat the password: /, `${PASSWORD}\r`],
      ],
    })
    assert.match(r.out, new RegExp(`Wallet "main" saved\\. EVM address: ${ME}`))
  })
})
