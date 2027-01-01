import { routeEta, routeNetUsd, sweepNotes, type Chain, type SweepPlan, type Token } from '@chainer/core'
import { amount, duration, h, replace, usd } from '../dom.ts'
import { engine } from '../engine.ts'
import { help } from '../help.ts'
import { icon } from '../icons.ts'
import { tokenPicker } from '../tokenpicker.ts'
import { askText, confirmRun, gasRows, routeCost, routeVia } from './confirm.ts'
import { showJobs } from './job.ts'

const HELP_TARGET = 'Leave this empty and each token arrives as the same token on the other chain, as long as that one is on the token list or passed LI.FI’s screening. Pick a token and everything you tick is converted into that one token there.'
const HELP_RECIPIENT = 'Leave this empty to receive at this wallet’s own address on the destination chain. Otherwise type an address, or a label from the Address book.'

/** Shows a planned sweep and, once confirmed, runs one transfer per token. Used by this screen and by saved sweeps. */
export async function reviewAndRunSweep(sheet: HTMLElement, planned: SweepPlan, toAddress: string, fromChain: Chain, toChain: Chain, back: () => void, planShown = true): Promise<void> {
  // What the plan on screen already listed as skipped is only counted.
  const listed = planShown ? planned.skipped.length : 0
  // Gas for chains the routes stop on is worked out before the one confirmation.
  const plan = await engine.planSweepGas(planned)
  const chains = await engine.chains()
  const name = (key: string) => chains.find((c) => c.key === key)?.name ?? key
  if (plan.items.length === 0) {
    replace(sheet, h('h1', { class: 'sheet-title' }, 'Bridge wallet'), h('p', { class: 'empty' }, 'Nothing to send.'), skippedList(plan), h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', onClick: back }, 'Back')))
    return
  }
  const accepted = await confirmRun(sheet, {
    title: 'Confirm sweep',
    rows: [
      ['From', fromChain.name],
      ['To', `${toChain.name}, ${toAddress}`],
      ['Transfers', `${plan.items.length}, one after the other`],
      ...plan.items.flatMap((i): [string, string][] => [
        [i.from.symbol, `${amount(i.amount, i.from)} to ${amount(i.route.legs.at(-1)!.toAmount, i.to)} ${i.to.symbol} via ${routeVia(i.route)}`],
        ['At worst', `${amount(i.route.legs.at(-1)!.toAmountMin, i.to)} ${i.to.symbol}`],
        ['Gas and fees', routeCost(i.route)],
        ...gasRows({ stops: i.gas ?? [] }, name),
      ]),
    ],
    routes: plan.items.flatMap((i) => [i.route, ...(i.gas ?? []).map((t) => t.route)]),
    confirmLabel: 'Send all',
    notes: [...sweepNotes(plan, toChain, await engine.tokenIndex()), ...(listed ? [`${listed} token${listed === 1 ? ' is' : 's are'} skipped (see the plan).`] : []), ...plan.skipped.slice(listed).map((s) => `${s.token.symbol} is skipped: ${s.reason}.`)],
  })
  if (!accepted) return
  await showJobs(sheet, 'Bridge wallet in progress', name, plan.items.map((i) => ({ label: i.from.symbol, run: (onEvent) => engine.runSweepItem(i, accepted, onEvent) })), back)
}

function skippedList(plan: SweepPlan): HTMLElement {
  return plan.skipped.length === 0 ? h('span', {}) : h('div', {}, h('h2', {}, 'Skipped'), h('ul', {}, plan.skipped.map((s) => h('li', {}, h('strong', {}, s.token.symbol), `: ${s.reason}`))))
}

/** Whole-wallet bridging: pick a chain pair and tokens, review the plan, send one transfer per token. */
export async function sweepScreen(sheet: HTMLElement): Promise<void> {
  const chains = await engine.pickerChains()
  const chainSelect = (name: string, value: string | undefined) => h('select', { name, id: `sw-${name}` }, chains.map((c) => h('option', { value: c.key, selected: c.key === value }, c.name)))
  const from = chainSelect('from', chains.find((c) => c.key === (engine.testMode ? 'arct' : 'arb'))?.key)
  const to = chainSelect('to', chains.find((c) => c.key === (engine.testMode ? 'bast' : 'bas'))?.key)
  const targetPicker = tokenPicker({ id: 'sw-target', name: 'target', placeholder: 'same token on the destination' })
  const target = targetPicker.input
  const recipient = h('input', { name: 'recipient', id: 'sw-recipient', placeholder: 'your own address, or an address book label', autocomplete: 'off', spellcheck: 'false' })
  const err = h('p', { class: 'form-error', role: 'alert' })
  const held = h('div', { class: 'table-wrap' })
  const result = h('section', { class: 'results', 'aria-live': 'polite' })
  const find = h('button', { class: 'btn', type: 'button' }, 'Show tokens')
  const plan = h('button', { class: 'btn primary', type: 'button', disabled: true }, 'Plan the sweep')
  const planHint = h('p', { class: 'hint', id: 'sw-plan-hint' }, 'Press Show tokens first, then tick the tokens to move.')
  plan.setAttribute('aria-describedby', 'sw-plan-hint')
  const planReady = (ready: boolean, why = 'Press Show tokens first, then tick the tokens to move.') => {
    plan.disabled = !ready
    planHint.textContent = ready ? '' : why
  }
  let tokens: { token: Token; balance: bigint; usd?: number }[] = []
  const checks = new Map<string, HTMLInputElement>()

  const byKey = (k: string) => chains.find((c) => c.key === k)!
  void targetPicker.setChain(byKey(to.value))
  to.addEventListener('change', () => void targetPicker.setChain(byKey(to.value)))
  // The token list belongs to the chain it was read from; another chain needs Show tokens again.
  from.addEventListener('change', () => {
    tokens = []
    checks.clear()
    replace(held)
    replace(result)
    planReady(false)
  })

  find.addEventListener('click', async () => {
    err.textContent = ''
    replace(result)
    find.disabled = true
    replace(held, h('p', { class: 'empty busy' }, 'Reading balances…'))
    try {
      tokens = await engine.balances(byKey(from.value))
      checks.clear()
      if (tokens.length === 0) {
        replace(held, h('p', { class: 'empty' }, 'This wallet holds no tokens on that chain.'))
        planReady(false, 'Nothing to move: the wallet holds no tokens on the chain you send from.')
        return
      }
      const all = h('input', { type: 'checkbox', checked: true, 'aria-label': 'Select all tokens' })
      all.addEventListener('change', () => {
        for (const c of checks.values()) c.checked = all.checked
      })
      replace(
        held,
        h(
          'table',
          { class: 'data' },
          h('caption', { class: 'sr-only' }, 'Tokens to bridge'),
          h('thead', {}, h('tr', {}, h('th', { class: 'pick' }, all), h('th', { scope: 'col' }, 'Token'), h('th', { scope: 'col', class: 'num' }, 'Balance'), h('th', { scope: 'col', class: 'num' }, 'Value'))),
          h(
            'tbody',
            {},
            tokens.map((x) => {
              const box = h('input', { type: 'checkbox', checked: true, 'aria-label': `Bridge ${x.token.symbol}` })
              checks.set(x.token.address, box)
              return h('tr', {}, h('td', { class: 'pick' }, box), h('th', { scope: 'row' }, x.token.symbol), h('td', { class: 'num' }, amount(x.balance, x.token)), h('td', { class: 'num' }, usd(x.usd)))
            }),
          ),
        ),
      )
      planReady(true)
    } catch (e) {
      replace(held)
      err.textContent = (e as Error).message
    } finally {
      find.disabled = false
    }
  })

  plan.addEventListener('click', async () => {
    err.textContent = ''
    const chosen = tokens.filter((x) => checks.get(x.token.address)?.checked).map((x) => x.token)
    if (chosen.length === 0) {
      err.textContent = 'Tick at least one token'
      return
    }
    if (from.value === to.value) {
      err.textContent = 'Pick two different chains'
      return
    }
    plan.disabled = true
    replace(result, h('p', { class: 'empty busy' }, 'Looking for the best route for each token. This can take a minute.'))
    try {
      const fc = byKey(from.value)
      const tc = byKey(to.value)
      const typed = target.value.trim()
      const picked = typed ? await targetPicker.resolve(typed, `There is no token "${typed}" on ${tc.name}.`) : undefined
      const { plan: p, toAddress } = await engine.planSweep(fc, tc, chosen.map((x) => x.address), picked?.token.address, recipient.value.trim() || undefined)
      const notes = sweepNotes(p, tc, await engine.tokenIndex())
      replace(
        result,
        h('h2', {}, 'Plan'),
        p.items.length
          ? h('div', { class: 'table-wrap' }, h('table', { class: 'data' }, h('caption', { class: 'sr-only' }, 'Planned transfers'), h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Token'), h('th', { scope: 'col', class: 'num' }, 'Send'), h('th', { scope: 'col', class: 'num' }, 'Receive'), h('th', { scope: 'col' }, 'Via'), h('th', { scope: 'col', class: 'num' }, 'Net value'), h('th', { scope: 'col', class: 'num' }, 'Time'))), h('tbody', {}, p.items.map((i) => h('tr', {}, h('th', { scope: 'row' }, i.from.symbol), h('td', { class: 'num' }, amount(i.amount, i.from)), h('td', { class: 'num strong' }, `${amount(i.route.legs.at(-1)!.toAmount, i.to)} ${i.to.symbol}`), h('td', { class: 'via-cell' }, routeVia(i.route)), h('td', { class: 'num' }, usd(routeNetUsd(i.route))), h('td', { class: 'num' }, duration(routeEta(i.route))))))))
          : h('p', { class: 'empty' }, 'No token can be bridged.'),
        ...notes.map((n) => h('p', { class: 'notice' }, icon('warn'), ` ${n}`)),
        skippedList(p),
        p.items.length ? h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', onClick: () => void saveSweep(chosen, picked?.token) }, 'Save as route'), h('button', { class: 'btn primary', type: 'button', onClick: (e: Event) => void review(e.currentTarget as HTMLButtonElement, p, toAddress, fc, tc) }, 'Review and send')) : null,
      )
    } catch (e) {
      replace(result)
      err.textContent = (e as Error).message
    } finally {
      plan.disabled = false
    }
  })

  const review = async (button: HTMLButtonElement, p: SweepPlan, toAddress: string, fc: Chain, tc: Chain) => {
    err.textContent = ''
    button.disabled = true
    try {
      await reviewAndRunSweep(sheet, p, toAddress, fc, tc, () => void sweepScreen(sheet))
    } catch (e) {
      err.textContent = (e as Error).message
    } finally {
      button.disabled = false
    }
  }

  const saveSweep = async (chosen: Token[], picked: Token | undefined) => {
    const name = await askText(sheet, 'Save route', 'Name', 'payday')
    if (!name) return
    try {
      await engine.saveRoute({ kind: 'sweep', name, createdAt: new Date().toISOString(), wallet: engine.requireSession().walletName, fromChain: from.value, toChain: to.value, tokens: chosen.map((x) => x.symbol), tokenAddresses: chosen.map((x) => x.address), target: picked?.symbol, targetAddress: picked?.address, recipient: recipient.value.trim() || undefined })
      err.textContent = ''
      result.prepend(h('p', { class: 'banner ok' }, `Saved "${name}". Find it under Saved routes.`))
    } catch (e) {
      err.textContent = (e as Error).message
    }
  }

  replace(
    sheet,
    h('h1', { class: 'sheet-title' }, 'Bridge wallet'),
    h('p', { class: 'hint' }, 'Move many tokens from one chain to another. Each token becomes its own transfer, biggest value first, and the chain’s own coin goes last with enough held back for gas.'),
    h('form', { class: 'form transfer-form', onSubmit: (e: Event) => e.preventDefault() }, h('fieldset', { class: 'group' }, h('legend', {}, 'Chains'), h('label', { class: 'row', for: 'sw-from' }, h('span', { class: 'label' }, 'From'), from), h('label', { class: 'row', for: 'sw-to' }, h('span', { class: 'label' }, 'To'), to), h('label', { class: 'row', for: 'sw-target' }, h('span', { class: 'label with-help' }, 'Receive as', help('the token to receive', HELP_TARGET)), targetPicker.el), h('label', { class: 'row', for: 'sw-recipient' }, h('span', { class: 'label with-help' }, 'Recipient', help('the recipient', HELP_RECIPIENT)), recipient), h('div', { class: 'actions' }, find))),
    err,
    held,
    h('div', { class: 'actions' }, planHint, plan),
    result,
  )
}
