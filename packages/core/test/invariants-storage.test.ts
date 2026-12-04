/**
 * Rules of what is kept on disk (saved routes, settings, address book, schedules), checked
 * against generated names and contents (testing/prop.ts): a name typed by the user never
 * reaches another file, and what is saved reads back as it was.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { memoryStore, type MemoryStore } from '../../../testing/kit.ts'
import { forAll, type Gen } from '../../../testing/prop.ts'
import { addAddress, defaultSettings, listSchedules, loadRoute, loadSettings, removeRoute, removeSchedule, resolveRecipient, saveRoute, saveSchedule, saveSettings, type AddressBookEntry, type SavedTransfer, type Schedule, type Settings } from '../src/index.ts'

// ---- saved routes: names -----------------------------------------------------

/** Pieces a hostile or careless name is made of: path separators, parent folders, other files' names, odd characters. */
const NAME_PIECES = ['a', 'B', '7', '.', '-', '_', '/', '\\', '..', '%2e', ' ', 'é', '\u0000', '~', 'keystore', 'routes/', '.json', 'settings']
const anyName = (g: Gen) => g.text(NAME_PIECES, 0, 6)
const usableName = (g: Gen) => g.text('abcXYZ789', 1, 1) + g.text('abcXYZ789._-', 0, 20)

const OTHER_FILES = { 'keystore.json': '{"accounts":["secret"]}', 'settings.json': '{"prefer":"fastest"}', 'journal/1.json': '{"id":"1"}' }
const INSIDE_ROUTES = /^routes\/[a-z0-9][a-z0-9._-]{0,63}\.json$/
const saved = (name: string): SavedTransfer => ({ kind: 'transfer', name, createdAt: '2026-01-01T00:00:00.000Z', from: 'USDC@arb', to: 'USDC@bas', amount: 'all', via: 'lifi/across', fallback: false })

/** The files outside the routes folder, as they are now. */
const otherFiles = (store: MemoryStore) => Object.fromEntries([...store.data].filter(([key]) => !key.startsWith('routes/')))
const routeFiles = (store: MemoryStore) => [...store.data.keys()].filter((key) => key.startsWith('routes/'))

await test('saved routes: saving under any name writes inside the routes folder or not at all', async () => {
  await forAll(anyName, async (name) => {
    const store = memoryStore(OTHER_FILES)
    await Promise.allSettled([saveRoute(store, saved(name))])
    assert.deepEqual(routeFiles(store).filter((key) => !INSIDE_ROUTES.test(key)), [])
    assert.deepEqual(otherFiles(store), OTHER_FILES)
  })
})

await test('saved routes: removing under any name leaves every other file as it was', async () => {
  await forAll(anyName, async (name) => {
    const store = memoryStore({ ...OTHER_FILES, 'routes/weekly.json': JSON.stringify(saved('weekly')) })
    await Promise.allSettled([removeRoute(store, name)])
    assert.deepEqual(otherFiles(store), OTHER_FILES)
    assert.deepEqual(routeFiles(store), ['routes/weekly.json'])
  })
})

await test('saved routes: loading under any name never hands out the content of another file', async () => {
  await forAll(anyName, async (name) => {
    const [result] = await Promise.allSettled([loadRoute(memoryStore(OTHER_FILES), name)])
    assert.equal(result.status, 'rejected')
  })
})

await test('saved routes: a route reads back exactly as it was saved, however its name is capitalised when asked for', async () => {
  await forAll(usableName, async (name, g) => {
    const store = memoryStore()
    await saveRoute(store, saved(name))
    assert.deepEqual(await loadRoute(store, g.bool() ? name.toUpperCase() : name.toLowerCase()), saved(name))
  })
})

await test('saved routes: a second route under a name that differs only in capitals never replaces the first', async () => {
  await forAll(usableName, async (name) => {
    const store = memoryStore()
    await saveRoute(store, saved(name))
    await assert.rejects(saveRoute(store, { ...saved(name.toUpperCase()), amount: '1' }), /exists/)
    assert.deepEqual(await loadRoute(store, name), saved(name))
  })
})

// ---- settings ----------------------------------------------------------------

const word = (g: Gen) => g.text('abcdefXYZ019', 1, 8)
const bookEntry = (g: Gen): AddressBookEntry => ({ label: word(g), chainKey: g.pick(['eth', 'arb', 'btc', 'sol']), address: `0x${g.hex(20)}` })
const settings = (g: Gen): Settings => ({
  prefer: g.pick(['cheapest', 'fastest']),
  slippage: g.pick([0, 0.001, 0.005, 0.03]),
  maxUsdPerTransfer: g.pick([null, 0, 250, 1e9]),
  maxHops: g.int(1, 5),
  avoidTokens: g.list(0, 4, () => word(g)),
  rpc: Object.fromEntries(g.list(0, 3, () => [word(g), `https://${word(g)}.example`])),
  lifi: { allowBridges: g.list(0, 3, () => word(g)), denyBridges: g.list(0, 3, () => word(g)) },
  disabledProviders: g.subset(['thorchain', 'maya', 'cctp']),
  blockcypher: g.bool(),
  gasTopUp: { mode: g.pick(['off', 'multiplier', 'fixed']), multiplier: g.float(0.5, 20), fixedUsd: g.float(0.1, 50) },
  addressBook: g.list(0, 4, () => bookEntry(g)),
})

await test('settings: whatever is saved is what is loaded', async () => {
  await forAll(settings, async (s) => {
    const store = memoryStore()
    await saveSettings(store, s)
    assert.deepEqual(await loadSettings(store), s)
  })
})

await test('settings: a setting the file does not mention keeps its default, the others keep what was saved', async () => {
  await forAll(settings, async (s, g) => {
    const dropped = g.pick(Object.keys(defaultSettings) as (keyof Settings)[])
    const partial: Partial<Settings> = { ...s }
    Reflect.deleteProperty(partial, dropped)
    const loaded = await loadSettings(memoryStore({ 'settings.json': JSON.stringify(partial) }))
    assert.deepEqual(loaded, { ...s, [dropped]: defaultSettings[dropped] })
  })
})

// ---- address book ------------------------------------------------------------

const withBook = (entries: AddressBookEntry[]) => entries.reduce((s, entry) => addAddress(s, entry, () => true), defaultSettings)
const book = (g: Gen) => g.list(1, 8, () => ({ ...bookEntry(g), label: g.pick(['mum', 'Mum', 'cold', 'exchange', 'Cold']) }))
const slot = (e: AddressBookEntry) => `${e.label.toLowerCase()}@${e.chainKey}`

await test('address book: a label sends to the address last saved for it on that chain, however the label is capitalised', async () => {
  await forAll(book, (entries, g) => {
    const asked = g.pick(entries)
    const latest = entries.findLast((e) => slot(e) === slot(asked))
    assert.equal(resolveRecipient(withBook(entries), g.bool() ? asked.label.toUpperCase() : asked.label, asked.chainKey), latest?.address)
  })
})

await test('address book: a label never has two addresses on one chain', async () => {
  await forAll(book, (entries) => {
    const slots = withBook(entries).addressBook.map(slot)
    assert.equal(new Set(slots).size, slots.length)
  })
})

await test('address book: a label saved for other chains only is refused rather than sent to the wrong chain’s address', async () => {
  await forAll(book, (entries) => {
    assert.throws(() => resolveRecipient(withBook(entries), entries[0].label, 'doge'), /not for doge/)
  })
})

await test('address book: text that is no saved label is used as the address exactly as typed', async () => {
  await forAll(book, (entries, g) => {
    const typed = `0x${g.hex(20)}`
    assert.equal(resolveRecipient(withBook(entries), typed, 'eth'), typed)
  })
})

// ---- schedules: removal ------------------------------------------------------

/** Ids from two letters only, so several often start the same way. */
const scheduleIds = (g: Gen) => ({ ids: [...new Set(g.list(1, 6, () => g.text('ab', 3, 5)))], typed: g.text(['a', 'b', ' '], 0, 4) })
const scheduleOf = (id: string, i: number): Schedule => ({ id, route: 'weekly', trigger: { kind: 'every', everyMs: 60_000 }, geoAccepted: [], createdAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() })
async function storeWith(ids: string[]) {
  const store = memoryStore()
  for (const [i, id] of ids.entries()) await saveSchedule(store, scheduleOf(id, i))
  return store
}
const remaining = async (store: MemoryStore) => (await listSchedules(store)).map((s) => s.id)

await test('schedules: removing by the start of an id removes that schedule only when exactly one matches, else none', async () => {
  await forAll(scheduleIds, async ({ ids, typed }) => {
    const store = await storeWith(ids)
    await Promise.allSettled([removeSchedule(store, typed)])
    const matches = typed.trim() === '' ? [] : ids.filter((id) => id.startsWith(typed.trim()))
    const expected = matches.length === 1 ? ids.filter((id) => id !== matches[0]) : ids
    assert.deepEqual(await remaining(store), expected)
  })
})
