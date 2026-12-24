import { h, replace } from '../dom.ts'
import { icon, type icons } from '../icons.ts'

export interface HubItem {
  label: string
  /** One line on what the entry is for. */
  note?: string
  icon: keyof typeof icons
  open(): void
}
export interface HubGroup {
  title?: string
  items: HubItem[]
}

const row = (item: HubItem) =>
  h(
    'button',
    { class: 'hub-item', type: 'button', onClick: () => { item.open() } },
    icon(item.icon),
    h('span', { class: 'hub-text' }, h('span', {}, item.label), item.note ? h('span', { class: 'hub-note' }, item.note) : null),
  )

/** A phone tab that leads to several screens: a short list with a line on what each is for. */
export function hubScreen(sheet: HTMLElement, title: string, groups: HubGroup[]): void {
  replace(
    sheet,
    h('h1', { class: 'sheet-title' }, title),
    ...groups.map((g) => h('section', { class: 'hub-group' }, g.title ? h('h2', { class: 'hub-title' }, g.title) : null, ...g.items.map(row))),
  )
}
