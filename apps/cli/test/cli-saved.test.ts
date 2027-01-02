// The real chainer command against a fake network: saved routes, sweeps, plan files, schedules and the daemon.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { decodeFunctionData, erc20Abi } from 'viem'
import { defaultSettings, saveSettings, type PipelineRecord, type Settings } from '@chainer/core'
import { fileStore } from '../src/env.ts'
import { chainer, DIAMOND, FRIEND, home, KEY, KEY_ADDRESS, lastError, ME, standardWorld, TOKENS, ZERO, type Run, noCtrlC } from './run.ts'
import { must } from '../../../testing/kit.ts'
import type { World } from '../../../testing/fakenet/world.ts'

const approvedAmount = (data: `0x${string}`) => (decodeFunctionData({ abi: erc20Abi, data }).args as readonly [string, bigint])[1]
const saveNightly = (dir: string, world: World = standardWorld(), extra: string[] = []) => chainer(dir, world, ['route', 'save', 'nightly', '100', 'USDC', 'arb', 'bas', ...extra])

describe('saved routes, sweeps, plans and schedules', { concurrency: 4 }, () => {
  // ---- saving routes ----

  test('a saved route keeps its tokens, amount and path', async (t) => {
    assert.equal((await saveNightly(await home(t))).out.trim(), 'Saved "nightly": fixed amount USDC@arb -> USDC@bas via lifi/stargate')
  })

  test('a saved route keeps a minimum and the fallback when asked', async (t) => {
    const r = await saveNightly(await home(t), standardWorld(), ['--min', '99', '--fallback'])
    assert.equal(r.out.trim(), 'Saved "nightly": fixed amount USDC@arb -> USDC@bas via lifi/stargate (best route if gone), at least 99000000 (smallest units)')
  })

  test('a route saved for "all" keeps "all", quoted on the current balance', async (t) => {
    const r = await chainer(await home(t), standardWorld(), ['route', 'save', 'everything', 'all', 'USDC', 'arb', 'bas'])
    assert.equal(r.out.trim(), 'Saved "everything": all USDC@arb -> USDC@bas via lifi/stargate')
  })

  test('a route for "all" of a token the wallet does not hold is refused', async (t) => {
    const r = await chainer(await home(t), standardWorld(), ['route', 'save', 'x', 'all', 'LINK', 'eth', 'bas'])
    assert.equal(lastError(r.err), 'Error: The wallet holds no LINK on Ethereum to base the route on')
  })

  test('saving a route with too few details shows how', async (t) => {
    assert.equal(lastError((await chainer(await home(t), standardWorld(), ['route', 'save', 'x', '100', 'USDC'])).err), 'Error: Use: chainer route save <name> <amount|all> <token> <chain> [<to-token>] <to-chain>')
  })

  test('routes are not saved on test networks', async (t) => {
    assert.match(lastError((await saveNightly(await home(t), standardWorld(), ['--testnet'])).err) ?? '', /^Error: Save routes without --testnet/)
  })

  test('saved routes are listed with what they do', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    assert.deepEqual((await chainer(dir, standardWorld(), ['route', 'list'])).out.trim().split('\n'), ['NAME     WHAT', 'nightly  fixed amount USDC@arb -> USDC@bas via lifi/stargate'])
  })

  test('saved routes are listed as JSON', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    assert.equal(JSON.parse((await chainer(dir, standardWorld(), ['route', 'list', '--json'])).out)[0].amount, '100000000')
  })

  test('a saved route is shown in full', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    assert.equal(JSON.parse((await chainer(dir, standardWorld(), ['route', 'show', 'nightly'])).out).via, 'lifi/stargate')
  })

  test('a saved route is removed', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    await chainer(dir, standardWorld(), ['route', 'remove', 'nightly'])
    assert.match((await chainer(dir, standardWorld(), ['route', 'list'])).out, /^No saved routes\./)
  })

  test('a route subcommand without a name shows how to use it', async (t) => {
    assert.equal(lastError((await chainer(await home(t), standardWorld(), ['route', 'show'])).err), 'Error: Use: chainer route save | save-sweep | list | show | remove | run')
  })

  test('an unknown route subcommand shows how to use it', async (t) => {
    assert.equal(lastError((await chainer(await home(t), standardWorld(), ['route', 'burn', 'x'])).err), 'Error: Use: chainer route save | save-sweep | list | show | remove | run')
  })

  test('a saved sweep keeps its chains, tokens and target', async (t) => {
    const r = await chainer(await home(t), standardWorld(), ['route', 'save-sweep', 'tidy', 'arb', 'bas', '--tokens', 'USDC,ETH', '--target', 'USDC'])
    assert.equal(r.out.trim(), 'Saved "tidy": sweep arb -> bas of USDC,ETH as USDC')
  })

  test('a saved sweep needs both chains', async (t) => {
    assert.equal(lastError((await chainer(await home(t), standardWorld(), ['route', 'save-sweep', 'tidy', 'arb'])).err), 'Error: Use: chainer route save-sweep <name> <from-chain> <to-chain> [--tokens ...] [--target ...]')
  })

  test('sweeps are not saved on test networks', async (t) => {
    assert.equal(lastError((await chainer(await home(t), standardWorld(), ['route', 'save-sweep', 'tidy', 'arb', 'bas', '--testnet'])).err), 'Error: Save routes without --testnet')
  })

  // ---- running saved routes ----

  test('a saved route runs along its saved path', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    const r = await chainer(dir, standardWorld(), ['route', 'run', 'nightly', '--yes'])
    assert.deepEqual([r.out.includes('Route:     lifi/stargate'), r.out.trim().split('\n').at(-1)], [true, `Done. Received 99.9 USDC at ${ME}`])
  })

  test('a dry run of a saved route sends nothing', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    const r = await chainer(dir, standardWorld(), ['route', 'run', 'nightly', '--dry-run'])
    assert.deepEqual([r.out.trim().split('\n').at(-1), r.broadcasts], ['Dry run: nothing was signed or sent.', []])
  })

  test('declining a saved route’s run sends nothing', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    const r = await chainer(dir, standardWorld(), ['route', 'run', 'nightly'], { input: 'n\n' })
    assert.deepEqual([r.out.trim().split('\n').at(-1), r.broadcasts], ['Cancelled.', []])
  })

  const hopOnly = () => standardWorld({ routes: [{ from: 'USDC@arb', to: 'USDC@bas', tool: 'hop', rate: 0.998 }] })

  test('a saved route whose path is gone stops, without a fallback', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    const r = await chainer(dir, hopOnly(), ['route', 'run', 'nightly', '--yes'])
    assert.deepEqual([lastError(r.err), r.broadcasts], ['Error: The saved path "lifi/stargate" is no longer offered. Run it again with the fallback allowed, or save a new route.', []])
  })

  test('a saved route whose path is gone takes the best route now, with the fallback', async (t) => {
    const dir = await home(t)
    await saveNightly(dir, standardWorld(), ['--fallback'])
    const r = await chainer(dir, hopOnly(), ['route', 'run', 'nightly', '--dry-run'])
    assert.match(r.out, /^The saved path "lifi\/stargate" is gone; using the best route now: lifi\/hop$/m)
  })

  test('a saved route whose result is below its minimum sends nothing', async (t) => {
    const dir = await home(t)
    await saveNightly(dir, standardWorld(), ['--min', '99.9'])
    const r = await chainer(dir, standardWorld(), ['route', 'run', 'nightly', '--yes'])
    assert.deepEqual([lastError(r.err), r.broadcasts], ['Error: The result (99400500 at worst) is below the minimum you saved (99900000); nothing was sent', []])
  })

  test('a route saved for "all" sends the whole balance at the time it runs', async (t) => {
    const dir = await home(t)
    await chainer(dir, standardWorld(), ['route', 'save', 'everything', 'all', 'USDC', 'arb', 'bas'])
    const r = await chainer(dir, standardWorld(), ['route', 'run', 'everything', '--yes'])
    assert.equal(approvedAmount(r.broadcasts[0]!.data!), 1_000_000_000n)
  })

  test('a route saved for all of the gas coin states amounts for what is sent, not for the balance', async (t) => {
    const dir = await home(t)
    const world = standardWorld({ balances: { [ME]: { [`arb:${ZERO}`]: '1000000000000000000' } }, routes: [{ from: 'ETH@arb', to: 'ETH@bas', tool: 'stargate', rate: 1, gasUsd: 30 }] })
    await chainer(dir, world, ['route', 'save', 'everything', 'all', 'ETH', 'arb', 'bas'])
    const r = await chainer(dir, world, ['route', 'run', 'everything', '--yes', '--gas-topup', 'off'])
    // Twice the quoted $30 is kept back: 0.02 ETH at $3000.
    assert.match(r.out, /^0\.98 ETH on Arbitrum -> ETH on Base/m)
    assert.match(r.out, /lifi\/stargate\s+0\.98 ETH\s+0\.9751 ETH\s/)
    assert.equal(r.broadcasts.at(-1)?.value, 980_000_000_000_000_000n)
  })

  test('running a saved route warns that the issuer of USDC can freeze it', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    const r = await chainer(dir, standardWorld(), ['route', 'run', 'nightly', '--dry-run', '--gas-topup', 'off'])
    assert.match(r.out, /^Warning: {3}You receive USDC on Base\. Its issuer can freeze/m)
  })

  test('a journal entry that is cut off is named and does not stop status', async (t) => {
    const dir = await home(t)
    await chainer(dir, standardWorld(), ['send', '100', 'USDC', 'arb', 'bas', '--yes', '--gas-topup', 'off'])
    const store = fileStore(dir)
    const key = must((await store.keys('pipelines/'))[0], 'a run')
    const record = JSON.parse(must(await store.get(key), 'the run')) as PipelineRecord
    const leg = must(record.legs[0], 'a leg')
    delete leg.receivedIsEstimate
    await store.set(key, JSON.stringify(record))
    await store.set(`journal/${String(leg.transferId)}.json`, '{"id":')
    const r = await chainer(dir, standardWorld(), ['status'])
    assert.deepEqual([r.code, r.out.includes(`Warning:   run ${record.id.slice(0, 8)}: The journal entry journal/${String(leg.transferId)}.json cannot be read`)], [0, true])
  })

  test('a saved route for more than the wallet holds is refused', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    const r = await chainer(dir, standardWorld({ balances: {} }), ['route', 'run', 'nightly', '--yes'])
    assert.equal(lastError(r.err), 'Error: The wallet holds 0 USDC on Arbitrum, not enough for this saved route')
  })

  test('a saved route keeps its recipient', async (t) => {
    const dir = await home(t)
    await saveNightly(dir, standardWorld(), ['--to', FRIEND])
    const r = await chainer(dir, standardWorld(), ['route', 'run', 'nightly', '--yes'])
    assert.equal(r.out.trim().split('\n').at(-1), `Done. Received 99.9 USDC at ${FRIEND}`)
  })

  test('running a saved route that does not exist says how to list them', async (t) => {
    assert.equal(lastError((await chainer(await home(t), standardWorld(), ['route', 'run', 'nope'])).err), 'Error: No saved route "nope". List them with "chainer route list".')
  })

  // ---- sweeps ----

  const sweepWorld = (over: Partial<World> = {}) =>
    standardWorld({
      routes: [
        { from: 'USDC@arb', to: 'USDC@bas', tool: 'stargate', rate: 0.999 },
        { from: 'ETH@arb', to: 'ETH@bas', tool: 'stargate', rate: 0.999, gasUsd: 0.05 },
      ],
      ...over,
    })

  test('a sweep plan lists each token’s transfer, the coin last, and the recipient', async (t) => {
    const r = await chainer(await home(t), sweepWorld(), ['sweep', 'arb', 'bas', '--dry-run'])
    const rows = r.out.split('\n').filter((l) => /^(USDC|ETH)\s/.test(l)).map((l) => l.split(/\s{2,}/)[0])
    assert.deepEqual([rows, r.out.includes(`Recipient: ${ME} on Base`), r.out.trim().split('\n').at(-1)], [['USDC', 'ETH'], true, 'Dry run: nothing was signed or sent.'])
  })

  test('tokens a sweep cannot move are listed with the reason', async (t) => {
    const r = await chainer(await home(t), sweepWorld({ routes: [{ from: 'USDC@arb', to: 'USDC@bas', tool: 'stargate', rate: 0.999 }] }), ['sweep', 'arb', 'bas', '--dry-run'])
    assert.match(r.out, /^Skipped:\n {2}ETH: no route$/m)
  })

  test('a sweep with nothing to move says so', async (t) => {
    const r = await chainer(await home(t), sweepWorld({ balances: {} }), ['sweep', 'arb', 'bas'])
    assert.equal(r.out.trim().split('\n').at(-1), 'Nothing to send.')
  })

  test('a sweep sends each token as its own transfer', async (t) => {
    const r = await chainer(await home(t), sweepWorld(), ['sweep', 'arb', 'bas', '--yes'])
    assert.deepEqual([r.out.includes('[1/2] USDC'), r.out.includes('[2/2] ETH'), r.broadcasts.filter((b) => b.to === DIAMOND.toLowerCase()).length], [true, true, 2])
  })

  test('a sweep limited to some tokens moves only those', async (t) => {
    const r = await chainer(await home(t), sweepWorld(), ['sweep', 'arb', 'bas', '--tokens', 'USDC', '--yes'])
    assert.deepEqual(r.broadcasts.filter((b) => b.to === DIAMOND.toLowerCase()).length, 1)
  })

  test('a sweep into one target token asks for routes to that token', async (t) => {
    const world = sweepWorld({ routes: [{ from: 'USDC@arb', to: 'ETH@bas', tool: 'stargate', rate: 0.000333 }, { from: 'ETH@arb', to: 'ETH@bas', tool: 'stargate', rate: 0.999 }] })
    const r = await chainer(await home(t), world, ['sweep', 'arb', 'bas', '--target', 'ETH', '--dry-run'])
    assert.match(r.out, /^USDC\s+1000 USDC\s+0\.333 ETH\s/m)
  })

  test('declining a sweep sends nothing', async (t) => {
    const r = await chainer(await home(t), sweepWorld(), ['sweep', 'arb', 'bas'], { input: 'n\n' })
    assert.deepEqual([r.out.trim().split('\n').at(-1), r.broadcasts], ['Cancelled.', []])
  })

  test('a sweep transfer that fails is reported and the command fails, after the others ran', async (t) => {
    const r = await chainer(await home(t), sweepWorld({ receipt: 'reverted' }), ['sweep', 'arb', 'bas', '--yes'])
    assert.deepEqual([r.code, r.out.includes('[2/2] ETH')], [1, true])
  })

  test('a sweep says when the curated token list could not be loaded', async (t) => {
    const r = await chainer(await home(t), sweepWorld(), ['sweep', 'arb', 'bas', '--dry-run'])
    assert.match(r.out, /^Note: The token list could not be loaded \(tokens\.uniswap\.org responded 404: not found\); tokens are judged by LI\.FI's screening only$/m)
  })

  test('a sweep never moves a token LI.FI flags as a scam', async (t) => {
    const world = sweepWorld({ tokens: [...Object.values(TOKENS), { chain: 'arb', symbol: 'FREE', address: '0x9999999999999999999999999999999999999999', decimals: 18, price: 1, status: 'flagged' }], balances: { [ME]: { [`arb:0x9999999999999999999999999999999999999999`]: '5000000000000000000' } } })
    const r = await chainer(await home(t), world, ['sweep', 'arb', 'bas', '--dry-run'])
    assert.equal(r.out.trim().split('\n').at(-1), 'Nothing to send.')
  })

  test('a sweep into a flagged target token is refused', async (t) => {
    const world = sweepWorld({ tokens: [...Object.values(TOKENS), { chain: 'bas', symbol: 'FREE', address: '0x9999999999999999999999999999999999999999', decimals: 18, status: 'flagged' }] })
    assert.equal(lastError((await chainer(await home(t), world, ['sweep', 'arb', 'bas', '--target', 'FREE'])).err), 'Error: FREE on Base is flagged by LI.FI\'s token screening as a likely scam')
  })

  /** Base's USDC is neither on a token list nor checked by LI.FI. */
  const uncheckedUsdc = () => sweepWorld({ tokens: Object.values(TOKENS).map((t) => (t === TOKENS.usdcBas ? { ...t, status: 'unverified' as const } : t)) })

  test('a sweep does not pick a destination token nobody has checked, and says to name one', async (t) => {
    const r = await chainer(await home(t), uncheckedUsdc(), ['sweep', 'arb', 'bas', '--yes'])
    assert.match(r.out, /^Skipped:\n {2}USDC: USDC on Base could not be checked: .*; name the token to receive to use it$/m)
    assert.equal(r.broadcasts.filter((b) => b.to === DIAMOND.toLowerCase()).length, 1)
  })

  test('a destination token named by hand is used, with its address and a note when nobody has checked it', async (t) => {
    const r = await chainer(await home(t), uncheckedUsdc(), ['sweep', 'arb', 'bas', '--tokens', 'USDC', '--target', 'USDC', '--dry-run'])
    assert.match(r.out, /^USDC\s+1000 USDC\s+999 USDC\s/m)
    assert.ok(r.out.includes(`Warning:   USDC on Base (${TOKENS.usdcBas.address}) is neither on the token list nor checked by LI.FI. Make sure it is the token you mean.`), r.out)
  })

  test('a sweep plan as JSON lists items and skipped tokens', async (t) => {
    // Nothing but the JSON on stdout, so it can be piped into another program.
    const plan = JSON.parse((await chainer(await home(t), sweepWorld(), ['sweep', 'arb', 'bas', '--json'])).out)
    assert.deepEqual(plan.items.map((i: { from: string }) => i.from), ['USDC', 'ETH'])
  })

  test('a sweep needs exactly two chains', async (t) => {
    assert.equal(lastError((await chainer(await home(t), sweepWorld(), ['sweep', 'arb'])).err), 'Error: Use: chainer sweep <from-chain> <to-chain> [--tokens USDC,DAI] [--target USDC]')
  })

  test('a saved sweep runs as a sweep', async (t) => {
    const dir = await home(t)
    await chainer(dir, sweepWorld(), ['route', 'save-sweep', 'tidy', 'arb', 'bas', '--tokens', 'USDC'])
    const r = await chainer(dir, sweepWorld(), ['route', 'run', 'tidy', '--dry-run'])
    assert.match(r.out, /^USDC\s+1000 USDC/m)
  })

  // ---- plan files ----

  const planFile = (dir: string, yaml: string) => {
    const path = join(dir, 'plan.yaml')
    writeFileSync(path, yaml)
    return path
  }
  const twoLegs = 'legs:\n  - { amount: 100, from: USDC@arb, to: USDC@bas }\n  - { amount: all, from: USDC@bas, to: ETH@bas }\n'
  const planWorld = () =>
    standardWorld({
      balances: { [ME]: { [`arb:${TOKENS.usdcArb.address}`]: '1000000000', [`bas:${TOKENS.usdcBas.address}`]: '99900000', [`bas:${ZERO}`]: '10000000000000000', [`arb:${ZERO}`]: '10000000000000000' } },
      routes: [
        { from: 'USDC@arb', to: 'USDC@bas', tool: 'stargate', rate: 0.999 },
        { from: 'USDC@bas', to: 'ETH@bas', tool: 'uniswap', rate: 0.000333 },
      ],
    })

  test('a plan file is listed leg by leg and quoted on a dry run, later legs with what arrives at worst', async (t) => {
    const dir = await home(t)
    const r = await chainer(dir, planWorld(), ['pipeline', 'run', planFile(dir, twoLegs), '--dry-run'])
    assert.deepEqual(r.out.trim().split('\n').slice(0, 3).concat(r.out.trim().split('\n').slice(-3)), [
      'Plan with 2 legs, wallet main:',
      '  1. 100 USDC arb -> USDC bas',
      '  2. all USDC bas -> ETH bas',
      '  1. would receive 99.9 USDC (at worst 99.4005 USDC) via lifi/stargate, gas and fees $0.10, about 60 s',
      '  2. would receive 0.0331 ETH (at worst 0.032934 ETH) via lifi/uniswap, gas and fees $0.10, about 60 s',
      'Dry run: nothing was signed or sent.',
    ])
  })

  test('a plan file runs every leg in order once confirmed', async (t) => {
    const dir = await home(t)
    const r = await chainer(dir, planWorld(), ['pipeline', 'run', planFile(dir, twoLegs)], { input: 'y\nyes\n' })
    assert.match(r.out.trim().split('\n').at(-1)!, /^Done\. Received [\d.]+ ETH at /)
  })

  test('a plan names the recipient of its last leg before it asks, also with --json', async (t) => {
    const dir = await home(t)
    const plan = planFile(dir, `legs:\n  - { amount: 100, from: USDC@arb, to: USDC@bas, recipient: "${FRIEND}" }\n`)
    const plain = await chainer(dir, planWorld(), ['pipeline', 'run', plan], { input: 'n\n' })
    const json = await chainer(dir, planWorld(), ['pipeline', 'run', plan, '--json'], { input: 'n\n' })
    for (const text of [plain.out, json.err]) assert.match(text, new RegExp(`^Recipient: ${FRIEND}$`, 'm'))
  })

  test('a plan file whose first leg sends everything is quoted only when it runs', async (t) => {
    const dir = await home(t)
    const r = await chainer(dir, planWorld(), ['pipeline', 'run', planFile(dir, 'legs:\n  - { amount: all, from: USDC@arb, to: USDC@bas }\n'), '--dry-run'])
    assert.match(r.out, /^ {2}1\. sends the whole balance; quoted when it runs$/m)
  })

  test('a plan file without legs is refused', async (t) => {
    const dir = await home(t)
    assert.equal(lastError((await chainer(dir, planWorld(), ['pipeline', 'run', planFile(dir, 'wallet: main\n')])).err), 'Error: The plan file needs a "legs" list (see chainer --help)')
  })

  test('a plan leg without its tokens is refused by number', async (t) => {
    const dir = await home(t)
    assert.equal(lastError((await chainer(dir, planWorld(), ['pipeline', 'run', planFile(dir, 'legs:\n  - { amount: 1, from: USDC@arb }\n')])).err), 'Error: Leg 1 needs "amount", "from" and "to"')
  })

  test('a plan leg that sends elsewhere before the last leg is refused', async (t) => {
    const dir = await home(t)
    const yaml = `legs:\n  - { amount: 100, from: USDC@arb, to: USDC@bas, recipient: "${FRIEND}" }\n  - { amount: all, from: USDC@bas, to: ETH@bas }\n`
    assert.equal(lastError((await chainer(dir, planWorld(), ['pipeline', 'run', planFile(dir, yaml)])).err), 'Error: Leg 1 sends to another address, so the next leg would have nothing to continue with')
  })

  test('a plan leg that does not continue with what the leg before delivers is refused, also on a dry run', async (t) => {
    const dir = await home(t)
    const run = (second: string, ...more: string[]) => chainer(dir, planWorld(), ['pipeline', 'run', planFile(dir, `legs:\n  - { amount: 100, from: USDC@arb, to: USDC@bas }\n  - { amount: all, from: ${second}, to: ETH@eth }\n`), ...more], { input: 'y\nyes\n' })
    const [token, chain] = [await run('ETH@bas'), await run('USDC@eth', '--dry-run')]
    assert.match(lastError(token.err) ?? '', /^Error: Leg 2 must send the token leg 1 delivers, USDC \(0x3{40}\), not ETH \(0x0{40}\)$/)
    assert.equal(lastError(chain.err), 'Error: Leg 2 must start on the chain leg 1 ends on')
    assert.deepEqual([token.broadcasts, chain.broadcasts], [[], []])
  })

  test('a plan token written without its chain is refused with an example', async (t) => {
    const dir = await home(t)
    assert.equal(lastError((await chainer(dir, planWorld(), ['pipeline', 'run', planFile(dir, 'legs:\n  - { amount: 1, from: USDC, to: USDC@bas }\n')])).err), 'Error: "USDC" should look like TOKEN@chain, e.g. USDC@arbitrum')
  })

  test('pipeline without a plan file shows how to use it', async (t) => {
    assert.equal(lastError((await chainer(await home(t), planWorld(), ['pipeline', 'run'])).err), 'Error: Use: chainer pipeline run <plan.yaml>')
  })

  test('declining a plan sends nothing', async (t) => {
    const dir = await home(t)
    const r = await chainer(dir, planWorld(), ['pipeline', 'run', planFile(dir, twoLegs)], { input: 'n\n' })
    assert.deepEqual([r.out.trim().split('\n').at(-1), r.broadcasts], ['Cancelled.', []])
  })

  // ---- schedules and the daemon ----

  const scheduleAt = (dir: string, when: string, world: World = standardWorld()) => chainer(dir, world, ['schedule', 'add', 'nightly', '--at', when], { input: 'yes\n' })

  test('a schedule is added for a saved route, with the location answered now', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    const r = await scheduleAt(dir, '2030-01-01T00:00:00Z')
    assert.match(r.out, /^Scheduled "nightly" once at 2030-01-01 \d\d:\d\d \(id [0-9a-f]{8}\)\. Start "chainer daemon" to carry it out; it must stay running\.$/m)
  })

  test('schedules are listed with their trigger', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    await chainer(dir, standardWorld(), ['schedule', 'add', 'nightly', '--every', '6h'], { input: 'yes\n' })
    assert.match((await chainer(dir, standardWorld(), ['schedule', 'list'])).out, /^[0-9a-f]{8}\s+nightly\s+every 360 min\s+-$/m)
  })

  test('a fee condition is listed with its limit and interval', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    await chainer(dir, standardWorld(), ['schedule', 'add', 'nightly', '--when-fees-below', '0.5', '--check-every', '10m', '--repeat'], { input: 'yes\n' })
    assert.match((await chainer(dir, standardWorld(), ['schedule'])).out, /when fees are at most \$0\.50 \(checked every 10 min, repeating\)/)
  })

  test('without schedules the list says how to add one', async (t) => {
    assert.equal((await chainer(await home(t), standardWorld(), ['schedule', 'list'])).out.trim(), 'No schedules. Add one with "chainer schedule add <route> --at <time>".')
  })

  test('schedules are listed as JSON', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    await scheduleAt(dir, '2030-01-01T00:00:00Z')
    assert.equal(JSON.parse((await chainer(dir, standardWorld(), ['schedule', 'list', '--json'])).out)[0].route, 'nightly')
  })

  test('a schedule is removed by the start of its id', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    const id = /id ([0-9a-f]{8})/.exec((await scheduleAt(dir, '2030-01-01T00:00:00Z')).out)![1]!
    assert.equal((await chainer(dir, standardWorld(), ['schedule', 'remove', id.slice(0, 4)])).out.trim(), 'Removed the schedule for "nightly".')
  })

  test('a schedule needs exactly one trigger', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    assert.equal(lastError((await chainer(dir, standardWorld(), ['schedule', 'add', 'nightly', '--at', '2030-01-01', '--every', '1h'])).err), 'Error: Give exactly one of --at, --every or --when-fees-below')
  })

  test('a fee condition needs an amount', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    assert.equal(lastError((await chainer(dir, standardWorld(), ['schedule', 'add', 'nightly', '--when-fees-below', 'cheap'])).err), 'Error: --when-fees-below needs an amount in USD')
  })

  test('a schedule time that is not a time is refused with an example', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    assert.equal(lastError((await chainer(dir, standardWorld(), ['schedule', 'add', 'nightly', '--at', 'tomorrow'])).err), 'Error: "tomorrow" is not a time; use e.g. 2026-12-01T10:00 (your local time) or 2026-12-01T10:00:00Z')
  })

  test('schedules are not made for test networks', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    assert.match(lastError((await chainer(dir, standardWorld(), ['schedule', 'add', 'nightly', '--at', '2030-01-01', '--testnet'])).err) ?? '', /^Error: Schedules run on the main networks/)
  })

  test('a schedule subcommand without what it needs shows how', async (t) => {
    assert.equal(lastError((await chainer(await home(t), standardWorld(), ['schedule', 'add'])).err), 'Error: Use: chainer schedule add <route> --at|--every|--when-fees-below ... | list | remove <id>')
  })

  test('without the location confirmation a schedule may not use restricted bridges', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    const r = await chainer(dir, standardWorld(), ['schedule', 'add', 'nightly', '--at', '2030-01-01T00:00:00Z'], { input: 'no\n' })
    assert.match(r.out, /^Without the confirmation these bridges are left out; the plan continues with the others\.$/m)
  })

  test('the daemon runs a schedule that is due, once, and marks it done', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    await scheduleAt(dir, '2020-01-01T00:00:00Z')
    const r = await chainer(dir, standardWorld(), ['daemon', '--once'])
    const list = await chainer(dir, standardWorld(), ['schedule', 'list'])
    assert.deepEqual([r.out.includes('Running "nightly"'), r.out.includes(`Done. Received 99.9 USDC at ${ME}`), /\sdone\s.*\sok\s*$/m.test(list.out)], [true, true, true])
  })

  /**
   * A daemon with two schedules due for a route that pays the label "rent" (ME). The settings change while
   * the first one runs; returns what the daemon printed from the second one on.
   */
  async function secondRunAfter(t: Parameters<typeof home>[0], change: Partial<Settings>): Promise<string> {
    const dir = await home(t)
    const store = fileStore(dir)
    const before = { ...defaultSettings, addressBook: [{ label: 'rent', chainKey: 'bas', address: ME }] }
    await saveSettings(store, before)
    await saveNightly(dir, standardWorld(), ['--to', 'rent'])
    await scheduleAt(dir, '2020-01-01T00:00:00Z')
    await scheduleAt(dir, '2020-01-01T00:00:00Z')
    let changed = false
    const r = await chainer(dir, standardWorld(), ['daemon', '--once'], {
      signalWhen: ({ stdout }) => {
        if (!changed && stdout.includes('Running "nightly"')) {
          changed = true
          writeFileSync(join(dir, 'settings.json'), JSON.stringify({ ...before, ...change }))
        }
        return false
      },
    })
    return r.out.split('Running "nightly"')[2] ?? ''
  }

  test('a running daemon pays the address a label was changed to since it started', async (t) => {
    const second = await secondRunAfter(t, { addressBook: [{ label: 'rent', chainKey: 'bas', address: FRIEND }] })
    assert.match(second, new RegExp(`Done\\. Received 99\\.9 USDC at ${FRIEND}`))
  })

  test('a running daemon holds to a limit set since it started', async (t) => {
    const second = await secondRunAfter(t, { maxUsdPerTransfer: 50 })
    assert.match(second, /"nightly" did not run: .*above your limit of \$50\.00/)
  })

  test('the daemon leaves a schedule that is not due yet', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    await scheduleAt(dir, '2099-01-01T00:00:00Z')
    const r = await chainer(dir, standardWorld(), ['daemon', '--once'])
    assert.deepEqual([r.out.includes('Running'), r.broadcasts], [false, []])
  })

  test('the daemon waits when fees are above a schedule’s limit, and sends nothing', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    await chainer(dir, standardWorld(), ['schedule', 'add', 'nightly', '--when-fees-below', '0.01'], { input: 'yes\n' })
    const r = await chainer(dir, standardWorld(), ['daemon', '--once'])
    const list = await chainer(dir, standardWorld(), ['schedule', 'list'])
    assert.deepEqual([r.out.includes('Gas and fees are $0.05, above the limit of $0.01; waiting.'), list.out.includes('waiting for lower fees'), r.broadcasts], [true, true, []])
  })

  test('a scheduled run that cannot start is recorded with its reason', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    await scheduleAt(dir, '2020-01-01T00:00:00Z')
    const r = await chainer(dir, standardWorld({ balances: {} }), ['daemon', '--once'])
    assert.match(r.out, /"nightly" did not run: The wallet holds 0 USDC on Arbitrum, not enough for this saved route/)
  })

  test('an unattended run never uses a restricted bridge that was not confirmed for its schedule', async (t) => {
    const dir = await home(t)
    await saveNightly(dir, standardWorld({ routes: [{ from: 'USDC@arb', to: 'USDC@bas', tool: 'across', rate: 0.999 }] }))
    await chainer(dir, standardWorld(), ['schedule', 'add', 'nightly', '--at', '2020-01-01T00:00:00Z'], { input: 'no\n' })
    const r = await chainer(dir, standardWorld({ routes: [{ from: 'USDC@arb', to: 'USDC@bas', tool: 'across', rate: 0.999 }] }), ['daemon', '--once'])
    const list = await chainer(dir, standardWorld(), ['schedule', 'list'])
    assert.deepEqual([r.out.includes('Cancelled: the location confirmation was not given. Nothing was sent.'), r.broadcasts], [true, []])
    assert.match(list.out, /nightly\s+done\s.*skipped: a restricted service was not confirmed when this schedule was created/)
  })

  test('a scheduled sweep that finds nothing to send does not say "ok"', async (t) => {
    const dir = await home(t)
    await chainer(dir, standardWorld(), ['route', 'save-sweep', 'tidy', 'arbitrum', 'base'])
    await chainer(dir, standardWorld(), ['schedule', 'add', 'tidy', '--at', '2020-01-01T00:00:00Z'], { input: 'yes\n' })
    const r = await chainer(dir, standardWorld({ balances: {} }), ['daemon', '--once'])
    const list = await chainer(dir, standardWorld(), ['schedule', 'list'])
    assert.deepEqual([r.out.includes('Nothing to send.'), r.broadcasts], [true, []])
    assert.match(list.out, /tidy\s+done\s.*nothing to send/)
  })

  const deposits = (r: Run) => r.broadcasts.filter((b) => b.data?.startsWith('0xdeadbeef')).length
  const once = ['daemon', '--once', '--gas-topup', 'off']
  const inFlight = ({ stdout }: { stdout: string }) => stdout.includes('waiting for the funds to arrive')

  test('a scheduled transfer interrupted in flight is not sent again, and is resumed at once instead', { skip: noCtrlC }, async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    await scheduleAt(dir, '2020-01-01T00:00:00Z')
    const first = await chainer(dir, standardWorld({ status: 'PENDING' }), once, { signalWhen: inFlight })
    const second = await chainer(dir, standardWorld(), once)
    const list = await chainer(dir, standardWorld(), ['schedule', 'list'])
    const id = /chainer resume (\w+)/.exec(first.err)?.[1] ?? 'none'
    const resumed = await chainer(dir, standardWorld(), ['resume', id])
    assert.deepEqual([deposits(first), deposits(second), deposits(resumed), resumed.code], [1, 0, 0, 0])
    assert.match(list.out, /done\s.*started; if it did not finish, resume it/)
  })

  test('Ctrl-C after a scheduled run has finished ends the daemon normally', { skip: noCtrlC }, async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    await scheduleAt(dir, '2020-01-01T00:00:00Z')
    const r = await chainer(dir, standardWorld(), ['daemon', '--gas-topup', 'off'], { signalWhen: ({ stdout }) => stdout.includes('Done. Received') })
    assert.deepEqual([r.code, r.err.includes('Stopped. A transaction already submitted'), /Daemon stopped/.test(r.out)], [0, false, true])
  })

  test('two daemons on one data folder send a schedule once', async (t) => {
    const dir = await home(t)
    await saveNightly(dir)
    await scheduleAt(dir, '2020-01-01T00:00:00Z')
    await Promise.all([chainer(dir, standardWorld(), once), chainer(dir, standardWorld(), once)])
    // Both write to one log, which each empties at its start, so what was sent is read from the journal.
    assert.equal(JSON.parse((await chainer(dir, standardWorld(), ['status', '--json'])).out).length, 1)
  })

  test('a transfer another process is running cannot be resumed', async (t) => {
    const dir = await home(t)
    let second: Promise<Run> | undefined
    let refused = false
    const first = await chainer(dir, standardWorld({ status: 'PENDING' }), ['send', '100', 'USDC', 'arb', 'bas', '--yes', '--gas-topup', 'off'], {
      signalWhen: ({ stdout }) => {
        if (!inFlight({ stdout })) return false
        second ??= chainer(dir, standardWorld({ status: 'PENDING' }), ['resume', /Run (\w+)/.exec(stdout)![1]!]).finally(() => (refused = true))
        return refused
      },
    })
    assert.equal(first.code, noCtrlC ? null : 130) // on Windows the signal ends the program at once
    assert.match(lastError((await second!).err) ?? '', /^Error: This transfer is already running, here or in another window, so nothing was sent\./)
  })

  test('the limit per transfer holds for a sweep too', async (t) => {
    const dir = await home(t)
    await chainer(dir, standardWorld(), ['config', 'set', 'maxUsdPerTransfer', '10'])
    const r = await chainer(dir, standardWorld(), ['sweep', 'arb', 'bas', '--tokens', 'USDC', '--yes'])
    assert.match(r.out, /USDC stopped: This transfer is worth about \$1000\.00, above your limit of \$10\.00/)
    assert.deepEqual([r.code, r.broadcasts], [1, []])
  })

  // ---- the right token, the right wallet, a saved key ----

  /** A second token called USDC on Arbitrum, which the wallet holds too. */
  const other = { chain: 'arb', symbol: 'USDC', address: `0x${'9'.repeat(40)}`, decimals: 6, price: 1, name: 'Bridged USDC' }
  const twoUsdc = () => {
    const w = standardWorld()
    return { ...w, tokens: [...w.tokens, other], balances: { [ME]: { ...w.balances?.[ME], [`arb:${other.address}`]: '7000000' } }, routes: [...(w.routes ?? []), { from: `${other.address}@arb`, to: 'USDC@bas', tool: 'stargate', rate: 0.999 }] }
  }

  test('a route saved for a token given by its address sends that token, not another with its symbol', async (t) => {
    const dir = await home(t)
    await chainer(dir, twoUsdc(), ['route', 'save', 'old', '5', other.address, 'arb', 'USDC', 'bas'])
    const r = await chainer(dir, twoUsdc(), ['route', 'run', 'old', '--yes', '--gas-topup', 'off'])
    assert.deepEqual([r.code, r.broadcasts[0]?.to?.toLowerCase()], [0, other.address])
  })

  test('a sweep named by a symbol that two held tokens share moves neither; by address it moves that one', async (t) => {
    const dir = await home(t)
    const unclear = await chainer(dir, twoUsdc(), ['sweep', 'arb', 'bas', '--tokens', 'USDC', '--yes'])
    const clear = await chainer(dir, twoUsdc(), ['sweep', 'arb', 'bas', '--tokens', other.address, '--yes', '--gas-topup', 'off'])
    assert.match(unclear.out, /USDC: several tokens here are called USDC/)
    assert.deepEqual([unclear.broadcasts.length, clear.broadcasts[0]?.to?.toLowerCase()], [0, other.address])
  })

  test('saving a sweep of a symbol that two tokens share asks for the address', async (t) => {
    const r = await chainer(await home(t), twoUsdc(), ['route', 'save-sweep', 'tidy', 'arb', 'bas', '--tokens', 'USDC'])
    assert.match(lastError(r.err) ?? '', /^Error: Several tokens on Arbitrum are called USDC; give the address of the one you mean: /)
  })

  test('the daemon sends from the wallet a route was saved for, whatever --wallet it was started with', async (t) => {
    const dir = await home(t, { more: [{ name: 'savings', secret: KEY }] })
    await saveNightly(dir)
    await scheduleAt(dir, '2020-01-01T00:00:00Z')
    const r = await chainer(dir, standardWorld(), [...once, '--wallet', 'savings'])
    assert.deepEqual([r.code, deposits(r), new Set(r.broadcasts.map((b) => b.from))], [0, 1, new Set([ME])])
  })

  test('gas sent ahead reaches a stop-over wallet whose key is saved, also when a top-up is searched afterwards', async (t) => {
    const dir = await home(t, { secret: KEY })
    const w = standardWorld()
    const token = (chain: string, symbol: string, digit: string) => ({ chain, symbol, address: `0x${digit.repeat(40)}`, decimals: 6, price: 1 })
    const x = { tool: 'x', rate: 0.99 }
    const world: World = {
      ...w,
      chains: [...w.chains, { key: 'sol', id: 990020, name: 'Solana', coin: 'SOL', price: 150, svm: true }],
      tokens: [...w.tokens, token('sol', 'USDC', '6'), token('arb', 'AAA', 'a'), token('bas', 'AAA', 'c')],
      routes: [{ ...x, from: 'AAA@arb', to: 'USDC@sol' }, { ...x, from: 'USDC@sol', to: 'AAA@bas' }, { ...x, from: 'AAA@arb', to: 'SOL@sol', rate: 1 / 150 }, { ...x, from: 'AAA@arb', to: 'ETH@bas', rate: 1 / 3000 }],
      balances: { [KEY_ADDRESS]: { [`arb:${ZERO}`]: '10000000000000000', [`arb:0x${'a'.repeat(40)}`]: '200000000' } },
    }
    const r = await chainer(dir, world, ['send', '100', 'AAA', 'arb', 'bas', '--to', FRIEND, '--yes'])
    const runs = JSON.parse((await chainer(dir, world, ['status', '--json'])).out) as { legs: { to: { symbol: string }; toAddress: string }[] }[]
    const gas = runs.find((run) => run.legs[0]?.to.symbol === 'SOL')?.legs[0]?.toAddress ?? 'no gas was sent'
    assert.ok(deposits(r) > 0)
    assert.ok((await chainer(dir, world, ['wallet', 'list'])).out.includes(gas), gas)
  })
})
