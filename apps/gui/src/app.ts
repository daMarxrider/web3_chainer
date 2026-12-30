import { append, h, ownPop, replace } from './dom.ts'
import { engine } from './engine.ts'
import { showGuideIfDue } from './guide.ts'
import { icon, type icons } from './icons.ts'
import { prefs, savePrefs } from './prefs.ts'
import { addressBookScreen } from './screens/addressbook.ts'
import { balancesScreen } from './screens/balances.ts'
import { historyScreen } from './screens/history.ts'
import { hubScreen, type HubItem } from './screens/hub.ts'
import { plansScreen } from './screens/plans.ts'
import { savedScreen } from './screens/saved.ts'
import { schedulesScreen } from './screens/schedules.ts'
import { sweepScreen } from './screens/sweep.ts'
import { startScheduler, stopScheduler } from './scheduler.ts'
import { settingsScreen } from './screens/settings.ts'
import { aboutScreen } from './screens/about.ts'
import { transferScreen } from './screens/transfer.ts'
import { currentJob, onJob, setJob } from './status.ts'
import { titlebar } from './firstlaunch.ts'

interface Screen {
  id: string
  label: string
  icon: keyof typeof icons
  render(sheet: HTMLElement): void | Promise<void>
}

const SCREENS: Screen[] = [
  { id: 'balances', label: 'Balances', icon: 'balances', render: balancesScreen },
  { id: 'transfer', label: 'Transfer', icon: 'transfer', render: transferScreen },
  { id: 'sweep', label: 'Bridge wallet', icon: 'sweep', render: sweepScreen },
  { id: 'plans', label: 'Pipelines', icon: 'plan', render: plansScreen },
  { id: 'saved', label: 'Saved routes', icon: 'saved', render: savedScreen },
  { id: 'schedules', label: 'Schedules', icon: 'clock', render: schedulesScreen },
  { id: 'book', label: 'Address book', icon: 'book', render: addressBookScreen },
  { id: 'history', label: 'Activity', icon: 'history', render: historyScreen },
  { id: 'settings', label: 'Settings', icon: 'settings', render: settingsScreen },
  { id: 'about', label: 'About', icon: 'info', render: aboutScreen },
]

let showing = 'balances'

/** Phone tabs that lead to several screens. The other two tabs, Balances and Activity, are screens themselves. */
const HUBS: Record<string, { label: string; icon: keyof typeof icons; screens: string[] }> = {
  move: { label: 'Move', icon: 'transfer', screens: ['transfer', 'sweep', 'plans', 'saved', 'schedules'] },
  manage: { label: 'Settings', icon: 'settings', screens: ['book', 'settings', 'about'] },
}
/** What a hub says about a screen, where that differs from the screen's own label or needs a line more. */
const HUB_TEXT: Record<string, { label?: string; note: string }> = {
  transfer: { label: 'Transfer or swap', note: 'One token, to any chain' },
  sweep: { note: 'Everything on a chain at once' },
  plans: { note: 'Several steps in a row' },
  saved: { note: 'Run a transfer again' },
  schedules: { note: 'Run a route at set times' },
  settings: { label: 'Preferences', note: 'Theme, slippage, limits, RPC' },
}
const isTab = (id: string) => id === 'balances' || id === 'history'
/** The tab a screen belongs to on a phone. */
const tabOf = (id: string) => Object.keys(HUBS).find((hub) => HUBS[hub]!.screens.includes(id)) ?? id
const isScreen = (id: string | undefined): id is string => id !== undefined && (id in HUBS || SCREENS.some((s) => s.id === id))

/** The back button's listener of the open main window (Android's back button, or the browser's). */
let onBack: ((e: PopStateEvent) => void) | undefined

export function mainWindow(root: HTMLElement, onLock: () => void): void {
  const session = engine.requireSession()
  let sheet = h('main', { class: 'sheet', id: 'sheet', tabindex: '-1' })
  const list = h('nav', { class: 'sheetlist', 'aria-label': 'Screens' })

  const open = async (id: string) => {
    showing = id
    for (const b of list.querySelectorAll<HTMLButtonElement>('button[data-id]')) b.toggleAttribute('aria-current', b.dataset.id === id || b.dataset.id === tabOf(id))
    // A fresh sheet per screen: a screen still loading when another is opened finishes into its own,
    // detached sheet and cannot replace the newer screen.
    const fresh = h('main', { class: 'sheet', id: 'sheet', tabindex: '-1' })
    sheet.replaceWith(fresh)
    sheet = fresh
    sheet.dataset.screen = id
    const mine = sheet
    try {
      if (id in HUBS) openHub(mine, id)
      else await SCREENS.find((s) => s.id === id)!.render(mine)
    } catch (err) {
      replace(mine, h('p', { class: 'form-error', role: 'alert' }, (err as Error).message))
    }
  }
  /** Opens a screen as a step the back button returns from. */
  const go = (id: string) => {
    if (id !== showing) history.pushState({ screen: id }, '')
    return open(id)
  }
  const lock = () => {
    if (onBack) removeEventListener('popstate', onBack)
    onBack = undefined
    stopScheduler()
    engine.lock()
    onLock()
  }

  // Back closes the dialog on top if there is one (each open dialog is a history step, see
  // showDialog), otherwise returns to the previous screen.
  if (onBack) removeEventListener('popstate', onBack)
  onBack = (e: PopStateEvent) => {
    if (ownPop()) return
    const dialogs = [...root.querySelectorAll<HTMLDialogElement>('dialog[open]')]
    if (dialogs.length > 0) return dialogs.at(-1)!.close()
    const id = (e.state as { screen?: string } | null)?.screen
    void open(isScreen(id) ? id : 'balances')
  }
  addEventListener('popstate', onBack)
  history.replaceState({ screen: showing }, '')

  /** Phone: the screens behind a tab, and Lock with the settings. */
  const openHub = (into: HTMLElement, id: string) => {
    const hub = HUBS[id]!
    const items: HubItem[] = SCREENS.filter((x) => hub.screens.includes(x.id)).map((x) => ({ label: x.label, icon: x.icon, ...HUB_TEXT[x.id], open: () => void go(x.id) }))
    if (id === 'manage') return hubScreen(into, hub.label, [{ items: [...items, { label: 'Lock wallet', icon: 'lock', open: lock }] }])
    hubScreen(into, hub.label, [{ items: items.slice(0, 3) }, { title: 'Prepared', items: items.slice(3) }])
  }

  const entry = (id: string, label: string, ic: keyof typeof icons, where: string) =>
    append(list, [h('button', { class: `sheet-item ${where}`, type: 'button', dataset: { id }, onClick: () => void go(id) }, icon(ic), h('span', {}, label))])
  for (const s of SCREENS) {
    // Between Balances and Activity, so the tab strip reads in order.
    if (s.id === 'transfer') entry('move', HUBS.move!.label, HUBS.move!.icon, 'tab-only')
    entry(s.id, s.label, s.icon, isTab(s.id) ? '' : 'list-only')
  }
  entry('manage', HUBS.manage!.label, HUBS.manage!.icon, 'tab-only')
  append(list, [h('button', { class: 'sheet-item lock list-only', type: 'button', onClick: lock }, icon('lock'), h('span', {}, 'Lock'))])

  const lamp = h('span', { class: 'lamp', dataset: { state: currentJob().state }, 'aria-hidden': 'true' })
  const jobText = h('span', { class: 'job-text' }, currentJob().text)
  onJob((j) => {
    lamp.dataset.state = j.state
    jobText.textContent = j.text
  })
  // The network switch sits in the status strip on a desktop and in the title bar on a phone.
  const modeButton = (where: string) =>
    h(
      'button',
      { class: `seg seg-button mode ${where}`, type: 'button', title: 'Switch between real and test networks', onClick: async () => {
        try {
          await savePrefs({ testMode: !prefs().testMode })
        } catch (err) {
          setJob(currentJob().state, (err as Error).message)
          return
        }
        mainWindow(root, onLock)
      } },
      h('span', { class: 'lamp', dataset: { state: prefs().testMode ? 'test' : 'real' }, 'aria-hidden': 'true' }),
      prefs().testMode ? 'Test networks' : 'Real networks',
    )

  const status = h(
    'footer',
    { class: 'statusbar', role: 'status' },
    h('span', { class: 'seg grow wallet-seg' }, `Wallet ${session.walletName}`),
    modeButton('mode-strip'),
    h('span', { class: 'seg job' }, lamp, jobText),
  )

  const win = h(
    'div',
    { class: 'desktop' },
    h('div', { class: 'window main', role: 'application', 'aria-label': 'chainer' }, titlebar('chainer', h('span', { class: 'title-meta' }, prefs().testMode ? 'Test networks' : 'Real networks'), modeButton('mode-top')), h('div', { class: 'window-body' }, list, sheet), status),
  )
  replace(root, win)
  // The guide points at this window's controls, so it follows once the first screen is drawn.
  void open(showing).then(showGuideIfDue)
  // Schedules run while the app is open and unlocked.
  startScheduler()
}
