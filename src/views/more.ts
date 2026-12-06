import type { VNode } from 'snabbdom'
import type { Ctrl } from '../ctrl'
import { el } from '../el'
import { icon, listRow, rowList } from './ui'

// Everything outside the two tabs, as a row with its count. A tap
// anywhere in the menu closes it, since the row for the page already open
// changes no route.
export function moreMenu(ctrl: Ctrl): VNode {
  const d = ctrl.due
  const menu = rowList([
    row('Play Ponder', `~${ctrl.maiaLevel}`, '#/play'),
    row('Practice', d?.practice ? `${d.practice} open` : '', '#/practice'),
    row('Games', String(ctrl.counts.games), '#/games'),
    row('Settings', '', '#/settings'),
  ])
  menu.data = { ...menu.data, on: { click: () => ctrl.closeMore() } }
  return menu
}

function row(name: string, value: string, to: string | (() => void)): VNode {
  return listRow(to, [
    el('span', 'shrink-0 font-medium', name),
    el('span', 'min-w-0 flex-1 truncate text-right text-sm tabular-nums text-dim', value),
    el('span', 'text-dim', [icon('next', 16)]),
  ])
}
