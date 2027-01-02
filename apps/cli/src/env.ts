import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { FetchFn, Store } from '@chainer/core'

/** Where settings, the encrypted keystore and the transfer journal live. */
export function dataDir(): string {
  if (process.env.CHAINER_HOME) return process.env.CHAINER_HOME
  if (process.platform === 'win32' && process.env.APPDATA) return join(process.env.APPDATA, 'chainer')
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'chainer')
}

/** Writes a new file and waits until it is on the disk, so that renaming it can never put an empty file in place. */
async function writeNew(path: string, value: string): Promise<void> {
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(value)
    await file.sync()
  } finally {
    await file.close()
  }
}

const WINDOWS = process.platform === 'win32'
/** What Windows answers when the file to replace is open in another process, even if only to read it. */
const IN_USE = new Set(['EPERM', 'EACCES', 'EBUSY'])
/** How long to try again then. A record of what was sent is worth waiting for... */
const REPLACE_MS = 5_000
/** ...but a claim written late could undo what another process has decided since. Claims wait this long for each other (`settleMs`). */
const REPLACE_CLAIM_MS = 200

/** Puts the finished file `tmp` in the place of `path`, on Windows also while others are reading `path`. */
async function replace(tmp: string, path: string, forMs: number): Promise<void> {
  const until = Date.now() + forMs
  for (;;) {
    try {
      return await rename(tmp, path)
    } catch (err) {
      if (!WINDOWS || !IN_USE.has((err as NodeJS.ErrnoException).code ?? '') || Date.now() > until) throw err
      await new Promise((done) => setTimeout(done, 5 + Math.random() * 10))
    }
  }
}

export function fileStore(dir: string): Store {
  /** The file for a key; a key that would lead outside the data folder (../, an absolute path) is refused. */
  const pathOf = (key: string) => {
    const path = resolve(dir, key)
    const inside = relative(resolve(dir), path)
    if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error(`Refusing to use "${key}": it is outside the data folder`)
    return path
  }
  return {
    settleMs: WINDOWS ? REPLACE_CLAIM_MS : undefined,
    async get(key) {
      const path = pathOf(key)
      try {
        return await readFile(path, 'utf8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw err
      }
    },
    async set(key, value) {
      const path = pathOf(key)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      // Write-then-rename so a crash mid-write cannot corrupt the keystore or journal. Each write has a
      // temporary file of its own, so two processes writing one key cannot mix.
      const tmp = `${path}.${crypto.randomUUID()}.tmp`
      try {
        await writeNew(tmp, value)
        await replace(tmp, path, /(^|\/)claims\//.test(key) ? REPLACE_CLAIM_MS : REPLACE_MS)
      } catch (err) {
        await rm(tmp, { force: true })
        throw err
      }
    },
    async keys(prefix) {
      try {
        const names = await readdir(pathOf(prefix))
        return names.filter((n) => !n.endsWith('.tmp')).map((n) => `${prefix}${n}`)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw err
      }
    },
  }
}

/** fetch with a timeout, so a hanging server cannot stall a run forever. */
export const fetchWithTimeout: FetchFn = (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(30_000) })
