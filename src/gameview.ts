import { Chessground } from '@lichess-org/chessground'
import type { Api } from '@lichess-org/chessground/api'
import type { Key } from '@lichess-org/chessground/types'
import { Chess } from 'chessops/chess'
import { chessgroundDests } from 'chessops/compat'
import { makeFen, parseFen } from 'chessops/fen'
import { makeSan } from 'chessops/san'
import { parseSquare, parseUci } from 'chessops/util'
import { Ceval } from './analysis/ceval'
import type { Engine } from './analysis/engine'
import { addMove, firstPath, fromMoves, lastPath, nextPath, nodeAt, parentPath, type AnalysisNode, type Path } from './analysis/tree'
import { checkColor } from './checkColor'
import type { Game, Judgment, Puzzle } from './db'
import { isTypingTarget } from './keys'

// Lichess's keys for stepping through a game (lila ui/round/src/keyboard.ts):
// left/k back, right/j on, up/0/home to the start, down/$/end to the end.
// Returns the ply to go to, or undefined when the key isn't one of them.
export function stepKey(e: KeyboardEvent, ply: number, last: number): number | undefined {
  if (isTypingTarget(e)) return
  // Leave the browser's own shortcuts alone, such as ctrl+0 for zoom
  if (e.ctrlKey || e.metaKey || e.altKey) return
  const to: Record<string, number> = { ArrowLeft: ply - 1, k: ply - 1, ArrowRight: ply + 1, j: ply + 1, ArrowUp: 0, '0': 0, Home: 0, ArrowDown: last, $: last, End: last }
  return to[e.key]
}

function parsePos(fen: string): Chess {
  return Chess.fromSetup(parseFen(fen).unwrap()).unwrap()
}

function pathEquals(a: Path, b: Path): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i])
}

// Interactive review of one game: variation tree, live MultiPV engine,
// keyboard shortcuts, and advice-summary navigation.
export class GameView {
  readonly game: Game
  readonly root: AnalysisNode
  readonly ceval: Ceval
  path: Path
  flipped = false
  puzzles: Puzzle[] = []
  private fens: string[]
  private cg?: Api
  private redraw: () => void

  private onKey = (e: KeyboardEvent) => {
    if (isTypingTarget(e) || e.ctrlKey || e.metaKey || e.altKey) return
    const lower = e.key.toLowerCase()
    if (lower === 'l') {
      e.preventDefault()
      this.ceval.toggleEnabled()
      this.syncShapes()
      this.redraw()
      return
    }
    if (lower === 'x') {
      e.preventDefault()
      this.ceval.toggleThreat()
      this.syncShapes()
      this.redraw()
      return
    }
    if (lower === 'f') {
      e.preventDefault()
      this.flip()
      return
    }
    let next: Path | undefined
    if (e.key === 'ArrowLeft' || e.key === 'k') next = parentPath(this.path)
    else if (e.key === 'ArrowRight' || e.key === 'j') next = nextPath(this.root, this.path)
    else if (e.key === 'ArrowUp' || e.key === '0' || e.key === 'Home') next = firstPath()
    else if (e.key === 'ArrowDown' || e.key === '$' || e.key === 'End') next = lastPath(this.root, this.path)
    if (!next) return
    e.preventDefault()
    this.goPath(next)
  }

  constructor(game: Game, redraw: () => void, ply = 0, engine?: Engine) {
    this.game = game
    this.redraw = redraw
    this.root = fromMoves(game.moves)
    this.path = this.mainlinePath(ply)
    this.ceval = new Ceval(engine, () => {
      this.syncShapes()
      this.redraw()
    })
    const pos = Chess.default()
    this.fens = [makeFen(pos.toSetup())]
    for (const m of game.moves) {
      const parsed = parseUci(m.uci)
      if (!parsed || !pos.isLegal(parsed)) break
      pos.play(parsed)
      this.fens.push(makeFen(pos.toSetup()))
    }
  }

  private mainlinePath(ply: number): Path {
    const target = Math.max(0, Math.min(this.game.moves.length, ply))
    const out: Path = []
    let cur = this.root
    for (let i = 0; i < target; i++) {
      const child = cur.children[0]
      if (!child) break
      out.push(child.id)
      cur = child
    }
    return out
  }

  get node(): AnalysisNode {
    return nodeAt(this.root, this.path) ?? this.root
  }

  get ply(): number {
    return this.node.ply
  }

  get orientation(): 'white' | 'black' {
    return this.flipped ? (this.game.color === 'white' ? 'black' : 'white') : this.game.color
  }

  get branchLen(): number {
    return lastPath(this.root, this.path).length
  }

  mount(el: HTMLElement) {
    this.cg = Chessground(el, {
      orientation: this.orientation,
      coordinates: true,
      premovable: { enabled: false },
      events: { move: (orig, dest) => void this.move(orig, dest) },
    })
    window.addEventListener('keydown', this.onKey)
    this.sync(true)
    this.redraw()
  }

  destroy() {
    window.removeEventListener('keydown', this.onKey)
    this.ceval.stop()
    this.cg?.destroy()
  }

  private sync(posChanged: boolean) {
    const node = this.node
    const pos = parsePos(node.fen)
    const uci = node.uci
    this.cg?.set({
      fen: node.fen,
      orientation: this.orientation,
      turnColor: pos.turn,
      check: checkColor(pos),
      lastMove: uci ? ([uci.slice(0, 2), uci.slice(2, 4)] as Key[]) : undefined,
      movable: { free: false, color: 'both', dests: chessgroundDests(pos), showDests: true },
    })
    if (posChanged) this.ceval.setPosition(node.fen)
    this.syncShapes()
  }

  private syncShapes() {
    const pos = parsePos(this.node.fen)
    this.cg?.setAutoShapes(this.ceval.shapes(pos))
  }

  move(orig: Key, dest: Key): boolean {
    const pos = parsePos(this.node.fen)
    let uci = orig + dest
    if (pos.board.get(parseSquare(orig)!)?.role === 'pawn' && /[18]$/.test(dest)) uci += 'q'
    const added = addMove(this.root, this.path, uci)
    if (!added) return false
    this.path = added.path
    this.sync(true)
    this.redraw()
    return true
  }

  go(ply: number) {
    this.goPath(this.mainlinePath(ply))
  }

  goPath(path: Path) {
    if (pathEquals(this.path, path)) return
    if (!nodeAt(this.root, path)) return
    this.path = [...path]
    this.sync(true)
    this.redraw()
  }

  goBranch(index: number) {
    const branch = lastPath(this.root, this.path)
    const clamped = Math.max(0, Math.min(branch.length, index))
    this.goPath(branch.slice(0, clamped))
  }

  step(delta: -1 | 1) {
    this.goPath(delta < 0 ? parentPath(this.path) : nextPath(this.root, this.path))
  }

  playLine(ucis: string[]) {
    if (!ucis.length) return
    let cur = [...this.path]
    for (const uci of ucis) {
      const added = addMove(this.root, cur, uci)
      if (!added) break
      cur = added.path
    }
    if (pathEquals(cur, this.path)) return
    this.path = cur
    this.sync(true)
    this.redraw()
  }

  flip() {
    this.flipped = !this.flipped
    this.sync(false)
    this.redraw()
  }

  // SAN of a UCI move in the position before `ply`
  sanBefore(ply: number, uci: string): string {
    const move = parseUci(uci)
    return move ? makeSan(parsePos(this.fens[ply - 1]), move) : uci
  }

  // Plies of the player's moves with this judgment
  judged(j: Judgment): number[] {
    const mine = this.game.color === 'white' ? 1 : 0
    return this.game.moves.flatMap((m, i) => ((i + 1) % 2 === mine && m.judg === j ? [i + 1] : []))
  }

  // The next of those after the current ply, wrapping round, as lila's
  // jumpToGlyphSymbol does for the advice summary
  nextJudged(j: Judgment) {
    const plies = this.judged(j)
    const to = plies.find(p => p > this.ply) ?? plies[0]
    if (to !== undefined) this.go(to)
  }
}
