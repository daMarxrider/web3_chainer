// The real chainer command against a fake network: what it sends extra for gas and how much of a whole balance
// goes. All of it is known before the question, and exactly that is sent afterwards, also when quotes move.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { decodeFunctionData, erc20Abi } from 'viem'
import { must } from '../../../testing/kit.ts'
import { coinOverEthereum } from '../../../testing/fakenet/worlds.ts'
import type { World, WorldRoute } from '../../../testing/fakenet/world.ts'
import { chainer, DIAMOND, home, lastError, ME, noTerminal, standardWorld, TOKENS, ZERO, type Run } from './run.ts'

const ETHER = 1_000_000_000_000_000_000n
/** What each transaction to the bridge moves: the coin it carries, or the token approved for it right before. */
function sent(r: Run): [chain: string, amount: bigint][] {
  let approved = 0n
  return r.broadcasts.flatMap((b): [string, bigint][] => {
    if (b.to === DIAMOND.toLowerCase()) return [[b.chain, b.value || approved]]
    approved = (decodeFunctionData({ abi: erc20Abi, data: must(b.data, 'an approval') }).args as readonly [string, bigint])[1]
    return []
  })
}
/** An amount printed for a label, in the units of a token with so many decimals. */
const shown = (r: Run, pattern: RegExp) => Number(must(pattern.exec(r.out)?.[1], `"${pattern.source}" in the output`))
/** Answers the question with yes after the world has changed. */
const yesOnceItIs = (dir: string, world: World) => ({
  tty: true,
  answers: [[/\[y\/N\] /, () => (writeFileSync(join(dir, 'world.json'), JSON.stringify(world)), 'y\r')], [/Type "yes" to confirm/, 'yes\r']] as [RegExp, string | (() => string)][],
})
/** For a plan, which asks about restricted services also with --yes. */
const yes = { input: 'yes\n' }
/** The world with a bridge that keeps something of every transfer over a route. */
const keeping = (world: World, to: string, keeps: string): World => ({ ...world, routes: must(world.routes, 'routes').map((w): WorldRoute => (w.to === to ? { ...w, keeps } : w)) })

const usdcArb = `arb:${TOKENS.usdcArb.address}`
const usdcEth = `eth:${TOKENS.usdcEth.address}`
/** USDC on Arbitrum and some ETH for fees there; no ETH on Ethereum, which is the stop-over. */
const overEthereum = (over: Partial<World> = {}): World =>
  standardWorld({
    balances: { [ME]: { [usdcArb]: '1000000000', [`arb:${ZERO}`]: '10000000000000000', [usdcEth]: '1000000000' } },
    routes: [
      { from: 'USDC@arb', to: 'USDC@eth', tool: 'stargate', rate: 0.999 },
      { from: 'USDC@eth', to: 'LINK@eth', tool: '1inch', rate: 0.0666 },
      { from: 'USDC@arb', to: 'ETH@eth', tool: 'stargate', rate: 0.000333 },
    ],
    ...over,
  })
const plan = (dir: string, legs: string[]) => {
  const file = join(dir, 'plan.yaml')
  writeFileSync(file, `legs:\n${legs.map((l) => `  - ${l}\n`).join('')}`)
  return ['pipeline', 'run', file]
}
const toLink = ['{ amount: 100, from: USDC@arb, to: USDC@eth }', '{ amount: all, from: USDC@eth, to: LINK@eth }']
const sweepToLink = ['sweep', 'arb', 'eth', '--target', 'LINK']

describe('gas transfers and whole balances', { concurrency: 4 }, () => {
  // ---- the amount allows for the bridge's fee, and is what is sent ----

  test('a sweep sends the gas it showed, sized so that enough arrives after the bridge’s fee', async (t) => {
    const keeps = 30_000_000_000_000n
    const r = await chainer(await home(t), keeping(coinOverEthereum(), 'ETH@eth', keeps.toString()), [...sweepToLink, '--yes'])
    const [[, gas], [, main]] = sent(r) as [[string, bigint], [string, bigint]]
    // Twice the next leg's $0.10, at worst, at $3000.
    assert.ok((Number(gas - keeps) / 1e18) * 0.999 * 0.995 * 3000 >= 0.2, String(gas))
    assert.ok(Math.abs(shown(r, /^Gas ahead: ([\d.]+) ETH/m) * 1e18 - Number(gas)) < 1e12)
    assert.ok(Math.abs(shown(r, /^ETH\s+([\d.]+) ETH/m) * 1e18 - Number(main)) < 1e12)
  })

  test('a plan sends the gas it showed, sized so that enough arrives after the bridge’s fee', async (t) => {
    const dir = await home(t)
    const r = await chainer(dir, keeping(overEthereum(), 'ETH@eth', '200000'), [...plan(dir, toLink), '--yes'], yes)
    const gas = must(sent(r)[0], 'the gas')[1]
    // The node says $0.45 for a transaction, and twice that has to arrive.
    assert.ok((Number(gas) / 1e6 - 0.2) * 0.999 * 0.995 >= 0.9, String(gas))
    assert.ok(Math.abs(shown(r, /^Gas ahead: ([\d.]+) USDC/m) * 1e6 - Number(gas)) <= 1)
    assert.deepEqual(sent(r).map(([chain]) => chain), ['arb', 'arb', 'eth'])
  })

  for (const [what, world, args] of [
    ['sweep', coinOverEthereum(), () => sweepToLink],
    ['plan', overEthereum(), (dir: string) => plan(dir, toLink)],
  ] as const) {
    test(`a ${what} whose gas transfer got cheaper after the question still sends what was shown`, { skip: noTerminal }, async (t) => {
      const dir = await home(t)
      const fee = what === 'sweep' ? '30000000000000' : '200000'
      const before = keeping(world, 'ETH@eth', fee)
      const other = await home(t)
      const usual = await chainer(other, before, [...args(other), '--yes'], yes)
      const r = await chainer(dir, before, args(dir), yesOnceItIs(dir, world))
      assert.deepEqual([sent(r)[0], sent(r).length], [sent(usual)[0], 3])
    })

    test(`a ${what} whose gas transfer would deliver less than shown sends nothing at all`, { skip: noTerminal }, async (t) => {
      const dir = await home(t)
      const [before, after] = what === 'sweep' ? ['30000000000000', '33000000000000'] : ['200000', '230000']
      const r = await chainer(dir, keeping(world, 'ETH@eth', before), args(dir), yesOnceItIs(dir, keeping(world, 'ETH@eth', after)))
      assert.deepEqual([r.code, r.broadcasts], [1, []])
      assert.match(r.out, /fell below the minimum of the planned route/)
    })
  }

  // ---- gas once per address ----

  const DAI = { chain: 'bas', symbol: 'DAI', address: `0x${'7'.repeat(40)}`, decimals: 18, price: 1 }
  const toDai = ['{ amount: 100, from: USDC@arb, to: USDC@bas }', '{ amount: all, from: USDC@bas, to: DAI@bas }']

  test('a plan whose stop-over is at the recipient’s address buys gas there once', async (t) => {
    const dir = await home(t)
    const world = standardWorld({
      tokens: [...Object.values(TOKENS), DAI],
      balances: { [ME]: { [`arb:${ZERO}`]: '10000000000000000', [usdcArb]: '1000000000', [`bas:${TOKENS.usdcBas.address}`]: '100000000' } },
      routes: [
        { from: 'USDC@arb', to: 'USDC@bas', tool: 'stargate', rate: 0.999 },
        { from: 'USDC@bas', to: 'DAI@bas', tool: 'uni', rate: 1 },
        { from: 'USDC@arb', to: 'ETH@bas', tool: 'stargate', rate: 0.000333 },
      ],
    })
    const r = await chainer(dir, world, [...plan(dir, toDai), '--yes'], yes)
    assert.deepEqual([/^Gas ahead: /m.test(r.out), /^Extra: /m.test(r.out), sent(r).length], [true, false, 3])
    assert.match(r.out, /^No gas top-up: the gas sent ahead for the stop-over goes to the recipient already\.$/m)
  })

  // ---- nothing goes ahead of a transfer that cannot follow ----

  for (const [what, args] of [
    ['send', () => ['send', '100', 'USDC', 'arb', 'LINK', 'eth']],
    ['sweep', () => [...sweepToLink, '--tokens', 'USDC']],
    ['plan', (dir: string) => plan(dir, toLink)],
  ] as const) {
    test(`a ${what} that cannot pay its network fees after the gas ahead is refused before the question`, async (t) => {
      const dir = await home(t)
      // Two transactions cost 0.0006 ETH; the sweep gets a token balance that leaves room for the gas.
      const world = overEthereum({ balances: { [ME]: { [usdcArb]: '1000000000', [`arb:${ZERO}`]: '500000000000000' } } })
      const r = await chainer(dir, world, args(dir), { input: 'n\n' })
      assert.deepEqual([r.code, r.broadcasts], [1, []])
      if (what !== 'sweep') assert.match(lastError(r.err) ?? '', /^Error: The wallet does not hold enough ETH on Arbitrum for the network fees/)
    })
  }

  test('a sweep checks the balance again before it sends gas ahead', { skip: noTerminal }, async (t) => {
    const dir = await home(t)
    const poorer = coinOverEthereum({ balances: { [ME]: { [`arb:${ZERO}`]: (ETHER / 2n).toString() } } })
    const r = await chainer(dir, coinOverEthereum(), sweepToLink, yesOnceItIs(dir, poorer))
    assert.deepEqual([r.code, r.broadcasts], [1, []])
    assert.match(r.out, /ETH stopped: The wallet does not hold enough ETH for this transfer, the gas it sends ahead and the network fees; nothing was sent/)
  })

  // ---- sweeps ----

  /** The world with so much ETH at the stop-over on Ethereum. */
  const withGasThere = (world: World, wei: string): World => ({ ...world, balances: { [ME]: { ...world.balances?.[ME], [`eth:${ZERO}`]: wei } } })

  test('a sweep looks again which stop-overs need gas and leaves out what is there by now', { skip: noTerminal }, async (t) => {
    // A folder each: the fake nonce starts anew, and one wallet cannot send the same transaction twice.
    const [dir, other] = [await home(t), await home(t)]
    // $0.10 covers the next leg, a little less does not.
    const enough = await chainer(dir, coinOverEthereum(), sweepToLink, yesOnceItIs(dir, withGasThere(coinOverEthereum(), '33333333333334')))
    const little = await chainer(other, coinOverEthereum(), sweepToLink, yesOnceItIs(other, withGasThere(coinOverEthereum(), '33000000000000')))
    assert.deepEqual([enough, little].map((r) => sent(r).map(([chain]) => chain)), [['arb', 'eth'], ['arb', 'arb', 'eth']])
  })

  test('the location form of a sweep covers the services its gas transfers use', async (t) => {
    const world = coinOverEthereum()
    world.routes = must(world.routes, 'routes').map((w) => (w.to === 'ETH@eth' ? { ...w, tool: 'across' } : w))
    const r = await chainer(await home(t), world, [...sweepToLink, '--yes'], { input: 'no\n' })
    assert.match(r.err, /^ {2}Across - /m)
    assert.deepEqual([r.out.includes('the location confirmation was not given. Nothing was sent.'), r.broadcasts], [true, []])
  })

  /** ETH goes over Ethereum with gas ahead; the whole USDC balance goes there too and leaves nothing to pay gas with. */
  const mixed = (): World => {
    const coin = coinOverEthereum()
    return { ...coin, balances: { [ME]: { ...coin.balances?.[ME], [usdcArb]: '100000000' } }, routes: [...must(coin.routes, 'routes'), { from: 'USDC@arb', to: 'USDC@eth', tool: 'stargate', rate: 0.999 }, { from: 'USDC@arb', to: 'ETH@eth', tool: 'stargate', rate: 0.000333 }] }
  }

  test('a sweep that leaves out a token because of its gas sends the others and fails at the end', async (t) => {
    const r = await chainer(await home(t), mixed(), [...sweepToLink, '--yes'])
    assert.match(r.out, /^ {2}USDC: The wallet cannot pay the gas for Ethereum/m)
    assert.deepEqual([r.code, sent(r).map(([chain]) => chain)], [1, ['arb', 'arb', 'eth']])
  })

  test('sweep --json has the worst case and the gas of each transfer', async (t) => {
    const r = await chainer(await home(t), coinOverEthereum(), [...sweepToLink, '--json'])
    const [item] = (JSON.parse(r.out.slice(r.out.indexOf('{'))) as { items: { amount: string; toAmount: string; toAmountMin: string; gasAhead: { chain: string; amount: string; via: string }[] }[] }).items
    const { toAmount, toAmountMin, gasAhead } = must(item, 'a transfer')
    assert.equal(BigInt(toAmountMin), (BigInt(toAmount) * 995n) / 1000n)
    assert.deepEqual(gasAhead.map((g) => [g.chain, g.via]), [['eth', 'lifi/stargate']])
    assert.match(gasAhead[0]?.amount ?? '', /^670\d{11}$/)
  })

  test('a sweep counts the gas on a stop-over once: what its first transfer uses is gone for the second', async (t) => {
    // Each of the two transfers needs $0.10 there. USDC goes first.
    const gasFor = async (wei: string) => (await chainer(await home(t), withGasThere(mixed(), wei), [...sweepToLink, '--dry-run'])).out.match(/^Gas ahead: /gm)?.length ?? 0
    assert.deepEqual([await gasFor('50000000000000'), await gasFor('70000000000000')], [1, 0])
  })

  // ---- the whole balance ----

  const ONE = { [ME]: { [`arb:${ZERO}`]: ETHER.toString(), [`bas:${ZERO}`]: '1' } }
  const dear: WorldRoute = { from: 'ETH@arb', to: 'ETH@bas', tool: 'stargate', rate: 0.99, gasUsd: 60 }
  const cheap: WorldRoute = { from: 'ETH@arb', to: 'ETH@bas', tool: 'across', rate: 1, gasUsd: 1 }
  const saveAll = (dir: string, ...extra: string[]) => chainer(dir, standardWorld({ balances: ONE, routes: [dear] }), ['route', 'save', 'x', 'all', 'ETH', 'arb', 'bas', ...extra])
  const runX = ['route', 'run', 'x', '--gas-topup', 'off']

  test('a saved route for all of the gas coin keeps back what its own path needs and sends what it shows', async (t) => {
    const dir = await home(t)
    await saveAll(dir)
    const r = await chainer(dir, standardWorld({ balances: ONE, routes: [cheap, dear] }), [...runX, '--yes'])
    // Twice the $60 of the saved path, not of the cheaper one: 0.04 ETH.
    assert.match(r.out, /^0\.96 ETH on Arbitrum/m)
    assert.match(r.out, /lifi\/stargate\s+0\.9504 ETH\s+0\.945648 ETH\s/)
    assert.deepEqual(sent(r), [['arb', 960_000_000_000_000_000n]])
  })

  test('the minimum of a saved route for all of the gas coin stops it when its own path cannot hold it', async (t) => {
    const dir = await home(t)
    await saveAll(dir, '--min', '0.98')
    const r = await chainer(dir, standardWorld({ balances: ONE, routes: [cheap, dear] }), [...runX, '--yes'])
    assert.match(lastError(r.err) ?? '', /^Error: The result \(945648000000000000 at worst\) is below the minimum you saved/)
    assert.deepEqual(r.broadcasts, [])
  })

  test('a path that got dearer after the question does not change what is sent', { skip: noTerminal }, async (t) => {
    const dir = await home(t)
    await saveAll(dir)
    const world = (gasUsd: number) => standardWorld({ balances: ONE, routes: [{ ...dear, gasUsd }] })
    const r = await chainer(dir, world(60), runX, yesOnceItIs(dir, world(90)))
    assert.deepEqual(sent(r), [['arb', 960_000_000_000_000_000n]])
  })

  test('a saved route for a whole balance leaves nothing for an extra transfer', async (t) => {
    const dir = await home(t)
    const world = standardWorld({ balances: { [ME]: { [usdcArb]: '1000000000', [`arb:${ZERO}`]: '10000000000000000' } }, routes: [{ from: 'USDC@arb', to: 'USDC@bas', tool: 'stargate', rate: 0.999 }, { from: 'USDC@arb', to: 'ETH@bas', tool: 'stargate', rate: 0.000333 }] })
    await chainer(dir, world, ['route', 'save', 'x', 'all', 'USDC', 'arb', 'bas'])
    const r = await chainer(dir, world, ['route', 'run', 'x', '--yes'])
    assert.match(r.out, /^No gas top-up: the wallet cannot pay the extra amount on top of the transfer\.$/m)
    assert.deepEqual(sent(r), [['arb', 1_000_000_000n]])
  })

  // ---- plans ----

  /** A plan that ends with USDC on Base, where the recipient has no ETH, after a stop-over in USDC on Ethereum. */
  const toBase = (usdc: string) =>
    overEthereum({
      balances: { [ME]: { [usdcArb]: usdc, [`arb:${ZERO}`]: '10000000000000000', [usdcEth]: '100000000' } },
      routes: [
        { from: 'USDC@arb', to: 'USDC@eth', tool: 'stargate', rate: 0.999 },
        { from: 'USDC@eth', to: 'USDC@bas', tool: 'stargate', rate: 0.999 },
        { from: 'USDC@arb', to: 'ETH@eth', tool: 'stargate', rate: 0.000333 },
        { from: 'USDC@arb', to: 'ETH@bas', tool: 'stargate', rate: 0.000333 },
      ],
    })
  const endsOnBase = ['{ amount: 100, from: USDC@arb, to: USDC@eth }', '{ amount: all, from: USDC@eth, to: USDC@bas }']

  test('a plan sends its confirmed top-up last', async (t) => {
    const dir = await home(t)
    const r = await chainer(dir, toBase('1000000000'), [...plan(dir, endsOnBase), '--yes'], yes)
    const moves = sent(r)
    assert.deepEqual(moves.map(([chain]) => chain), ['arb', 'arb', 'eth', 'arb'])
    assert.ok(Math.abs(shown(r, /^Extra: +([\d.]+) USDC/m) * 1e6 - Number(moves[3]?.[1])) <= 1)
  })

  test('the top-up of a plan is not paid with what the gas for its stop-over takes', async (t) => {
    const dir = await home(t)
    // 100 USDC and 1.50 more: enough for either extra of about 0.91, not for both.
    const r = await chainer(dir, toBase('101500000'), [...plan(dir, endsOnBase), '--yes'], yes)
    assert.match(r.out, /^No gas top-up: the wallet cannot pay/m)
    assert.deepEqual(sent(r).map(([chain]) => chain), ['arb', 'arb', 'eth'])
  })

  // ---- damaged run files ----

  test('status names a run file that cannot be read and shows the other runs', async (t) => {
    const dir = await home(t)
    await chainer(dir, standardWorld(), ['send', '100', 'USDC', 'arb', 'bas', '--yes', '--gas-topup', 'off'])
    writeFileSync(join(dir, 'pipelines', 'dead0000.json'), '{"id":')
    const all = await chainer(dir, standardWorld(), ['status'])
    const one = await chainer(dir, standardWorld(), ['resume', 'dead'])
    assert.match(all.out, /\sdone\s+1\/1\s+100 USDC arb -> USDC bas/)
    assert.match(all.err, /^Warning: The run file pipelines\/dead0000\.json cannot be read, so it is unclear what this run sent/m)
    assert.match(lastError(one.err) ?? '', /^Error: The run file pipelines\/dead0000\.json cannot be read/)
  })
})
