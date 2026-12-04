import { h } from './dom.ts'
import { icon } from './icons.ts'

/** What a help button explains: a sentence, or term and meaning pairs. */
export type HelpText = string | [term: string, meaning: string][]

interface OpenTip {
  button: HTMLButtonElement
  tip: HTMLElement
  /** Opened by a click, tap or key press: stays until dismissed. Opened by hovering: goes when the pointer leaves. */
  pinned: boolean
}
let open: OpenTip | undefined

const GAP = 6
const EDGE = 8

function body(text: HelpText): Node[] {
  if (typeof text === 'string') return [document.createTextNode(text)]
  return [h('dl', {}, text.flatMap(([term, meaning]) => [h('dt', {}, term), h('dd', {}, meaning)]))]
}

/** Puts the tip under its button, or above it when there is no room below, and keeps it on the screen. */
function place(button: HTMLElement, tip: HTMLElement): void {
  const at = button.getBoundingClientRect()
  // Starts a little left of the button, like a caption under the term, rather than centred on the icon.
  const left = Math.min(at.left - 10, innerWidth - tip.offsetWidth - EDGE)
  const below = at.bottom + GAP
  const fitsBelow = below + tip.offsetHeight + EDGE <= innerHeight
  tip.style.left = `${String(Math.max(EDGE, left))}px`
  tip.style.top = `${String(fitsBelow ? below : Math.max(EDGE, at.top - GAP - tip.offsetHeight))}px`
}

function close(): void {
  if (!open) return
  open.tip.remove()
  open.button.setAttribute('aria-expanded', 'false')
  open = undefined
}

function show(button: HTMLButtonElement, text: HelpText, pinned: boolean): void {
  if (open?.button === button) {
    open.pinned = open.pinned || pinned
    return
  }
  close()
  // role="status": a screen reader reads the explanation when it appears.
  const tip = h('div', { class: 'tip', role: 'status', popover: 'manual' }, body(text))
  // Inside an open dialog the tip must live in it, or the dialog would keep it out of reach.
  ;(button.closest('dialog') ?? document.body).append(tip)
  // The top layer keeps it above tables that scroll and above dialogs; without it, it is a fixed box.
  if ('showPopover' in tip) tip.showPopover()
  place(button, tip)
  button.setAttribute('aria-expanded', 'true')
  open = { button, tip, pinned }
}

const inside = (target: EventTarget | null) => target instanceof Node && open !== undefined && (open.button.contains(target) || open.tip.contains(target))

let listening = false
/** One set of listeners for the page: a tap elsewhere or Escape puts the open tip away. */
function listen(): void {
  if (listening) return
  listening = true
  document.addEventListener('pointerdown', (e) => {
    if (!inside(e.target)) close()
  })
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape' || !open) return
      // Escape closes the explanation only, not the dialog it may be in.
      e.preventDefault()
      e.stopPropagation()
      open.button.focus()
      close()
    },
    true,
  )
  // The page moving under an open tip (a scroll still settling after a tap, a rotated phone) moves the tip with its button.
  const follow = (): void => {
    if (open) place(open.button, open.tip)
  }
  document.addEventListener('scroll', follow, true)
  addEventListener('resize', follow)
}

/**
 * A small "?" button that explains the term next to it. Works with every kind of input: hovering
 * shows the explanation while the pointer is on it; a click, a tap, Enter or Space keeps it open
 * until Escape, a tap elsewhere or the same button again. `about` names the term for screen readers.
 */
export function help(about: string, text: HelpText): HTMLButtonElement {
  listen()
  const button = h('button', { class: 'help', type: 'button', 'aria-label': `Help: ${about}`, 'aria-expanded': 'false' }, icon('help'))
  button.addEventListener('click', (e) => {
    // In a label, a click would also land on the field the label belongs to.
    e.preventDefault()
    if (open?.button === button && open.pinned) close()
    else show(button, text, true)
  })
  button.addEventListener('pointerenter', (e) => {
    if (e.pointerType === 'mouse') show(button, text, false)
  })
  button.addEventListener('pointerleave', () => {
    if (open?.button === button && !open.pinned) close()
  })
  button.addEventListener('blur', () => {
    if (open?.button === button) close()
  })
  return button
}

/** A label's text with a help button after it. */
export const withHelp = (label: string, text: HelpText): HTMLSpanElement => h('span', { class: 'with-help' }, label, help(label, text))
