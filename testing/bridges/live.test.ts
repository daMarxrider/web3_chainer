/**
 * Live check: are the bridge services still there, do they still accept the requests the app
 * sends, and do their answers still have the fields the app reads?
 *
 *   npm run test:live          check
 *   npm run test:live:record   check, then keep the answers as the snapshot for the offline test
 *
 * Read-only: quotes, fee tables, lists and status lookups. Nothing is signed, nothing is sent
 * to a chain and no wallet is involved (see scenarios.ts). Not part of `npm test`, which must
 * work without a network; CI runs it on a schedule (.github/workflows/live.yml).
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { DEFAULT_DENIED_BRIDGES, type FetchFn } from '../../packages/core/src/index.ts'
import { answerProblems, requestProblems, type Exchange } from './contracts.ts'
import { bridgeSteps, runStep } from './scenarios.ts'
import { forSnapshot, recording, type Snapshot } from './wire.ts'

const here = (file: string) => new URL(file, import.meta.url)
const online: FetchFn = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(30_000) })

const log: Exchange[] = []
const steps = bridgeSteps(recording(online, log))
const tally = { ok: 0, halted: 0 }

for (const step of steps) {
  await test(`${step.service}: ${step.name}`, async (t) => {
    const outcome = await runStep(step, t)
    tally[outcome]++
    assert.match(outcome, /^(ok|halted)$/)
  })
}

await test('every request the app sent has the agreed format', () => {
  assert.deepEqual(log.flatMap(requestProblems), [])
})

await test('every answer still has the fields the app reads', () => {
  assert.deepEqual(log.flatMap(answerProblems), [])
})

// ---- LI.FI's bridge list -----------------------------------------------------

/** The bridge keys LI.FI routes through today. */
async function lifiBridgeKeys(): Promise<string[]> {
  const res = await online('https://li.quest/v1/tools')
  assert.equal(res.status, 200, 'LI.FI did not answer the bridge list')
  return ((await res.json()) as { bridges: { key: string }[] }).bridges.map((b) => b.key)
}
/** The rows of the terms review table: every reviewed bridge has its LI.FI key there in backticks. */
const reviewTable = () => readFileSync(here('../../docs/PLAN.md'), 'utf8').split('\n').filter((line) => line.startsWith('|')).join('\n')

await test('LI.FI lists no bridge that the terms review in docs/PLAN.md has not covered', async () => {
  const table = reviewTable()
  assert.deepEqual((await lifiBridgeKeys()).filter((key) => !table.includes(`\`${key}\``)), [])
})

await test('every bridge the app leaves out by default is still listed by LI.FI under that key', async () => {
  const listed = await lifiBridgeKeys()
  assert.deepEqual(DEFAULT_DENIED_BRIDGES.filter((key) => !listed.includes(key)), [])
})

// ---- the snapshot ------------------------------------------------------------

if (process.env.BRIDGES_RECORD === '1') {
  await test('the answers are kept as the new snapshot', (t) => {
    const problems = [...log.flatMap(requestProblems), ...log.flatMap(answerProblems)]
    assert.equal(tally.ok + tally.halted, steps.length, 'a step failed: the old snapshot is kept')
    assert.deepEqual(problems, [], 'a contract is broken: the old snapshot is kept')
    const snapshot: Snapshot = { recordedAt: new Date().toISOString(), exchanges: forSnapshot(log) }
    writeFileSync(here('snapshot.json'), `${JSON.stringify(snapshot, null, 1)}\n`)
    t.diagnostic(`snapshot.json: ${String(snapshot.exchanges.length)} exchanges, ${String(tally.halted)} steps skipped for a trading halt`)
  })
}
