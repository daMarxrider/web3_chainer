import { GEO_RESTRICTIONS, geoKeys, geoNotices, geoStatement, isGasCoin, type Chain, type Route, type Token } from '@chainer/core'
import { amount, h, showDialog, usd } from '../dom.ts'
import { engine, type GasPlan } from '../engine.ts'
import { icon } from '../icons.ts'

export const routeVia = (route: Route): string => route.legs.map((q) => `${q.provider}/${q.tool}`).join(' > ')
/** Gas and fees of a route, as quoted. */
export const routeCost = (route: Route): string => usd(route.legs.reduce((s, q) => s + q.costUsd, 0))

/** The rows for the extra transfers that bring gas where there is none, the same on every confirmation. */
export function gasRows(gas: GasPlan, chainName: (key: string) => string): [string, string][] {
  const sent = (route: Route, why: string): string => {
    const { from, amount: value } = route.legs[0]!.request
    return `${amount(value, from)} ${from.symbol} into ${chainName(route.legs.at(-1)!.request.to.chainKey)}'s coin ${why}, via ${routeVia(route)}, gas and fees ${routeCost(route)}`
  }
  return [
    ...gas.stops.map((t): [string, string] => ['Gas ahead', sent(t.route, 'first (the next leg needs it)')]),
    ...(gas.topUp ? [['Gas top-up', sent(gas.topUp, 'after the transfer (the recipient has none there)')] as [string, string]] : []),
  ]
}
/** What a transfer sends. Of the coin that pays for gas, "all" is less than the balance, and the gas price decides how much. */
export function sentText(value: bigint, token: Token, chain: Chain, wholeBalance: boolean): string {
  const what = `${amount(value, token)} ${token.symbol} from ${chain.name}`
  if (!wholeBalance) return what
  return isGasCoin(token, chain) ? `whole balance less what the gas needs, now about ${what}` : `whole balance, now ${what}`
}
/** Why the recipient gets no gas, when a top-up is wanted. */
export const gasNotes = (gas: GasPlan): string[] => (gas.topUpNote && engine.settings.gasTopUp.mode !== 'off' ? [`No gas top-up: ${gas.topUpNote}.`] : [])

export interface ConfirmOptions {
  title: string
  /** Rows of the summary: label and value. */
  rows: [string, string][]
  /** The routes the run may use; any restricted service among them asks for the location confirmation. */
  routes: Route[]
  confirmLabel: string
  /** Extra text under the summary (what else will happen). */
  notes?: string[]
}

/**
 * The single confirmation before anything is signed: banner for real or test networks, a
 * summary, and the location form when a restricted service is involved. Resolves with the
 * confirmed bridge keys, or undefined when cancelled.
 */
export function confirmRun(host: HTMLElement, opts: ConfirmOptions): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    const legs = opts.routes.flatMap((r) => r.legs)
    const notices = engine.testMode ? [] : geoNotices(legs)
    const keys = geoKeys(legs)
    const ok = h('input', { type: 'checkbox', id: 'confirm-geo' })
    const go = h('button', { class: 'btn primary', type: 'button', disabled: notices.length > 0 }, opts.confirmLabel)
    ok.addEventListener('change', () => (go.disabled = !ok.checked))
    let answer: string[] | undefined
    const dlg = h(
      'dialog',
      { class: 'window dialog', 'aria-labelledby': 'confirm-title' },
      h('header', { class: 'titlebar' }, h('span', { class: 'title', id: 'confirm-title' }, opts.title)),
      h(
        'div',
        { class: 'dialog-body' },
        engine.testMode ? h('p', { class: 'banner test' }, 'Test networks: this moves test funds only.') : h('p', { class: 'banner real' }, 'Real networks: this moves real money and cannot be undone.'),
        h('dl', { class: 'summary' }, opts.rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
        (opts.notes ?? []).map((n) => h('p', { class: 'hint' }, n)),
        notices.length
          ? h('div', { class: 'geo' }, h('h3', {}, icon('warn'), ' Restricted services'), h('ul', {}, notices.map((n) => h('li', {}, h('strong', {}, n.name), ` is ${n.onlyIn ? 'only available in' : 'not available in'}: ${n.regions.join(', ')}. `, n.note ?? '', h('span', { class: 'via' }, ` Source: ${n.terms}`)))), h('label', { class: 'check', for: 'confirm-geo' }, ok, h('span', {}, geoStatement(notices))))
          : null,
        h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', onClick: () => dlg.close() }, 'Cancel'), go),
      ),
    )
    go.addEventListener('click', () => {
      answer = keys
      dlg.close()
    })
    dlg.addEventListener('close', () => {
      dlg.remove()
      resolve(answer)
    })
    host.append(dlg)
    showDialog(dlg)
  })
}

/** A small dialog asking for one line of text (a name). Resolves with the text, or undefined when cancelled. */
export function askText(host: HTMLElement, title: string, label: string, placeholder = ''): Promise<string | undefined> {
  return new Promise((resolve) => {
    let answer: string | undefined
    const input = h('input', { name: 'text', id: 'ask-text', placeholder, autocomplete: 'off', required: true })
    const dlg = h(
      'dialog',
      { class: 'window dialog', 'aria-labelledby': 'ask-title' },
      h('header', { class: 'titlebar' }, h('span', { class: 'title', id: 'ask-title' }, title)),
      h(
        'form',
        { class: 'dialog-body form', method: 'dialog', onSubmit: (e: Event) => {
          e.preventDefault()
          answer = input.value.trim() || undefined
          dlg.close()
        } },
        h('label', { class: 'row', for: 'ask-text' }, h('span', { class: 'label' }, label), input),
        h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', onClick: () => dlg.close() }, 'Cancel'), h('button', { class: 'btn primary', type: 'submit' }, 'Save')),
      ),
    )
    dlg.addEventListener('close', () => {
      dlg.remove()
      resolve(answer)
    })
    host.append(dlg)
    showDialog(dlg)
    input.focus()
  })
}

/**
 * The location form for work that picks its bridges later (schedules, plans): lists every
 * restricted service that may be used and asks once. Resolves with the confirmed keys, with an
 * empty list to go on without those services, with all of them in test mode, or with undefined
 * when cancelled, also by Escape or the back button: then nothing may start.
 */
export async function askLocation(host: HTMLElement, intro: string): Promise<string[] | undefined> {
  const usable = Object.keys(GEO_RESTRICTIONS).filter((k) => !engine.settings.lifi.denyBridges.includes(k))
  if (engine.testMode) return usable
  const notices = geoNotices(usable.map((tool) => ({ provider: 'lifi', tool })))
  if (notices.length === 0) return usable
  return new Promise((resolve) => {
    let answer: string[] | undefined
    const ok = h('input', { type: 'checkbox', id: 'loc-ok' })
    const go = h('button', { class: 'btn primary', type: 'button', disabled: true }, 'Confirm')
    const without = h('button', { class: 'btn', type: 'button' }, 'Continue without them')
    ok.addEventListener('change', () => (go.disabled = !ok.checked))
    const dlg = h(
      'dialog',
      { class: 'window dialog', 'aria-labelledby': 'loc-title' },
      h('header', { class: 'titlebar' }, h('span', { class: 'title', id: 'loc-title' }, 'Confirm your location')),
      h(
        'div',
        { class: 'dialog-body' },
        h('p', { class: 'hint' }, intro),
        h('div', { class: 'geo' }, h('h3', {}, icon('warn'), ' Restricted services'), h('ul', {}, notices.map((n) => h('li', {}, h('strong', {}, n.name), ` is ${n.onlyIn ? 'only available in' : 'not available in'}: ${n.regions.join(', ')}.`))), h('label', { class: 'check', for: 'loc-ok' }, ok, h('span', {}, geoStatement(notices)))),
        h('p', { class: 'hint' }, 'You can also continue without these services; they are then left out.'),
        h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', onClick: () => dlg.close() }, 'Cancel'), without, go),
      ),
    )
    go.addEventListener('click', () => {
      answer = usable
      dlg.close()
    })
    without.addEventListener('click', () => {
      answer = []
      dlg.close()
    })
    dlg.addEventListener('close', () => {
      dlg.remove()
      resolve(answer)
    })
    host.append(dlg)
    showDialog(dlg)
  })
}
