/**
 * The GUI's real engine and scheduler in Node on the fake network, without a browser: for what they
 * do with money, not for what the screens look like. Import this before anything that loads the engine.
 */
import { parseTransaction, type Hex } from 'viem'
import { addAccount, newSchedule, type SavedTransfer, type Trigger } from '@chainer/core'
import { fakeNetwork } from '../../../testing/fakenet/answer.ts'
import { DIAMOND, type LogLine, type World } from '../../../testing/fakenet/world.ts'
import { standardWorld } from '../../../testing/fakenet/worlds.ts'

export const SEED = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
export const PASSWORD = 'correct horse'
export const ME = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'

/** What local storage holds, by full key. */
export const items = new Map<string, string>()
const storage = new Proxy(
  {},
  {
    ownKeys: () => [...items.keys()],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
    get: (_t, name) =>
      ({
        getItem: (k: string) => items.get(k) ?? null,
        setItem: (k: string, v: string) => items.set(k, v),
        removeItem: (k: string) => items.delete(k),
      })[String(name)],
  },
)
Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
Object.defineProperty(globalThis, 'document', { value: new EventTarget(), configurable: true })

/** Answers a request instead of the fake network, or returns undefined to leave it to it. */
type Special = (url: URL, body: string) => unknown

export const net: { world: World; log: LogLine[]; special: Special } = { world: standardWorld(), log: [], special: () => undefined }

/** One network for each app, as it counts the transactions sent; it answers from whatever world is set at the moment. */
const newNetwork = () => fakeNetwork(new Proxy({} as World, { get: (_, key) => Reflect.get(net.world, key) as unknown }), (l) => net.log.push(l))
let network = newNetwork()

/** What the fake network itself answers. */
export const plainAnswer = (url: string, method?: string, body?: string) => network(url, { method, body })

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  const body = typeof init?.body === 'string' ? init.body : ''
  const own = await net.special(url, body)
  return own === undefined ? plainAnswer(url.href, init?.method, body || undefined) : new Response(JSON.stringify(own))
}

export const { engine } = await import('../src/engine.ts')
export const scheduler = await import('../src/scheduler.ts')

/** Transactions to the bridge itself, without the token approvals. */
export const deposits = () =>
  net.log.flatMap((l) => (l.kind === 'broadcast' ? [{ chain: l.chain, ...parseTransaction(l.raw as Hex) }] : [])).filter((x) => x.to?.toLowerCase() === DIAMOND.toLowerCase())

export async function until(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await ok()) return
    await new Promise((done) => setTimeout(done, 25))
  }
  throw new Error(`Timed out waiting for ${what}`)
}

/** An app that was just installed and has the wallet "main" open, with the gas top-up off. */
export async function freshApp(world: World = standardWorld()): Promise<void> {
  scheduler.stopScheduler()
  items.clear()
  Object.assign(net, { world, log: [], special: () => undefined })
  network = newNetwork()
  engine.lock()
  engine.setTestMode(false)
  await addKey('main', SEED)
  await engine.load()
  engine.settings = { ...engine.settings, gasTopUp: { ...engine.settings.gasTopUp, mode: 'off' } }
  await engine.unlock('main', PASSWORD)
}

export const addKey = (name: string, secret: string) => addAccount(engine.store, name, secret, PASSWORD)

/** 100 USDC from Arbitrum to Base, saved as "rent". */
export const rent = (over: Partial<SavedTransfer> = {}): SavedTransfer => ({ kind: 'transfer', name: 'rent', createdAt: '2026-01-01', wallet: 'main', from: 'USDC@arb', to: 'USDC@bas', amount: '100000000', via: 'lifi/stargate', fallback: false, ...over })

/** Saves "rent" with a schedule for it that is due, unless the trigger says otherwise. */
export async function scheduleRent(trigger: Trigger = { kind: 'at', at: '2026-01-01T00:00:00.000Z' }, over: Partial<SavedTransfer> = {}): Promise<string> {
  await engine.saveRoute(rent(over))
  const s = newSchedule('rent', trigger, [])
  await engine.saveSchedule(s)
  return s.id
}

export const quiet = () => undefined
