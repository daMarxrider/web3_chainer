import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

// The release workflow, split into what comes before the jobs and the text of each job.
const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n') // git may use Windows line endings
const [head, body] = workflow.split(/^jobs:\n/m) as [string, string]
const jobs = new Map(
  body
    .split(/^(?=  [\w-]+:\n)/m)
    .filter((job) => job.trim())
    .map((job) => [/^  ([\w-]+):/.exec(job)![1]!, job]),
)
const writes = (text: string) => /^ *[\w-]+: write\b/m.test(text)

test('release workflow: the jobs are found', () => {
  assert.deepEqual([...jobs.keys()], ['release', 'desktop', 'android', 'cli', 'checksums', 'attach'])
})

test('release workflow: only the jobs that make and fill the draft can write, and only for a tag', () => {
  assert.match(head, /^permissions:\n  contents: read\n\n/m)
  assert.deepEqual([...jobs].filter(([, job]) => writes(job)).map(([name]) => name), ['release', 'attach'])
  for (const name of ['release', 'attach']) assert.match(jobs.get(name)!, /^    if: startsWith\(github\.ref, 'refs\/tags\/'\)$/m)
})

test('release workflow: a job that can write installs no packages', () => {
  for (const [name, job] of jobs) if (writes(job)) assert.doesNotMatch(job, /npm (ci|install|run)|cargo|tauri-action/, name)
})

test('release workflow: no checkout leaves the token in the git configuration', () => {
  const checkouts = workflow.split(/uses: actions\/checkout@/).slice(1)
  assert.ok(checkouts.length > 0)
  for (const after of checkouts) assert.match(after, /^.*\n        with:\n(          .*\n)*?          persist-credentials: false\n/)
})
