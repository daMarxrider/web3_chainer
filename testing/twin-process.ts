/** One of two processes that start the same transfer in one data folder: node twin-process.ts <folder> <id>. */
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileStore } from '../apps/cli/src/env.ts'
import { executeQuote } from '../packages/core/src/index.ts'
import { TWIN_BRIDGE, TWIN_QUOTE, TWIN_SIGNER, twinAdapter, type Ledger } from './twins.ts'

const [dir = '', id = ''] = process.argv.slice(2)
const chain = join(dir, 'chain')
const ledger: Ledger = {
  mined: () => readdirSync(chain).sort().map((name) => name.replace('_', '/')),
  add: (tx) => {
    const file = join(chain, tx.replace('/', '_'))
    if (existsSync(file)) throw new Error('already known')
    writeFileSync(file, id, { flag: 'wx' })
  },
}
// Both read the nonce before either goes on.
const ready = join(dir, 'ready')
const adapter = twinAdapter(ledger, 'nonce', id, async (gate) => {
  if (gate !== 'signed') return
  writeFileSync(join(ready, id), '')
  while (readdirSync(ready).length < 2) await new Promise((done) => setTimeout(done, 2))
})
const end = await executeQuote(TWIN_QUOTE, 'main', TWIN_SIGNER, { store: fileStore(join(dir, 'data')), provider: TWIN_BRIDGE, adapter, onEvent: () => undefined, pollMs: 0, id }).then(
  (r) => r.state,
  (err: unknown) => (err as Error).message,
)
console.log(end)
