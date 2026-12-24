import { h, replace } from './dom.ts'
import { prefs, savePrefs } from './prefs.ts'

/**
 * The guide shown once, after the first wallet is made: a few steps through the main window,
 * each pointing at the real control. It does not lock the window: everything stays usable, and
 * Skip or Escape ends it. About offers it again.
 */
interface Step {
  title: string
  text: string
  /** Controls this step is about, most specific first; the first one that is on screen is marked. */
  targets: string[]
}

const STEPS: Step[] = [
  {
    title: 'Balances',
    text: 'What this wallet holds on each chain, and its address there for receiving.',
    targets: ['.sheetlist [data-id="balances"]'],
  },
  {
    title: 'Transfer',
    text: 'Send a token to another chain, or pick the same chain on both sides to swap one token for another. Routes are ranked by what arrives after gas and fees, and nothing is sent before you confirm.',
    targets: ['.sheetlist [data-id="transfer"]', '.sheetlist [data-id="move"]'],
  },
  {
    title: 'More than one transfer',
    text: 'Bridge wallet moves many tokens at once, into one token if you like. Pipelines chain transfers; Saved routes and Schedules keep a route and run it later. On a phone these are under Move.',
    targets: ['.sheetlist [data-id="sweep"]', '.sheetlist [data-id="move"]'],
  },
  {
    title: 'Real or test networks',
    text: 'This switch says which you are on. Test networks use free test funds: a good place to try a route before real money moves.',
    targets: ['.mode-strip', '.mode-top'],
  },
  {
    title: 'What is running',
    text: 'A transfer shows here from start to arrival. If the app closes meanwhile, nothing is lost: resume it under Transfer.',
    targets: ['.statusbar .job'],
  },
  {
    title: 'Help where you need it',
    text: 'A question mark next to a term explains it: point at it, click it or tap it.',
    targets: ['#sheet .help'],
  },
]

const MARK = 'guide-target'
const GAP = 12
const EDGE = 12
/** Under this width the card docks to the top or bottom edge instead of sitting next to the control. */
const PHONE = 760

let card: HTMLElement | undefined
let at = 0

const onScreen = (el: Element | null): el is HTMLElement => el instanceof HTMLElement && el.offsetParent !== null
const targetOf = (step: Step) => step.targets.map((selector) => document.querySelector(selector)).find(onScreen)

function unmark(): void {
  for (const el of document.querySelectorAll(`.${MARK}`)) el.classList.remove(MARK)
}

/** Next to the control: right of it, else below, else above; always inside the window. */
function beside(target: DOMRect, box: HTMLElement): { left: number; top: number } {
  const [w, hgt] = [box.offsetWidth, box.offsetHeight]
  const clampX = (x: number) => Math.max(EDGE, Math.min(x, innerWidth - w - EDGE))
  const clampY = (y: number) => Math.max(EDGE, Math.min(y, innerHeight - hgt - EDGE))
  if (target.right + GAP + w + EDGE <= innerWidth) return { left: target.right + GAP, top: clampY(target.top) }
  if (target.bottom + GAP + hgt + EDGE <= innerHeight) return { left: clampX(target.left), top: target.bottom + GAP }
  return { left: clampX(target.left), top: clampY(target.top - GAP - hgt) }
}

function place(box: HTMLElement, target: HTMLElement | undefined): void {
  // On a phone the card takes the edge away from the control, so it never covers what it points at.
  if (innerWidth < PHONE) {
    const low = target !== undefined && target.getBoundingClientRect().top > innerHeight / 2
    box.dataset.dock = low ? 'top' : 'bottom'
    box.style.left = box.style.top = ''
    return
  }
  delete box.dataset.dock
  const spot = target ? beside(target.getBoundingClientRect(), box) : { left: (innerWidth - box.offsetWidth) / 2, top: (innerHeight - box.offsetHeight) / 2 }
  box.style.left = `${String(spot.left)}px`
  box.style.top = `${String(spot.top)}px`
}

function draw(): void {
  if (!card) return
  const step = STEPS[at]
  const last = at === STEPS.length - 1
  unmark()
  const target = targetOf(step)
  target?.classList.add(MARK)
  const forward = (): void => {
    if (last) void endGuide()
    else go(at + 1)
  }
  const back = (): void => {
    go(at - 1)
  }
  const skip = (): void => {
    void endGuide()
  }
  const next = h('button', { class: 'btn primary', type: 'button', onClick: forward }, last ? 'Done' : 'Next')
  replace(
    card,
    h('header', { class: 'titlebar' }, h('span', { class: 'title', id: 'guide-title' }, step.title)),
    h(
      'div',
      { class: 'dialog-body' },
      h('p', { class: 'guide-text' }, step.text),
      h(
        'div',
        { class: 'actions guide-actions' },
        h('span', { class: 'hint guide-count' }, `${String(at + 1)} of ${String(STEPS.length)}`),
        last ? null : h('button', { class: 'btn', type: 'button', onClick: skip }, 'Skip'),
        at > 0 ? h('button', { class: 'btn', type: 'button', onClick: back }, 'Back') : null,
        next,
      ),
    ),
  )
  place(card, target)
  next.focus({ preventScroll: true })
}

function go(index: number): void {
  at = Math.max(0, Math.min(index, STEPS.length - 1))
  draw()
}

const onKey = (e: KeyboardEvent): void => {
  // Escape belongs to whatever is open on top (a dialog, a help text) before it ends the guide.
  if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('dialog[open]')) void endGuide()
}

/** Takes the guide off the screen without marking it as seen (the window was locked or redrawn). */
export function hideGuide(): void {
  card?.remove()
  card = undefined
  unmark()
  removeEventListener('resize', draw)
  document.removeEventListener('keydown', onKey)
}

/** Ends the guide for good: it is not shown again until asked for in About. */
export async function endGuide(): Promise<void> {
  hideGuide()
  at = 0
  await savePrefs({ guide: 'done' })
}

/** Shows the guide at the step it was on. Call when the main window is on screen. */
export function showGuide(): void {
  hideGuide()
  card = h('section', { class: 'window guide', role: 'dialog', 'aria-labelledby': 'guide-title' })
  document.body.append(card)
  addEventListener('resize', draw)
  document.addEventListener('keydown', onKey)
  draw()
}

/** Shows the guide if this wallet was just made and has not seen it yet. */
export function showGuideIfDue(): void {
  if (prefs().guide === 'pending') showGuide()
}

/** From About: the guide again, from its first step. */
export async function restartGuide(): Promise<void> {
  at = 0
  await savePrefs({ guide: 'pending' })
  showGuide()
}
