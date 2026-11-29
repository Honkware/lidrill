import type { VNode } from 'snabbdom'
import type { Ctrl } from '../ctrl'
import type { Game, Practice, PracticeKind } from '../db'
import { el } from '../el'
import { CLEAR_AFTER, nextOpen, type PracticeRun } from '../practice'
import { summary } from './summary'
import { board, boardScreen, btnClass, button, empty, fact, icon, listRow, loading, loadingBlock, pawns, rowList, segmented } from './ui'

const TITLE: Record<PracticeKind, string> = { conversion: 'Winning', defense: 'Holding' }
const PAGE_SIZE = 20
const limits: Record<PracticeKind, number> = { conversion: PAGE_SIZE, defense: PAGE_SIZE }

let runSeq = 0
const runKeys = new WeakMap<PracticeRun, number>()
const runKey = (run: PracticeRun) => {
  let k = runKeys.get(run)
  if (k === undefined) runKeys.set(run, (k = ++runSeq))
  return `${run.practice.id}:${k}`
}

// Winning and holding positions found in analyzed games, open ones first
export function practiceListView(ctrl: Ctrl): VNode {
  const kind = ctrl.practiceFilter
  const locked = kind === 'defense' && ctrl.profile?.band === 'beginner'
  const items = (ctrl.practiceList ?? []).filter(p => p.kind === kind).sort((a, b) => Number(a.cleared) - Number(b.cleared) || b.ply - a.ply)
  const shown = items.slice(0, limits[kind])
  const left = items.length - shown.length
  return el('div', 'mx-auto max-w-2xl space-y-4', [
    el('h1', 'font-display text-2xl tracking-tight', 'Practice'),
    segmented(
      'Practice type',
      [
        ['conversion', 'Winning'],
        ['defense', 'Holding'],
      ],
      kind,
      k => ctrl.setPracticeFilter(k),
    ),
    locked
      ? empty('Holding unlocks at club level (rated 1000+).')
      : !ctrl.practiceList
        ? loadingBlock('h-60')
        : items.length
          ? el('div', 'space-y-2', [
              rowList(
                shown.map(p => {
                  const name = gameName(ctrl.practiceGames.get(p.gameId))
                  const meta = moveMeta(p)
                  return listRow(`#/practice/${encodeURIComponent(p.id)}`, [
                    el('div', 'min-w-0 flex-1', [
                      el('p', 'truncate font-medium', name || meta),
                      el('p', 'truncate text-xs text-dim', p.attempts ? `${p.attempts} ${p.attempts === 1 ? 'try' : 'tries'}` : 'Not tried yet'),
                    ]),
                    el('div', 'flex shrink-0 flex-col items-end gap-1', [
                      name ? el('span', 'text-xs tabular-nums text-dim', meta) : null,
                      p.cleared
                        ? el('span', 'flex items-center gap-1 text-xs font-medium text-accent', [icon('check', 14), 'Cleared'])
                        : el(
                            'span',
                            'flex items-center gap-1.5 text-xs tabular-nums text-dim',
                            { attrs: { role: 'img', 'aria-label': `Streak ${p.streak} of ${CLEAR_AFTER}`, title: `${p.streak} of ${CLEAR_AFTER} in a row to clear` } },
                            [
                              el(
                                'span',
                                'flex gap-1',
                                Array.from({ length: CLEAR_AFTER }, (_, i) => el('span', 'size-2 rounded-full', { class: { 'bg-accent': i < p.streak, 'bg-raised': i >= p.streak } })),
                              ),
                              `${p.streak}/${CLEAR_AFTER}`,
                            ],
                          ),
                    ]),
                  ])
                }),
                'overflow-hidden rounded-lg border border-line bg-surface',
              ),
              left > 0
                ? el('div', 'grid', [
                    button(
                      `Show more (${left} remaining)`,
                      () => {
                        limits[kind] += PAGE_SIZE
                        ctrl.redraw()
                      },
                      'plain',
                    ),
                  ])
                : null,
            ])
          : empty('None in analyzed games yet.'),
  ])
}

export function practiceView(ctrl: Ctrl): VNode {
  const run = ctrl.run
  if (!run) return loading()
  const p = run.practice
  const title = TITLE[p.kind]
  const goal = p.kind === 'conversion' ? 'Win from here.' : 'Hold.'
  const target = p.kind === 'conversion' ? '+10' : '12 moves'
  const targetNote = p.kind === 'conversion' ? 'Reach +10 or mate; dropping below +2 ends it.' : 'Slip at most a pawn from where you started.'
  const done = run.state === 'won' || run.state === 'lost'
  const key = runKey(run)
  if (done) return boardScreen({ title, back: () => ctrl.back('practice'), board: board(key, e => run.mount(e)), side: [practiceSummary(ctrl)] })
  return boardScreen({
    title,
    back: () => ctrl.back('practice'),
    board: board(key, e => run.mount(e)),
    side: [
      el('div', 'rail divide-y divide-line', [
        el('div', 'space-y-1 px-3.5 py-3', [
          el('p', 'text-sm font-medium', goal),
          el('p', 'text-xs text-dim', targetNote),
        ]),
        el('div', 'flex flex-wrap gap-6 px-3.5 py-3 text-sm', [
          fact('Target', target),
          fact('Eval', pawns(run.cp)),
          fact('Your moves', String(run.moves)),
          run.last ? fact(`${run.lastBy} played`, run.last) : null,
        ]),
        el('div', 'flex items-center justify-between gap-2 px-3.5 py-2.5', [
          el('p', 'text-sm text-dim', run.state === 'thinking' ? `${run.opponent} is thinking...` : 'Your move.'),
          el(
            'button',
            btnClass('quiet', 'sm'),
            { attrs: { type: 'button', disabled: run.moves === 0 || run.state === 'thinking' }, on: { click: () => void ctrl.retryPractice() } },
            'Restart',
          ),
        ]),
      ]),
    ],
  })
}

const RESULT = { conversion: ['Converted', 'Not converted'], defense: ['Held', 'Not held'] }
// 'vs name · Italian Game', with whichever of the two the game has
const gameName = (g?: Game) => (g ? [g.opponent && `vs ${g.opponent}`, g.opening.split(':')[0].trim()].filter(Boolean).join(' · ') : '')

const moveMeta = (p: Practice) => `Move ${Math.ceil(p.ply / 2)} (${pawns(p.startCp)})`

// The positions played one after another, this one last
function practiceSummary(ctrl: Ctrl): VNode {
  const run = ctrl.run!
  const p = run.practice
  const won = run.state === 'won'
  const all = [...ctrl.practiceRun, { practice: p, won }]
  const next = nextOpen(ctrl.practiceList ?? [], p.kind, p.id)
  return el('div', 'space-y-3', [
    !won && run.failNote ? el('p', 'rounded-lg border border-line bg-surface px-3.5 py-2.5 text-sm', run.failNote) : null,
    summary(ctrl, {
      score: RESULT[p.kind][won ? 0 : 1],
      tone: won ? 'good' : 'bad',
      marks: all.map(r => (r.won ? 'good' : 'bad')),
      counts: [['Eval', pawns(run.cp)], ['Your moves', run.moves]],
      missed: ctrl.practiceRun.filter(r => !r.won).map(r => ({ text: moveMeta(r.practice), open: `#/practice/${encodeURIComponent(r.practice.id)}` })),
      more: [next ? button('Next position', () => void ctrl.nextPosition(p.kind)) : null, button('Try again', () => ctrl.retryPractice(), 'plain')].filter(b => b !== null),
    }),
  ])
}
