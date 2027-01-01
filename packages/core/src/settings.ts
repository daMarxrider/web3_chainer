import { DEFAULT_DENIED_BRIDGES } from './geo.ts'
import type { Prefer, Store, Token } from './types.ts'

export interface Settings {
  prefer: Prefer
  /** Fraction, e.g. 0.005 for 0.5 %. */
  slippage: number
  /** Refuse single transfers worth more than this; null disables the limit. */
  maxUsdPerTransfer: number | null
  /** Most legs an automatically found route may have. */
  maxHops: number
  /** Token symbols ("USDT") or "chainKey:address" entries never to route through or into. */
  avoidTokens: string[]
  /** RPC endpoint override per chain key. */
  rpc: Record<string, string>
  lifi: { allowBridges: string[]; denyBridges: string[] }
  /** Route sources switched off by name ("thorchain", "maya"). LI.FI is always on. */
  disabledProviders: string[]
  /** Use BlockCypher (Dogecoin, Dash) whose docs ask for an API token on broadcasts. Off until the user turns it on. */
  blockcypher: boolean
  /** Extra gas routed into the destination's own coin when the recipient has none there. */
  gasTopUp: GasTopUpSetting
  /** Named recipient addresses; each is tied to the chain it was checked against. */
  addressBook: AddressBookEntry[]
}

/**
 * How much gas to send ahead. "multiplier": that many times the estimated gas cost of what has
 * to be done on the chain. "fixed": always that USD value. "off": never.
 */
export interface GasTopUpSetting {
  mode: 'off' | 'multiplier' | 'fixed'
  multiplier: number
  fixedUsd: number
}

export interface AddressBookEntry {
  label: string
  chainKey: string
  address: string
}

export const defaultSettings: Settings = {
  prefer: 'cheapest',
  slippage: 0.005,
  maxUsdPerTransfer: null,
  maxHops: 3,
  avoidTokens: [],
  rpc: {},
  lifi: { allowBridges: [], denyBridges: [...DEFAULT_DENIED_BRIDGES] },
  disabledProviders: [],
  blockcypher: false,
  gasTopUp: { mode: 'multiplier', multiplier: 2, fixedUsd: 2 },
  addressBook: [],
}

const KEY = 'settings.json'

export async function loadSettings(store: Store): Promise<Settings> {
  const raw = await store.get(KEY)
  let saved: Partial<Settings> & { gasTopUpUsd?: number } = {}
  if (raw) {
    try {
      saved = JSON.parse(raw)
    } catch (err) {
      throw new Error(`The settings file (${KEY}) is damaged and could not be read: ${(err as Error).message}. Fix or delete it to start from the defaults.`)
    }
  }
  // A fresh copy: callers may change the lists and objects they get without touching the shared defaults.
  const defaults = structuredClone(defaultSettings)
  // Settings saved while the top-up was a single USD value become the fixed mode.
  const legacy = saved.gasTopUpUsd !== undefined && !saved.gasTopUp ? { mode: saved.gasTopUpUsd > 0 ? ('fixed' as const) : ('off' as const), fixedUsd: saved.gasTopUpUsd || defaults.gasTopUp.fixedUsd } : {}
  return { ...defaults, ...saved, lifi: { ...defaults.lifi, ...saved.lifi }, gasTopUp: { ...defaults.gasTopUp, ...legacy, ...saved.gasTopUp } }
}

export async function saveSettings(store: Store, settings: Settings): Promise<void> {
  await store.set(KEY, JSON.stringify(settings, null, 2))
}

/**
 * Changes the saved settings and returns them. `change` gets what is saved now, not what was read at the
 * start: another window or the command line may have changed something since, such as the limit per transfer.
 */
export async function changeSettings(store: Store, change: (saved: Settings) => Settings): Promise<Settings> {
  const next = change(await loadSettings(store))
  await saveSettings(store, next)
  return next
}

/** Only what differs between the settings a form was filled with and what it holds now. */
export function changedSettings<T extends Partial<Settings>>(shown: Settings, form: T): Partial<T> {
  return Object.fromEntries(Object.entries(form).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(shown[key as keyof Settings]))) as Partial<T>
}

export function isAvoided(settings: Pick<Settings, 'avoidTokens'>, token: Pick<Token, 'symbol' | 'chainKey' | 'address'>): boolean {
  const symbol = token.symbol.toLowerCase()
  const id = `${token.chainKey}:${token.address}`.toLowerCase()
  return settings.avoidTokens.some((entry) => {
    const e = entry.toLowerCase()
    return e === symbol || e === id
  })
}

export function isSymbolAvoided(settings: Settings, symbol: string): boolean {
  return settings.avoidTokens.some((entry) => entry.toLowerCase() === symbol.toLowerCase())
}
