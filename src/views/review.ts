import type { VNode } from 'snabbdom'
import { accuracy } from '../analysis/accuracy'
import type { Ctrl } from '../ctrl'
import type { Game } from '../db'
import { el } from '../el'
import type { GameView } from '../gameview'
import { deviation } from '../lichess/repertoire'
import { repertoireDeviation } from '../openings/repertoire'
import { cevalBox, evalBar, treeView, wheelBoard } from './analysis'
import { score } from './moves'
import { timeCard } from './time'
import { board, boardScreen, btnClass, dateLabel, icon, jumps, JUDGMENTS, judgColor, loading, plural } from './ui'

export function gameView(ctrl: Ctrl): VNode {
  const v = ctrl.gameView
  if (!v) return loading()
  const g = v.game
  const liveEval = v.ceval.enabled ? v.ceval.lines[0]?.eval : undefined
  const bar = v.ceval.enabled || v.node.eval ? evalBar(liveEval, v.orientation === 'black', v.node.eval) : null
  const b = wheelBoard(
    board(g.id, e => v.mount(e)),
    () => true,
    delta => v.step(delta),
  )
  const rail = el('div', 'rail divide-y divide-line', [
    el('div', 'space-y-2 p-3.5', [
      el('p', 'text-xs text-dim', `${g.result === 'win' ? 'Won' : g.result === 'loss' ? 'Lost' : 'Drew'} as ${g.color} · ${g.opening || g.eco || 'unknown opening'} · ${dateLabel(g.playedAt)}`),
      advice(v),
    ]),
    cevalBox(v.ceval, ucis => v.playLine(ucis.slice(0, 1)), v.node.fen),
    treeView(v.root, v.path, { onJump: path => v.goPath(path), result: score(g.result, g.color) }),
  ])
  return boardScreen({
    title: g.opponent ? `vs ${g.opponent}` : 'Game',
    back: () => ctrl.back('games'),
    evalBar: bar,
    board: b,
    controls: jumps(v.path.length, 0, v.branchLen, i => v.goBranch(i)),
    side: [
      rail,
      el('div', 'flex flex-wrap items-center gap-2', [
        v.puzzles.length
          ? el('button', btnClass('primary', 'sm'), { attrs: { type: 'button' }, on: { click: () => ctrl.go('replay', g.id) } }, `Replay ${plural(v.puzzles.length, 'turning point')}`)
          : null,
        v.puzzles.length && ctrl.auth && g.site === 'lichess'
          ? el('button', btnClass('plain', 'sm'), { attrs: { type: 'button' }, on: { click: () => ctrl.sendStudy(g.id) } }, 'Send to Lichess study')
          : null,
        g.url
          ? el('a', btnClass('quiet', 'sm'), { attrs: { href: g.url, target: '_blank', rel: 'noopener' } }, [
              `Open on ${g.site === 'lichess' ? 'Lichess' : 'Chess.com'}`,
              icon('external', 16),
            ])
          : null,
      ]),
      studyNote(ctrl, v),
      timeCard(g),
    ],
  })
}

// The player's side of Lichess's advice summary: a count per judgment, and a
// click steps through those moves.
function advice(v: GameView): VNode | null {
  if (!v.game.analyzedAt) return null
  return el('div', 'flex flex-wrap items-center gap-x-1 gap-y-1 text-xs', [
    accuracyItem(v.game),
    ...JUDGMENTS.map(([j, many]) => {
      const n = v.judged(j).length
      const text = [el('strong', 'tabular-nums', String(n)), ` ${n === 1 ? j : many}`]
      return n
        ? el('button', `rounded-md border border-line/60 px-2 py-1 transition-colors hover:bg-raised active:bg-press ${judgColor[j]}`, { attrs: { type: 'button' }, on: { click: () => v.nextJudged(j) } }, text)
        : el('span', 'px-2 py-1 text-dim opacity-60', text)
    }),
  ])
}

function accuracyItem(g: Game): VNode | null {
  const a = accuracy(g.moves)
  const mine = g.accuracy ?? (a && Math.round(a[g.color]))
  if (mine === undefined) return null
  const theirs = a && Math.round(a[g.color === 'white' ? 'black' : 'white'])
  return el('span', 'pr-2 text-fg', [
    'Accuracy ',
    el('strong', 'tabular-nums', `${mine}%`),
    theirs === undefined ? null : el('span', 'tabular-nums text-dim', ` vs ${theirs}%`),
  ])
}

// Where the game left the player's study or trained repertoire
function studyNote(ctrl: Ctrl, v: GameView): VNode | null {
  const study = ctrl.profile?.repertoireStudy
  const d = study ? deviation(v.game, study.lines) : undefined
  if (d && study) {
    const moveNo = `${Math.ceil(d.ply / 2)}${d.ply % 2 ? '.' : '...'}`
    const played = v.sanBefore(d.ply, v.game.moves[d.ply - 1].uci)
    const expected = v.sanBefore(d.ply, d.expected)
    return el('button', 'block w-full rounded-lg border border-line bg-surface p-3 text-left text-sm transition-colors hover:bg-hover', { attrs: { type: 'button' }, on: { click: () => v.go(d.ply - 1) } }, [
      el('span', 'text-dim', `Study "${study.name}": `),
      `left by ${d.byPlayer ? 'you' : 'your opponent'} at ${moveNo}${played}; the study has ${expected}.`,
    ])
  }
  const r = ctrl.repertoireMap.size ? repertoireDeviation(v.game, ctrl.repertoireMap) : undefined
  if (!r) return null
  const moveNo = `${Math.ceil(r.ply / 2)}${r.ply % 2 ? '.' : '...'}`
  const played = v.sanBefore(r.ply, r.played)
  const expected = v.sanBefore(r.ply, r.expected)
  return el('button', 'block w-full rounded-lg border border-line bg-surface p-3 text-left text-sm transition-colors hover:bg-hover', { attrs: { type: 'button' }, on: { click: () => v.go(r.ply - 1) } }, [
    el('span', 'text-dim', 'Repertoire: '),
    `you played ${played} at ${moveNo}; your repertoire has ${expected}.`,
  ])
}
