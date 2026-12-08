import type { VNode } from 'snabbdom'
import type { Ctrl } from '../ctrl'
import { runProgress, type Drill, type Outcome } from '../drill'
import { el } from '../el'
import { plain, type BoardLink, type Segment } from '../server/render'
import { KEY_HELP } from '../keys'
import { cevalBox, evalBar, treeView, wheelBoard } from './analysis'
import { board, boardScreen, btnClass, button, errorLine, icon, jumps, loading, runBar, type Mark } from './ui'
import { puzzleLeakLabel, scheduleLabel, topLeaks } from '../train'
import { summary } from './summary'
import { ownGamesCard } from './welcome'

export function drillView(ctrl: Ctrl): VNode {
  if (ctrl.sample) return sampleView(ctrl)
  const maia = ctrl.drillFromMaia
  const action = el(
    'button',
    `${btnClass('quiet', 'icon')} max-sm:hidden`,
    {
      attrs: { type: 'button', title: 'Keyboard shortcuts (?)', 'aria-label': 'Keyboard shortcuts', 'aria-expanded': String(ctrl.keysOpen) },
      class: { 'bg-raised': ctrl.keysOpen, 'text-fg': ctrl.keysOpen },
      on: { click: () => ctrl.toggleKeys() },
    },
    '?',
  )
  const top = {
    title: maia ? 'From your Ponder game' : "Today's puzzles",
    back: () => (typeof maia === 'string' ? ctrl.go('game', maia) : maia ? ctrl.back('maia') : ctrl.go('train', 'day')),
    action,
  }
  return run(ctrl, top, [])
}

function keysHelp(ctrl: Ctrl): VNode | null {
  if (!ctrl.keysOpen) return null
  return el(
    'dl',
    'panel-reveal surface-card grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 p-3.5 text-sm max-sm:hidden',
    KEY_HELP.flatMap(([key, does]) => [el('dt', 'font-mono text-xs text-dim', key), el('dd', '', does)]),
  )
}

// The first visit's three puzzles: the same screen with nowhere to go back
// to, and the sign-in a tap away. It opens by itself after the first solve
// and at the end.
function sampleView(ctrl: Ctrl): VNode {
  const open = ctrl.ownGames || ctrl.sessionDone
  const action = el('button', btnClass('quiet', 'sm'), { attrs: { type: 'button', 'aria-expanded': String(open) }, on: { click: () => ctrl.toggleOwnGames() } }, 'Sign in')
  return run(ctrl, { title: 'Sample puzzles', action }, [open ? ownGamesCard(ctrl) : null])
}

// `after` goes under the puzzle panel, so a result is read before anything else
function run(ctrl: Ctrl, top: { title: string; back?: () => void; action?: VNode; note?: string }, after: (VNode | null)[]): VNode {
  const last = ctrl.drills.at(-1)
  // The summary keeps the last puzzle's board, under its own key since that
  // puzzle's board was destroyed when it ended
  if (ctrl.sessionDone && last && ctrl.review.viewing === undefined)
    return boardScreen({ ...top, hero: true, board: board(`done:${last.key}`, e => last.mount(e, false)), side: [keysHelp(ctrl), sessionSummary(ctrl), ...after] })
  const d = ctrl.displayDrill
  if (!d) return loading()
  const bar = d.state === 'view' && d.ceval.enabled ? evalBar(d.ceval.lines[0]?.eval, d.orientation === 'black') : null
  const b = wheelBoard(
    board(d.key, e => d.mount(e)),
    () => d.state === 'view',
    delta => d.go(d.cursor + delta),
  )
  return boardScreen({ ...top, hero: true, evalBar: bar, board: b, controls: puzzleJumps(d), side: [keysHelp(ctrl), sessionRow(ctrl), side(ctrl, d), ...after] })
}

const markOf = (o?: Outcome): Mark => (o === 'clean' ? 'good' : o === 'hinted' ? 'warn' : o ? 'bad' : undefined)

function sessionSummary(ctrl: Ctrl): VNode {
  const out = ctrl.session
  const count = (o: Outcome) => out.filter(x => x === o).length
  const solved = count('clean') + count('hinted')
  const missedDrills = ctrl.drills.filter(d => d.outcome === 'missed' || d.outcome === 'shown')
  const leak = missedDrills.length ? topLeaks(missedDrills.map(d => d.puzzle), 1)[0] : undefined
  const body = summary(ctrl, {
    score: `${solved} / ${out.length}`,
    marks: out.map(markOf),
    counts: [['Clean', count('clean')], ['Hint', count('hinted')], ['Missed', out.length - solved]],
    missed: ctrl.drills.flatMap((d, i) =>
      d.outcome === 'missed' || d.outcome === 'shown' ? [{ text: puzzleName(d), move: d.sanAt(d.puzzle.solution[0]), open: () => ctrl.viewPuzzle(i) }] : [],
    ),
  })
  if (!leak) return body
  return el('div', 'space-y-3', [
    body,
    el('p', 'px-1 text-sm text-dim', `Top leak in this set: ${leak.label}${leak.count > 1 ? ` (${leak.count})` : ''}`),
  ])
}

function puzzleName(d: Drill): string {
  const p = d.puzzle
  if (p.source === 'lichess') return p.rating ? `Lichess ${p.rating}` : 'Lichess'
  return `${d.game?.opponent ? `vs ${d.game.opponent}, ` : ''}move ${Math.ceil(p.ply / 2)}`
}

// "Puzzle 3 of 7" over a bar with one segment per puzzle in the run: green
// solved, amber with the hint, red missed, outlined for the one on screen -
// the live puzzle or the completed one being reviewed (chevrons step back
// through them read-only)
function sessionRow(ctrl: Ctrl): VNode {
  const done = ctrl.session
  const { at, total } = runProgress(done.length, ctrl.queueLeft, ctrl.answered || ctrl.sessionDone, ctrl.review.viewing)
  const showNav = ctrl.review.canBack || ctrl.review.canForward
  const step = (name: string, aria: string, onClick: () => void, enabled: boolean) =>
    el(
      'button',
      btnClass('quiet', 'icon'),
      { attrs: { type: 'button', 'aria-label': aria, disabled: !enabled }, on: { click: onClick } },
      [icon(name, 16)],
    )
  return el('div', 'flex items-center gap-1', [
    showNav ? step('prev', 'Previous puzzle', () => ctrl.sessionBack(), ctrl.review.canBack) : null,
    el('div', 'min-w-0 flex-1 space-y-2', [
      el('p', 'text-xs font-medium tabular-nums text-dim', `Puzzle ${at} of ${total}`),
      runBar(
        Array.from({ length: total }, (_, i) => markOf(done[i])),
        at - 1,
        `${done.length} of ${total} done`,
      ),
    ]),
    showNav ? step('next', 'Next puzzle', () => ctrl.sessionForward(), ctrl.review.canForward) : null,
  ])
}

export function drillContext(d: Drill): VNode | null {
  const p = d.puzzle
  if (p.source === 'lichess')
    return el('p', 'text-sm text-dim', [
      // Lichess hides the rating while you solve; it shows in review
      `Lichess puzzle${p.rating && d.state !== 'playing' ? `, rated ${p.rating}` : ''}. `,
      el('a', 'underline', { attrs: { href: `https://lichess.org/training/${p.id.replace('lichess:', '')}`, target: '_blank', rel: 'noopener' } }, 'Open on Lichess'),
    ])
  const g = d.game
  if (!g) return null
  return el('p', 'text-sm text-dim', [
    `${g.opponent ? `vs ${g.opponent}, ` : ''}${g.opening || 'your game'}, move ${Math.ceil(p.ply / 2)}. `,
    el('a', 'underline', { attrs: { href: `#/game/${encodeURIComponent(g.id)}` } }, 'See the game'),
  ])
}

const statusDot = (tone: 'good' | 'bad' | 'plain') =>
  tone === 'plain'
    ? null
    : el('span', 'mt-1.5 size-2.5 shrink-0 rounded-full', { class: { 'bg-accent': tone === 'good', 'bg-bad': tone === 'bad' } })

const secondLookBadge = () =>
  el('span', 'inline-flex shrink-0 items-center rounded-full border border-line bg-surface px-2 py-0.5 text-xs font-medium text-dim', 'Second look')

const statusHeader = (tone: 'good' | 'bad' | 'plain', title: string, text?: string | VNode | null, extra?: VNode | null, note?: string | null, badge?: VNode | null) =>
  el('div', 'p-4', [
    el('div', 'flex items-start justify-between gap-3', [
      el('div', 'flex min-w-0 items-start gap-2.5', [
        statusDot(tone),
        el('div', 'min-w-0', [
          badge
            ? el('div', 'flex flex-wrap items-center gap-2', [
                el('p', 'font-display text-base font-semibold leading-snug tracking-[-0.015em]', { class: { 'text-accent': tone === 'good', 'text-bad': tone === 'bad' } }, title),
                badge,
              ])
            : el('p', 'font-display text-base font-semibold leading-snug tracking-[-0.015em]', { class: { 'text-accent': tone === 'good', 'text-bad': tone === 'bad' } }, title),
          text ? el('p', 'mt-0.5 text-sm text-dim', [text]) : null,
          note ? el('p', 'mt-1 text-xs text-dim', note) : null,
        ]),
      ]),
      extra ?? null,
    ]),
  ])

const feedbackBox = (tone: 'good' | 'bad' | 'plain', title: string, text?: string | VNode | null, extra?: VNode | null, badge?: VNode | null) =>
  el('div', 'rail', [statusHeader(tone, title, text, extra, null, badge)])

function playing(d: Drill): VNode {
  const hold = !!d.puzzle.alternatives
  const badge = d.opts.secondLook ? secondLookBadge() : null
  const box =
    d.feedback === 'fail'
      ? feedbackBox('bad', 'Not the move', `${d.misses.length > 1 ? `Tried ${d.misses.join(', ')}. ` : ''}Try something else.`, null, badge)
      : d.feedback === 'good'
        ? feedbackBox('good', 'Best move', null, null, badge)
        : feedbackBox(
            'plain',
            hold ? `Find a move that holds for ${d.color}` : `Find the best move for ${d.color}`,
            hold && d.step === 0 ? `${d.puzzle.alternatives!.length} moves hold.` : null,
            null,
            badge,
          )
  // The slot stays reserved before the hint is earned (invisible keeps the
  // box, so the reveal shifts nothing)
  const available = d.hintReady
  return el('div', 'space-y-3', [
    box,
    // The hint keeps a fixed slot once the puzzle is running, so revealing
    // it never shifts the layout (the packet is precomputed at sync,
    // so the hint is ready the moment a try fails - gating is only whose
    // turn it is)
    // One row, so space-y on the column can't push the second button down.
    // The hint comes last so its reserved slot leaves no gap before it shows.
    el('div', 'flex flex-wrap gap-2', [
      d.canViewSolution ? button('View the solution', () => d.viewSolution(), 'plain') : null,
      el(
        'button',
        btnClass('plain'),
        {
          attrs: { type: 'button', title: 'Hint (H)', disabled: !d.yourTurn, 'aria-hidden': available ? 'false' : 'true' },
          class: { 'text-warn': d.showHint, invisible: !available },
          on: { click: () => d.hint() },
        },
        [icon('hint', 18), d.showHint ? 'Hide hint' : 'Hint'],
      ),
    ]),
    drillContext(d),
  ])
}

const TITLES = {
  clean: ['good', 'Solved'],
  hinted: ['good', 'Solved with the hint'],
  // missed and shown end the same way: the answer line carries the difference
  missed: ['bad', 'Not solved'],
  shown: ['bad', 'Not solved'],
} as const

// Under the board once the puzzle is over, to step through its line
export const puzzleJumps = (d: Drill) => (d.state === 'playing' ? null : jumps(d.cursor, d.start, d.nodes.length - 1, i => d.go(i)))

// Every move mention in the explanation is a link - ref or certified text -
// and each one behaves the same: hover with a mouse, tap on a touch screen
// (tap again to put the board back), or Enter/Space from the keyboard. A tap
// also fires mouse-compatibility events, so only real mouse pointers count
// as hovering.
let lastPointer = 'mouse'

function linked(d: Drill, segments: Segment[]): (VNode | string)[] {
  const toggle = (target: BoardLink) => d.preview(d.previewing === target ? undefined : target)
  return segments.map(({ text: t, link: target, frame }) =>
    target
      ? el(
          'span',
          // Game-line facts read differently from puzzle-position facts:
          // dashed underline marks "this happened in the original game"
          frame === 'game'
            ? 'cursor-pointer rounded font-medium text-accent underline decoration-dashed underline-offset-2'
            : 'cursor-pointer rounded font-medium text-accent underline decoration-dotted underline-offset-2',
          {
            class: { 'bg-raised': d.previewing === target },
            attrs: { tabindex: 0, role: 'button', 'aria-label': frame === 'game' ? `Show ${t} from the game on the board` : `Show ${t} on the board` },
            on: {
              pointerdown: (e: PointerEvent) => (lastPointer = e.pointerType),
              pointerenter: (e: PointerEvent) => e.pointerType === 'mouse' && d.preview(target),
              pointerleave: (e: PointerEvent) => e.pointerType === 'mouse' && d.previewing === target && d.preview(),
              click: (e: Event) => {
                e.preventDefault()
                if (lastPointer !== 'mouse') toggle(target)
              },
              keydown: (e: KeyboardEvent) => {
                if (e.key !== 'Enter' && e.key !== ' ') return
                e.preventDefault()
                toggle(target)
              },
              blur: () => d.previewing === target && d.preview(),
            },
          },
          t,
        )
      : t,
  )
}

// The coaching summary reads as the primary paragraph, with an optional quiet
// Ponder insight line, pattern pill (or legacy linked pattern), and habit below.
function whyPart(d: Drill): VNode | null {
  const w = d.why
  if (!w || !d.showWhy) return null
  if (w.loading && !w.slots) {
    const [done, total] = w.progress ?? [0, 0]
    return el('p', 'mt-3 text-sm text-dim', total ? `Checking with Stockfish, ${done} of ${total}...` : 'Explaining...')
  }
  if (w.error && !w.slots) {
    return el('div', 'mt-3 flex flex-wrap items-center gap-3', [
      errorLine(w.error),
      el('button', btnClass('plain', 'sm'), { attrs: { type: 'button' }, on: { click: () => d.retryWhy() } }, 'Try again'),
    ])
  }
  const slot = (name: string) => w.slots?.find(s => s.slot === name)?.segments ?? []
  const whatHappened = slot('whatHappened')
  const why = slot('why')
  const pattern = slot('pattern')
  const nextTime = slot('nextTime')
  const hasPatternLinks = pattern.some(g => !!g.link)
  const motif = w.motif ?? (!hasPatternLinks && pattern.length ? plain(pattern).trim() || undefined : undefined)
  const patternNode = motif
    ? el('div', [el('span', 'inline-flex items-center rounded-full border border-line bg-surface px-2 py-0.5 text-xs font-medium text-dim', motif)])
    : pattern.length
      ? el('p', 'text-xs text-dim', linked(d, pattern))
      : null
  return el('div', 'panel-reveal mt-3 space-y-2 border-t border-line pt-3 text-sm', [
    whatHappened.length ? el('p', 'text-sm leading-relaxed text-fg', linked(d, whatHappened)) : null,
    why.length ? el('p', 'text-sm leading-relaxed text-fg', linked(d, why)) : null,
    w.ponderLine?.length ? el('p', 'text-xs leading-relaxed tabular-nums text-dim', linked(d, w.ponderLine)) : null,
    patternNode,
    nextTime.length ? el('p', 'text-xs text-dim', [el('span', 'font-medium', 'Next time: '), ...linked(d, nextTime)]) : null,
    // A sample's text is written by hand, so there is nothing to report
    d.canFlagWhy
      ? d.whyFlagged
        ? el('p', 'text-xs text-dim', 'Reported.')
        : el('button', 'text-xs text-dim underline decoration-dotted underline-offset-2 transition-colors hover:text-fg', { attrs: { type: 'button', title: 'Report this explanation as wrong or unclear' }, on: { click: () => d.flagWhy() } }, 'Report this explanation')
      : null,
  ])
}

function leakPill(d: Drill): VNode | null {
  if (d.state === 'playing') return null
  const label = puzzleLeakLabel(d.puzzle)
  const lapses = d.nextCard?.lapses ?? d.puzzle.card.lapses
  const text = lapses >= 2 ? `${label} - missed ${lapses}x` : label
  return el('span', 'inline-flex shrink-0 items-center rounded-full border border-line bg-surface px-2 py-0.5 text-xs text-dim', text)
}

// Over: one docked rail with status header, optional Why?, engine lines, and move tree
export function puzzleSide(d: Drill, after: (VNode | null)[]): VNode {
  if (d.state === 'playing') return playing(d)
  const p = d.puzzle
  const [tone, title] = TITLES[d.outcome ?? 'clean']
  const bestText = p.alternatives ? d.holdingSans.join(' or ') : d.sanAt(p.solution[0])
  const contrast = p.played
    ? `In your game: ${d.sanAt(p.played)}. Best: ${bestText}`
    : p.alternatives
      ? `${d.holdingSans.join(' or ')} held.`
      : d.outcome === 'clean'
        ? null
        : `The move was ${d.sanAt(p.solution[0])}.`
  const solved = d.outcome === 'clean' || d.outcome === 'hinted'
  const sched = d.nextCard ? scheduleLabel(d.nextCard, solved) : null
  const why = el(
    'button',
    d.showWhy
      ? 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-accent/40 bg-accent/15 px-3.5 text-sm font-medium text-accent transition-colors sm:min-h-8 sm:px-3'
      : btnClass('plain', 'sm'),
    { attrs: { type: 'button', title: 'Why? (W)', 'aria-expanded': String(d.showWhy), 'aria-pressed': String(d.showWhy) }, on: { click: () => d.toggleWhy() } },
    'Why?',
  )
  const badge = d.opts.secondLook ? secondLookBadge() : null
  const header = statusHeader(tone, title, contrast, why, sched, badge)
  const whyNode = whyPart(d)
  if (whyNode) header.children = [...(header.children ?? []), whyNode]
  const rail = el('div', 'rail divide-y divide-line', [
    header,
    cevalBox(d.ceval, ucis => d.playLine(ucis.slice(0, 1)), d.nodes[d.cursor]?.fen),
    treeView(d.root, d.path, { onJump: path => d.goPath(path), startPath: d.startPath, misses: d.misses }),
  ])
  const context = drillContext(d)
  const pill = leakPill(d)
  const meta = context || pill ? el('div', 'flex flex-wrap items-center gap-2', [context, pill]) : null
  return el('div', 'space-y-3', [
    rail,
    meta,
    ...after,
  ])
}

// Spar plays on from the puzzle's position against Maia, once the puzzle
// is over and for a puzzle from a stored game. Retry is the puzzle again for
// practice when missed, shown, or hinted.
function tools(ctrl: Ctrl, d: Drill): VNode | null {
  const tool = (name: string, title: string, onClick: () => void) =>
    el('button', btnClass('plain', 'sm'), { attrs: { type: 'button', title }, on: { click: onClick } }, name)
  const items = [
    d.state === 'view' && d.puzzle.played ? tool('See refutation', 'Play your game move and its refutation on the board', () => d.seeRefutation()) : null,
    d.state === 'view' && d.game ? tool('Play vs Ponder', 'Play on from this position against Ponder', () => ctrl.sparFrom(d)) : null,
    ctrl.canRetry ? tool('Retry', 'Try this puzzle again (R)', () => ctrl.retry()) : null,
  ].filter(t => t !== null)
  if (!items.length) return null
  return el('div', 'flex flex-wrap gap-2', items)
}

function side(ctrl: Ctrl, d: Drill): VNode {
  if (d.state === 'playing') return puzzleSide(d, [])
  const reviewing = ctrl.review.viewing !== undefined
  return puzzleSide(d, [
    el('div', 'primary-action grid bg-bg py-2', [
      el('button', btnClass(), { attrs: { type: 'button', title: 'Space or Enter' }, on: { click: reviewing ? () => ctrl.sessionForward() : () => void ctrl.next() } }, reviewing ? 'Next' : ctrl.queueLeft ? 'Continue' : 'Done'),
    ]),
    reviewing ? el('p', 'text-sm text-dim', 'Earlier puzzle') : null,
    tools(ctrl, d),
  ])
}
