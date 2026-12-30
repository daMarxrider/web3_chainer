import { geoNotices, geoStatement, type PipelineRecord } from '@chainer/core'
import { h, showDialog } from '../dom.ts'
import { engine } from '../engine.ts'
import { icon } from '../icons.ts'
import { showJob } from './job.ts'

type Notices = ReturnType<typeof geoNotices>

/**
 * Picks an unfinished run up again. Your location may have changed since it started, so the
 * question about restricted services is asked again first.
 */
export function resumeRun(sheet: HTMLElement, record: PipelineRecord, chainName: (key: string) => string, back: () => void): void {
  const go = () => {
    void showJob(sheet, 'Resuming transfer', chainName, (onEvent) => engine.resume(record, onEvent), back)
  }
  const notices = engine.testMode ? [] : geoNotices((record.geoAccepted ?? []).map((tool) => ({ provider: 'lifi', tool })))
  if (notices.length === 0) go()
  else askLocation(sheet, notices, go)
}

function restrictedList(notices: Notices): HTMLElement {
  return h('ul', {}, notices.map((x) => h('li', {}, h('strong', {}, x.name), ` is ${x.onlyIn ? 'only available in' : 'not available in'}: ${x.regions.join(', ')}.`)))
}

function askLocation(sheet: HTMLElement, notices: Notices, go: () => void): void {
  const ok = h('input', { type: 'checkbox', id: 'geo-again' })
  const yes = h('button', { class: 'btn primary', type: 'button', disabled: true }, 'Resume')
  ok.addEventListener('change', () => (yes.disabled = !ok.checked))
  const cancel = h('button', { class: 'btn', type: 'button', onClick: () => { dlg.close() } }, 'Cancel')
  const dlg = h(
    'dialog',
    { class: 'window dialog', 'aria-labelledby': 'dlg2' },
    h('header', { class: 'titlebar' }, h('span', { class: 'title', id: 'dlg2' }, 'Confirm your location')),
    h(
      'div',
      { class: 'dialog-body' },
      h('div', { class: 'geo' }, h('h3', {}, icon('warn'), ' Restricted services'), restrictedList(notices), h('label', { class: 'check', for: 'geo-again' }, ok, h('span', {}, geoStatement(notices)))),
      h('div', { class: 'actions' }, cancel, yes),
    ),
  )
  dlg.addEventListener('close', () => { dlg.remove() })
  yes.addEventListener('click', () => {
    dlg.close()
    go()
  })
  sheet.append(dlg)
  showDialog(dlg)
}
