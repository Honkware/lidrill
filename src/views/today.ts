import type { VNode } from 'snabbdom'
import type { Ctrl, DueNow } from '../ctrl'
import { el } from '../el'
import type { Next } from '../next'
import { btnClass, button, card, errorLine, icon, listRow, loadingBlock, rowList, weekBars } from './ui'

// Train when no puzzle is due, and the day's overview at #/train/day: the
// one next thing to do as the big button, the day's parts under it, the
// streak, and a row each for the places that always have something
export function todayView(ctrl: Ctrl): VNode {
  const d = ctrl.due
  const n = ctrl.nextUp
  if (!d || !n) return skeleton()
  return el('div', 'mx-auto max-w-2xl space-y-3', [
    bandNote(ctrl),
    nextCard(ctrl, n),
    dayBar(d),
    streakLine(ctrl),
    leaksLine(ctrl),
    weekLine(ctrl),
    rows(ctrl, n),
    ctrl.error ? errorLine(ctrl.error) : null,
  ])
}

// Grey blocks in the shape of the page while the first load runs
function skeleton(): VNode {
  return el('div', 'mx-auto max-w-2xl space-y-4', [loadingBlock('h-40'), loadingBlock('h-6'), loadingBlock('h-40')])
}

function nextCard(ctrl: Ctrl, n: Next): VNode {
  return card(
    [
      el('p', 'text-center font-display text-2xl tracking-tight', [n.label, n.count ? el('span', 'tabular-nums', ` ${n.count}`) : null]),
      n.go === 'play' ? el('p', 'mt-1 text-center text-sm tabular-nums text-dim', `~${ctrl.maiaLevel}`) : null,
      el('div', 'mt-4 grid', [button('Start', () => void ctrl.goNext())]),
    ],
    'p-4',
  )
}

// One segment per part of the day with anything scheduled, as long as its
// share of the day's items, filled as they are done
function dayBar(d: DueNow): VNode | null {
  const parts = (
    [
      ['Puzzles', d.puzzlesDone, d.puzzlesDone + d.puzzles],
      ['Openings', d.openingsDone, d.openingsDone + d.reviews + d.fresh],
    ] as const
  ).filter(([, , total]) => total > 0)
  if (!parts.length) return null
  return el('div', 'space-y-1 px-1', [
    el(
      'div',
      'flex gap-1',
      parts.map(([name, done, total]) =>
        el('div', 'h-2 basis-0 overflow-hidden rounded-full bg-raised', { style: { flexGrow: String(total) }, attrs: { role: 'img', 'aria-label': `${name} ${done} of ${total}` } }, [
          el('div', 'h-2 bg-accent', { style: { width: `${(100 * done) / total}%` } }),
        ]),
      ),
    ),
    el('p', 'flex gap-4 text-xs tabular-nums text-dim', parts.map(([name, done, total]) => el('span', `${name} ${done}/${total}`))),
  ])
}

function streakLine(ctrl: Ctrl): VNode | null {
  const t = ctrl.today
  if (!t) return null
  const { streak, weeks } = t
  const best = Math.max(streak.best, streak.current)
  return el('div', 'flex items-center justify-between gap-4 rounded-lg border border-line bg-surface px-4 py-3', [
    el('p', 'text-sm', [
      el('span', 'font-display text-2xl tracking-tight tabular-nums', String(streak.current)),
      ` ${streak.current === 1 ? 'blunder-free game' : 'blunder-free games'}`,
      el('span', 'ml-2 text-xs tabular-nums text-dim', `Best ${best}`),
    ]),
    weeks.some(w => w.games)
      ? el('div', 'flex shrink-0 flex-col items-end gap-1', [
          weekBars(weeks),
          el('p', 'text-xs text-dim', 'Last 8 weeks'),
        ])
      : null,
  ])
}

function leaksLine(ctrl: Ctrl): VNode | null {
  const leaks = ctrl.today?.leaks
  if (!leaks?.length) return null
  return el('div', 'flex flex-wrap items-center gap-2 px-1 text-xs text-dim', [
    el('span', 'font-medium text-fg', 'Top leaks:'),
    ...leaks.map(l => el('span', 'rounded-md border border-line bg-surface px-2 py-0.5 tabular-nums', `${l.label} (${l.count})`)),
  ])
}

function weekLine(ctrl: Ctrl): VNode | null {
  const w = ctrl.today?.week
  if (!w) return null
  const { games } = w.report.thisWeek
  if (!games && !w.drills) return null
  const parts: string[] = []
  if (games) {
    const g = `${games} ${games === 1 ? 'game' : 'games'}`
    const b = `${w.blunders} ${w.blunders === 1 ? 'blunder' : 'blunders'}`
    parts.push(`${g}, ${b}`)
  }
  if (w.drills) parts.push(`${w.solved}/${w.drills} drills solved`)
  return el('p', 'px-1 text-xs tabular-nums text-dim', `This week: ${parts.join(' · ')}`)
}

const row = (href: string, name: string, value: string) =>
  listRow(href, [el('span', 'min-w-0 flex-1 truncate font-medium', name), el('span', 'shrink-0 text-sm tabular-nums text-dim', value), el('span', 'text-dim', [icon('next', 16)])])

function rows(ctrl: Ctrl, n: Next): VNode | null {
  const d = ctrl.due
  const openingsValue = d?.reviews ? `${d.reviews} due` : d?.fresh ? `${d.fresh} new` : ''
  const items = [
    n.go !== 'play' ? row('#/play', 'Play Ponder', `~${ctrl.maiaLevel}`) : null,
    n.go !== 'reviews' && n.go !== 'learn' ? row('#/openings', 'Openings', openingsValue) : null,
    n.go !== 'practice' ? row('#/practice', 'Practice', d?.practice ? `${d.practice} open` : '') : null,
    row('#/games', 'Games', ctrl.counts.games ? String(ctrl.counts.games) : ''),
  ].filter(r => r !== null)
  if (!items.length) return null
  return rowList(items, 'overflow-hidden rounded-lg border border-line bg-surface')
}

// One quiet note after a band change: no accent border, expires after
// three days, dismissible.
function bandNote(ctrl: Ctrl): VNode | null {
  const hist = ctrl.profile?.bandHistory ?? []
  const last = hist.at(-1)
  if (hist.length < 2 || !last || Date.now() - last.at > 3 * 86400000) return null
  const seenKey = `lidrill.bandNote.${last.at}`
  if (localStorage.getItem(seenKey)) return null
  const order = ['beginner', 'club', 'advanced']
  const up = order.indexOf(last.band) > order.indexOf(hist.at(-2)!.band)
  const extra = up && last.band === 'club' ? ' Holding practice unlocked.' : ''
  return card([
    el('div', 'flex items-start justify-between gap-3', [
      el('p', 'text-sm', `Level changed to ${last.band}.${extra}`),
      el(
        'button',
        btnClass('quiet', 'icon'),
        { attrs: { type: 'button', 'aria-label': 'Dismiss' }, on: { click: () => { localStorage.setItem(seenKey, '1'); ctrl.redraw() } } },
        [icon('close', 16)],
      ),
    ]),
  ])
}
