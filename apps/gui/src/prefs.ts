import { engine } from './engine.ts'

export type ThemeName = 'retro' | 'modern' | 'smoked' | 'night' | 'ticket'

export const THEMES: { id: ThemeName; label: string; blurb: string }[] = [
  { id: 'modern', label: 'Modern', blurb: 'The same layout, flat and quiet, light or dark with your system.' },
  { id: 'retro', label: 'Retro', blurb: 'A workstation desktop: windows, bevels and a status strip.' },
  { id: 'smoked', label: 'Smoked glass', blurb: 'Near-black smoked panels, amber instruments, mono readouts.' },
  { id: 'night', label: 'Night glass', blurb: 'A translucent frame with a sheen around a dark pane, cyan accent.' },
  { id: 'ticket', label: 'Crimson ticket', blurb: 'A crimson stage, graphite windows and ticket edges, red accent.' },
]

interface Prefs {
  theme: ThemeName
  /** Set once the disclaimer was accepted on first launch. */
  disclaimerAccepted: boolean
  testMode: boolean
  lastChain?: string
  /** The first-start guide: "pending" from the moment a first wallet is made until it is finished or skipped. Absent for wallets made before the guide existed, which never see it unasked. */
  guide?: 'pending' | 'done'
}

const KEY = 'ui.json'
const defaults: Prefs = { theme: 'modern', disclaimerAccepted: false, testMode: false }
let current: Prefs = defaults

export async function loadPrefs(): Promise<Prefs> {
  const raw = await engine.store.get(KEY)
  current = { ...defaults, ...(raw ? (JSON.parse(raw) as Partial<Prefs>) : {}) }
  applyTheme(current.theme)
  engine.testMode = current.testMode
  return current
}

export const prefs = (): Prefs => current

export async function savePrefs(patch: Partial<Prefs>): Promise<void> {
  // First, because it refuses while a transfer is running; nothing is changed then.
  if (patch.testMode !== undefined) engine.setTestMode(patch.testMode)
  current = { ...current, ...patch }
  if (patch.theme) applyTheme(patch.theme)
  await engine.store.set(KEY, JSON.stringify(current))
}

export function applyTheme(theme: ThemeName): void {
  document.documentElement.dataset.theme = theme
}
