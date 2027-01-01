// The wallet file is shared by every window and process: changes made at the same time must all be kept.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addAccount, inTurn, loadKeystore, newMnemonic, refreshAddresses } from '../src/index.ts'
import { memoryStore, type MemoryStore } from '../../../testing/kit.ts'

const PASSWORD = 'correct horse'
/** Few rounds, so that each step is quick (they are read from the file, as for any keystore). */
const walletFile = () => memoryStore({ 'keystore.json': JSON.stringify({ version: 1, salt: '0x00112233445566778899aabbccddeeff', iterations: 1000, accounts: [] }) })
const names = async (store: MemoryStore) => (await loadKeystore(store)).accounts.map((a) => a.name).sort()

await test('wallets added at the same moment are all kept', async () => {
  const store = walletFile()
  await Promise.all(['a', 'b', 'c'].map((name) => addAccount(store, name, newMnemonic(), PASSWORD)))
  assert.deepEqual(await names(store), ['a', 'b', 'c'])
})

await test('a wallet added while another one is refreshed is kept, and so are the refreshed addresses, whoever goes first', async () => {
  for (const addFirst of [true, false]) {
    const store = walletFile()
    await addAccount(store, 'main', newMnemonic(), PASSWORD)
    // As an older version left it: without an address on Litecoin, which the refresh adds.
    const older = await loadKeystore(store)
    delete older.accounts[0]!.addresses.ltc
    await store.set('keystore.json', JSON.stringify(older))
    const add = () => addAccount(store, 'new', newMnemonic(), PASSWORD)
    const refresh = () => refreshAddresses(store, 'main', PASSWORD)
    await Promise.all(addFirst ? [add(), refresh()] : [refresh(), add()])
    assert.deepEqual(await names(store), ['main', 'new'])
    assert.ok((await loadKeystore(store)).accounts.find((a) => a.name === 'main')?.addresses.ltc)
  }
})

await test('the very first wallets, added at the same moment, share one salt and can both be unlocked', async () => {
  const store = memoryStore()
  await Promise.all([addAccount(store, 'a', newMnemonic(), PASSWORD), addAccount(store, 'b', newMnemonic(), PASSWORD)])
  await refreshAddresses(store, 'a', PASSWORD)
  await refreshAddresses(store, 'b', PASSWORD)
  assert.deepEqual(await names(store), ['a', 'b'])
})

await test('a change that fails lets the next one go ahead and writes nothing', async () => {
  const store = walletFile()
  await addAccount(store, 'main', newMnemonic(), PASSWORD)
  const before = store.data.get('keystore.json')
  await assert.rejects(addAccount(store, 'new', newMnemonic(), 'another password'), /Wrong password/)
  assert.equal(store.data.get('keystore.json'), before)
  await addAccount(store, 'new', newMnemonic(), PASSWORD)
  assert.deepEqual(await names(store), ['main', 'new'])
})

await test('a turn that does not come is an error, not an endless wait', async () => {
  const store = memoryStore()
  await inTurn(store, 'x', async () => {
    await assert.rejects(inTurn(store, 'x', () => Promise.resolve(), 100), /busy with the same change/)
  })
})
