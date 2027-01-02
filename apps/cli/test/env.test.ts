// Integration tests at the filesystem seam: fileStore is where the CLI keeps the keystore, settings
// and the transfer journal, so it is tested against a real temporary folder, removed afterwards.
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { removeRoute, loadRoute } from '@chainer/core'
import { dataDir, fetchWithTimeout, fileStore } from '../src/env.ts'

async function folder(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'chainer-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** Windows has no file modes; who can read a file there follows from the folder it is in. */
const noModes = process.platform === 'win32' ? 'Windows has no file modes' : false

// ---- reading and writing ----

test('a key that was never written reads as nothing', async (t) => {
  assert.equal(await fileStore(await folder(t)).get('settings.json'), null)
})

test('a written value reads back the same', async (t) => {
  const store = fileStore(await folder(t))
  await store.set('settings.json', '{"slippage":0.01}')
  assert.equal(await store.get('settings.json'), '{"slippage":0.01}')
})

test('writing a key again replaces its value', async (t) => {
  const store = fileStore(await folder(t))
  await store.set('settings.json', 'old')
  await store.set('settings.json', 'new')
  assert.equal(await store.get('settings.json'), 'new')
})

test('a key with a folder in it creates the folder, for its owner only', { skip: noModes }, async (t) => {
  const dir = await folder(t)
  await fileStore(dir).set('runs/abc.json', '{}')
  assert.equal((await stat(join(dir, 'runs'))).mode & 0o777, 0o700)
})

test('a written file can be read by its owner only', { skip: noModes }, async (t) => {
  const dir = await folder(t)
  await fileStore(dir).set('keystore.json', '{}')
  assert.equal((await stat(join(dir, 'keystore.json'))).mode & 0o777, 0o600)
})

test('on Windows only the user, the system and administrators can read a file in the default place', { skip: process.platform !== 'win32' && 'only on Windows' }, async (t) => {
  const dir = await mkdtemp(join(process.env.APPDATA!, 'chainer-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await fileStore(dir).set('keystore.json', '{}')
  const script = `
    $sid = [Security.Principal.SecurityIdentifier]
    [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    [IO.File]::GetAccessControl('${join(dir, 'keystore.json')}').GetAccessRules($true, $true, $sid) | ForEach-Object { $_.IdentityReference.Value }`
  const [user, ...readers] = execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim().split(/\r?\n/)
  const [system, administrators] = ['S-1-5-18', 'S-1-5-32-544']
  assert.ok(readers.includes(user!), readers.join())
  assert.deepEqual(readers.filter((r) => ![user, system, administrators].includes(r)), [])
})

test('a file that somebody is reading is replaced once they are done, which Windows refuses before', async (t) => {
  const dir = await folder(t)
  const store = fileStore(dir)
  await store.set('runs/abc.json', 'old')
  const reader = openSync(join(dir, 'runs/abc.json'), 'r')
  setTimeout(() => closeSync(reader), 500)
  await store.set('runs/abc.json', 'new')
  assert.equal(await store.get('runs/abc.json'), 'new')
  assert.deepEqual(await readdir(join(dir, 'runs')), ['abc.json'])
})

test('on Windows a claim is not written later than other processes allow for', { skip: process.platform !== 'win32' && 'only on Windows' }, async (t) => {
  const dir = await folder(t)
  const store = fileStore(dir)
  for (const key of ['claims/run-1/a.json', 'testnet/claims/run-1/a.json']) {
    await store.set(key, 'old')
    const reader = openSync(join(dir, key), 'r')
    const started = Date.now()
    await assert.rejects(store.set(key, 'new'), { code: 'EPERM' }).finally(() => closeSync(reader))
    // settleMs is 200; the rest is for a slow disk. Other files are tried for 5 seconds.
    assert.ok(Date.now() - started < 1_000, `${Date.now() - started} ms`)
  }
})

test('after a write no temporary file is left behind', async (t) => {
  const dir = await folder(t)
  await fileStore(dir).set('keystore.json', '{}')
  assert.deepEqual(await readdir(dir), ['keystore.json'])
})

test('two processes writing one key at the same moment both succeed, and one of the values stays whole', async (t) => {
  const dir = await folder(t)
  const [a, b] = [fileStore(dir), fileStore(dir)]
  const values = ['a'.repeat(200_000), 'b'.repeat(300_000)] as const
  for (let round = 0; round < 20; round++) {
    await Promise.all([a.set('keystore.json', values[0]), b.set('keystore.json', values[1])])
    const kept = await a.get('keystore.json')
    assert.ok(kept === values[0] || kept === values[1], `round ${String(round)}`)
  }
  assert.deepEqual(await readdir(dir), ['keystore.json'])
})

test('a write that fails says so and leaves no temporary file behind', async (t) => {
  const dir = await folder(t)
  const store = fileStore(dir)
  await store.set('runs/a.json', '{}')
  await assert.rejects(store.set('runs', 'a folder is in the way'))
  assert.deepEqual(await readdir(dir), ['runs'])
})

test('a key that is a folder cannot be read as a file, and says so', async (t) => {
  const dir = await folder(t)
  await fileStore(dir).set('runs/a.json', '{}')
  await assert.rejects(fileStore(dir).get('runs'), { code: 'EISDIR' })
})

// ---- listing ----

test('the keys under a folder are listed with the folder in front', async (t) => {
  const store = fileStore(await folder(t))
  await store.set('runs/a.json', '{}')
  await store.set('runs/b.json', '{}')
  assert.deepEqual((await store.keys('runs/')).sort(), ['runs/a.json', 'runs/b.json'])
})

test('a folder that does not exist yet lists no keys', async (t) => {
  assert.deepEqual(await fileStore(await folder(t)).keys('runs/'), [])
})

test('a temporary file left by a crash mid-write is not listed', async (t) => {
  const dir = await folder(t)
  const store = fileStore(dir)
  await store.set('runs/a.json', '{}')
  await writeFile(join(dir, 'runs', 'b.json.tmp'), '{"half')
  assert.deepEqual(await store.keys('runs/'), ['runs/a.json'])
})

// ---- staying inside the data folder ----

test('a key that climbs out of the data folder is refused for writing', async (t) => {
  const dir = await folder(t)
  await assert.rejects(fileStore(join(dir, 'data')).set('../outside.json', 'x'), /^Error: Refusing to use "\.\.\/outside\.json": it is outside the data folder$/)
})

test('a key that climbs out of the data folder is refused for reading', async (t) => {
  const dir = await folder(t)
  await assert.rejects(fileStore(join(dir, 'data')).get('../outside.json'), /outside the data folder/)
})

test('an absolute path as a key is refused', async (t) => {
  await assert.rejects(fileStore(await folder(t)).get('/etc/passwd'), /outside the data folder/)
})

test('a key that climbs out and back in stays allowed', async (t) => {
  const store = fileStore(await folder(t))
  await store.set('runs/../settings.json', 'ok')
  assert.equal(await store.get('settings.json'), 'ok')
})

test('removing a saved route named "../keystore" leaves the wallet file untouched', async (t) => {
  const dir = await folder(t)
  const store = fileStore(dir)
  await store.set('keystore.json', '{"version":1,"accounts":["encrypted"]}')
  await assert.rejects(removeRoute(store, '../keystore'), /^Error: No saved route "\.\.\/keystore"$/)
  assert.equal(await readFile(join(dir, 'keystore.json'), 'utf8'), '{"version":1,"accounts":["encrypted"]}')
})

test('a saved route named "../settings" is not loaded from outside the routes folder', async (t) => {
  const store = fileStore(await folder(t))
  await store.set('settings.json', '{"kind":"transfer","name":"x"}')
  await assert.rejects(loadRoute(store, '../settings'), /^Error: No saved route "\.\.\/settings"/)
})

// ---- where the data lives ----

/** Runs fn with environment variables set as given (undefined removes one), then restores them. */
function withEnv(vars: Record<string, string | undefined>, fn: () => string): string {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]))
  const apply = (v: Record<string, string | undefined>) => Object.entries(v).forEach(([k, x]) => (x === undefined ? delete process.env[k] : (process.env[k] = x)))
  apply(vars)
  try {
    return fn()
  } finally {
    apply(saved)
  }
}

test('CHAINER_HOME decides where the data lives, over everything else', () => {
  assert.equal(withEnv({ CHAINER_HOME: '/tmp/test-home', XDG_CONFIG_HOME: '/xdg' }, dataDir), '/tmp/test-home')
})

test('without CHAINER_HOME the data lives in XDG_CONFIG_HOME/chainer', () => {
  assert.equal(withEnv({ CHAINER_HOME: undefined, APPDATA: undefined, XDG_CONFIG_HOME: '/xdg' }, dataDir), join('/xdg', 'chainer'))
})

test('without either, the data lives in ~/.config/chainer', () => {
  const home = { HOME: '/home/someone', USERPROFILE: '/home/someone' } // the second is the one on Windows
  assert.equal(withEnv({ CHAINER_HOME: undefined, APPDATA: undefined, XDG_CONFIG_HOME: undefined, ...home }, dataDir), join('/home/someone', '.config', 'chainer'))
})

test('on Windows the data lives in APPDATA\\chainer', { skip: process.platform !== 'win32' && 'only on Windows' }, () => {
  assert.equal(withEnv({ CHAINER_HOME: undefined, APPDATA: 'C:\\roaming' }, dataDir), 'C:\\roaming\\chainer')
})

// ---- more of the store, and the timeout on requests ----

test('listing under a key that is a file, not a folder, is an error, not an empty list', async (t) => {
  const store = fileStore(await folder(t))
  await store.set('runs', 'not a folder')
  await assert.rejects(store.keys('runs/'), { code: 'ENOTDIR' })
})

test('a request without a signal of its own gets one that times out', async (t) => {
  let seen: AbortSignal | undefined
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => ((seen = init?.signal ?? undefined), new Response('{}')))
  await fetchWithTimeout('https://example.org', {})
  assert.equal(seen instanceof AbortSignal, true)
})

test('a request’s own signal is kept', async (t) => {
  let seen: AbortSignal | undefined
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => ((seen = init?.signal ?? undefined), new Response('{}')))
  const mine = new AbortController().signal
  await fetchWithTimeout('https://example.org', { signal: mine })
  assert.equal(seen, mine)
})
