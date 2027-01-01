import { changedSettings } from '@chainer/core'
import { h, replace } from '../dom.ts'
import { engine } from '../engine.ts'
import { disableFingerprint, enableFingerprint, fingerprintStatus } from '../fingerprint.ts'
import { help } from '../help.ts'
import { prefs, savePrefs, THEMES, type ThemeName } from '../prefs.ts'

// ---- what the help buttons on this screen say ----

const HELP_RANK = 'Cheapest puts the route first that leaves you the most after gas and fees. Fastest puts the quickest one first.'
const HELP_SLIPPAGE = 'How far the price may move against you between the quote and the arrival before the transfer is refused or refunded. 0.5 is usual; thinly traded tokens can need more.'
const HELP_LEGS = 'Two chains without a direct connection are joined through chains in between, one transfer per leg. This is the most legs a route found for you may have.'
const HELP_LIMIT = 'A single transfer worth more than this is refused before anything is signed. Leave it empty for no limit. Test networks ignore it.'
const HELP_AVOID = 'Token symbols separated by commas. A route that would pass through one of them, or deliver it, is not offered.'
const HELP_GAS = 'Multiple: that many times the estimated gas cost of the next step. Fixed: always that value in dollars. Off: never send gas ahead.'

/** Without the last digits that turning a fraction into percent and back adds (0.007 * 100 = 0.7000000000000001). */
const rounded = (n: number) => Number(n.toPrecision(12))

/** Look, network mode and defaults. Everything here is stored on this device. */
export async function settingsScreen(sheet: HTMLElement): Promise<void> {
  await engine.load()
  let s = engine.settings
  const saved = h('p', { class: 'hint', role: 'status' })
  const flash = (text: string) => {
    saved.textContent = text
    setTimeout(() => (saved.textContent = ''), 2500)
  }

  const themeRadio = (value: ThemeName, label: string, text: string) =>
    h('label', { class: 'check block' }, h('input', { type: 'radio', name: 'theme', value, checked: prefs().theme === value, onChange: async () => { await savePrefs({ theme: value }); flash(`${label} theme on`) } }), h('span', {}, h('strong', {}, label), ' ', text))

  const prefer = h('select', { name: 'prefer', id: 's-prefer' }, [['cheapest', 'Cheapest (most received)'], ['fastest', 'Fastest']].map(([v, l]) => h('option', { value: v, selected: s.prefer === v }, l)))
  const slippage = h('input', { name: 'slippage', id: 's-slippage', inputmode: 'decimal', value: String(rounded(s.slippage * 100)), class: 'num narrow' })
  const hops = h('input', { name: 'hops', id: 's-hops', type: 'number', min: '1', max: '5', value: String(s.maxHops), class: 'num narrow' })
  const limit = h('input', { name: 'limit', id: 's-limit', inputmode: 'decimal', value: s.maxUsdPerTransfer === null ? '' : String(s.maxUsdPerTransfer), placeholder: 'no limit', class: 'num narrow' })
  const gasMode = h('select', { name: 'gasMode', id: 's-gasmode' }, [['multiplier', 'A multiple of the estimated gas cost'], ['fixed', 'A fixed value'], ['off', 'Off']].map(([v, l]) => h('option', { value: v, selected: s.gasTopUp.mode === v }, l)))
  const gasMult = h('input', { name: 'gasMult', id: 's-gasmult', inputmode: 'decimal', value: String(s.gasTopUp.multiplier), class: 'num narrow' })
  const gasFixed = h('input', { name: 'gasFixed', id: 's-gasfixed', inputmode: 'decimal', value: String(s.gasTopUp.fixedUsd), class: 'num narrow' })
  const avoid = h('input', { name: 'avoid', id: 's-avoid', value: s.avoidTokens.join(', '), placeholder: 'USDT, SHIB', autocomplete: 'off' })
  const err = h('p', { class: 'form-error', role: 'alert' })

  const form = h(
    'form',
    { class: 'form', onSubmit: async (e: Event) => {
      e.preventDefault()
      err.textContent = ''
      try {
        const sl = rounded(Number(slippage.value) / 100)
        if (!(sl > 0 && sl < 0.5)) throw new Error('Slippage must be between 0 and 50 percent')
        const mh = Number(hops.value)
        if (!Number.isInteger(mh) || mh < 1 || mh > 5) throw new Error('Most legs must be a whole number from 1 to 5')
        const lim = limit.value.trim() === '' ? null : Number(limit.value)
        if (lim !== null && !(lim > 0)) throw new Error('The limit must be a positive amount in dollars, or empty for none')
        const gm = Number(gasMult.value)
        if (!(gm >= 0.5 && gm <= 20)) throw new Error('The gas multiplier must be between 0.5 and 20')
        const gf = Number(gasFixed.value)
        if (!(gf >= 0.1 && gf <= 50)) throw new Error('The fixed gas value must be between $0.10 and $50')
        const form = { prefer: prefer.value as 'cheapest' | 'fastest', slippage: sl, maxHops: mh, maxUsdPerTransfer: lim, avoidTokens: avoid.value.split(',').map((x) => x.trim()).filter(Boolean), gasTopUp: { mode: gasMode.value as 'off' | 'multiplier' | 'fixed', multiplier: gm, fixedUsd: gf } }
        // Only what was changed here; the rest may have been changed elsewhere since this screen was opened.
        const changed = changedSettings(s, form)
        await engine.changeSettings((saved) => ({ ...saved, ...changed }))
        s = { ...s, ...changed }
        const elsewhere = Object.keys(changedSettings(engine.settings, form)).length > 0
        flash(elsewhere ? 'Saved. Other settings were changed outside this screen; open it again to see them.' : 'Saved')
      } catch (e2) {
        err.textContent = (e2 as Error).message
      }
    } },
    h('label', { class: 'row', for: 's-prefer' }, h('span', { class: 'label with-help' }, 'Rank routes by', help('ranking', HELP_RANK)), prefer),
    h('label', { class: 'row', for: 's-slippage' }, h('span', { class: 'label with-help' }, 'Slippage, percent', help('slippage', HELP_SLIPPAGE)), slippage),
    h('label', { class: 'row', for: 's-hops' }, h('span', { class: 'label with-help' }, 'Most legs per route', help('legs per route', HELP_LEGS)), hops),
    h('label', { class: 'row', for: 's-limit' }, h('span', { class: 'label with-help' }, 'Limit per transfer, USD', help('the limit per transfer', HELP_LIMIT)), limit),
    h('label', { class: 'row', for: 's-avoid' }, h('span', { class: 'label with-help' }, 'Never route through', help('tokens to avoid', HELP_AVOID)), avoid),
    h('p', { class: 'hint' }, 'Gas: a small extra transfer is sent ahead to a chain a route stops on when its next leg would have no coin to pay with, and after a transfer to a recipient who has none of the destination chain’s coin. Both are shown and confirmed with the transfer.'),
    h('label', { class: 'row', for: 's-gasmode' }, h('span', { class: 'label with-help' }, 'Gas top-up', help('the gas top-up', HELP_GAS)), gasMode),
    h('label', { class: 'row', for: 's-gasmult' }, h('span', { class: 'label' }, 'Multiplier'), gasMult),
    h('label', { class: 'row', for: 's-gasfixed' }, h('span', { class: 'label' }, 'Fixed value, USD'), gasFixed),
    err,
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'submit' }, 'Save')),
  )

  // Fingerprint unlock, for the wallet that is open; only where the device has a fingerprint set up.
  const wallet = engine.requireSession().walletName
  const finger = await fingerprintStatus(wallet).catch(() => ({ available: false, enabled: false }))
  const fingerBox = h('input', { type: 'checkbox', name: 'fingerprint', checked: finger.enabled, onChange: async () => {
    fingerBox.disabled = true
    try {
      if (fingerBox.checked) {
        const r = await enableFingerprint(wallet, engine.requireSession().password)
        fingerBox.checked = r.ok
        flash(r.ok ? 'Fingerprint unlock on' : (r.message ?? 'Fingerprint unlock could not be turned on'))
      } else {
        await disableFingerprint(wallet)
        flash('Fingerprint unlock off')
      }
    } catch (e) {
      fingerBox.checked = !fingerBox.checked
      flash((e as Error).message)
    }
    fingerBox.disabled = false
  } })
  const fingerGroup = finger.available
    ? h('fieldset', { class: 'group' }, h('legend', {}, 'Fingerprint'), h('p', { class: 'hint' }, 'On by default. The password is kept on this phone, encrypted with a key that only your fingerprint opens. Adding a fingerprint to the phone turns this off until you turn it on again here.'), h('label', { class: 'check block' }, fingerBox, h('span', {}, `Unlock wallet ${wallet} with a fingerprint`)))
    : null

  const switchNetworks = async (box: HTMLInputElement) => {
    try {
      await savePrefs({ testMode: box.checked })
      flash(prefs().testMode ? 'Test networks on. Reopen a screen to see them.' : 'Real networks on.')
    } catch (err) {
      box.checked = prefs().testMode
      flash((err as Error).message)
    }
  }

  replace(
    sheet,
    h('h1', { class: 'sheet-title' }, 'Settings'),
    saved,
    h('fieldset', { class: 'group' }, h('legend', {}, 'Look'), THEMES.map((t) => themeRadio(t.id, t.label, t.blurb))),
    h('fieldset', { class: 'group' }, h('legend', {}, 'Networks'), h('p', { class: 'hint' }, 'Test networks use test funds and keep their own run history. Switch here, or with the Real networks / Test networks button: in the status strip on a desktop, at the top on a phone.'), h('label', { class: 'check block' }, h('input', { type: 'checkbox', name: 'test', checked: prefs().testMode, onChange: (e: Event) => void switchNetworks(e.target as HTMLInputElement) }), h('span', {}, 'Use test networks'))),
    fingerGroup,
    h('fieldset', { class: 'group' }, h('legend', {}, 'Defaults'), form),
  )
}
