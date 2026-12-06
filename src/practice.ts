import { Chessground } from '@lichess-org/chessground'
import type { Api } from '@lichess-org/chessground/api'
import type { Key } from '@lichess-org/chessground/types'
import { Chess, normalizeMove } from 'chessops/chess'
import { chessgroundDests } from 'chessops/compat'
import { makeFen, parseFen } from 'chessops/fen'
import { makeSan } from 'chessops/san'
import { makeUci, parseSquare, parseUci } from 'chessops/util'
import type { Engine } from './analysis/engine'
import { checkColor } from './checkColor'
import { db, type Game, type Practice, type PracticeKind } from './db'
import { fetchMove } from './maia'
import { povCp } from './puzzles/generate'
import { landSound, sound } from './sound'

// Conversion and defense drills: positions from the player's own games,
// played out against Maia at about the player's level, because a human-like
// defender is what a real game has. Stockfish's eval after each of the
// player's moves decides the result. Cleared after 2 successes in a row.

export const CLEAR_AFTER = 2
export const PRACTICE_CAP = 1
const VALUE = { pawn: 1, knight: 3, bishop: 3, rook: 5, queen: 9, king: 0 }

function practiceDayKey(now = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `lidrill.practiceDone.${y}-${m}-${d}`
}

export function practiceDoneToday(now = new Date()): number {
  try {
    return Number(localStorage.getItem(practiceDayKey(now))) || 0
  } catch {
    return 0
  }
}

export function recordPracticeDone(now = new Date()): void {
  try {
    localStorage.setItem(practiceDayKey(now), String(practiceDoneToday(now) + 1))
  } catch {
    // storage disabled
  }
}

// Conversion: a game not won after holding a 5-point material lead for 4
// plies; the drill starts where the lead was first established, player to
// move. Defense: a lost game after being 150 to 600 cp worse; it starts at
// the first such position.
export function findPractice(game: Game): Practice[] {
  if (!game.analyzedAt) return []
  const pos = Chess.default()
  const out: Practice[] = []
  let run = 0
  let conversion: Practice | undefined
  let defense: Practice | undefined
  game.moves.forEach((m, i) => {
    const ply = i + 1
    pos.play(parseUci(m.uci)!)
    const playerToMove = pos.turn === game.color
    let lead = 0
    for (const [, p] of pos.board) lead += (p.color === game.color ? 1 : -1) * VALUE[p.role]
    run = lead >= 5 ? run + 1 : 0
    const fen = makeFen(pos.toSetup())
    const cp = m.eval ? povCp(m.eval, game.color) : undefined
    if (!conversion && game.result !== 'win' && run >= 4 && playerToMove && !pos.isEnd() && cp !== undefined && cp >= 300)
      conversion = { id: `${game.id}:${ply}:conversion`, gameId: game.id, ply, fen, kind: 'conversion', startCp: cp, streak: 0, attempts: 0, cleared: false }
    if (!defense && game.result === 'loss' && ply > 10 && playerToMove && !pos.isEnd() && cp !== undefined && cp <= -150 && cp > -600 && !m.book)
      defense = { id: `${game.id}:${ply}:defense`, gameId: game.id, ply, fen, kind: 'defense', startCp: cp, streak: 0, attempts: 0, cleared: false }
  })
  if (conversion) out.push(conversion)
  if (defense) out.push(defense)
  return out
}

// The open positions of a kind in the order their list shows them, starting
// after the one with id `after`
export function nextOpen(list: Practice[], kind: PracticeKind, after?: string): Practice | undefined {
  const open = list.filter(p => p.kind === kind && !p.cleared).sort((a, b) => b.ply - a.ply)
  const i = open.findIndex(p => p.id === after)
  return i < 0 ? open[0] : [...open.slice(i + 1), ...open.slice(0, i)][0]
}

export type RunState = 'thinking' | 'your-move' | 'won' | 'lost'

const DEPTH = 10
const MAX_MOVES: Record<PracticeKind, number> = { conversion: 30, defense: 12 }

// Success and failure lines, in centipawns for the player
export function verdict(kind: PracticeKind, startCp: number, cp: number, movesPlayed: number): 'won' | 'lost' | undefined {
  if (kind === 'conversion') {
    if (cp >= 1000) return 'won'
    if (cp < 200) return 'lost'
    if (movesPlayed >= MAX_MOVES.conversion) return cp >= 500 ? 'won' : 'lost'
    return undefined
  }
  if (cp < startCp - 200) return 'lost'
  if (cp >= 0 || movesPlayed >= MAX_MOVES.defense) return cp >= startCp - 100 ? 'won' : 'lost'
  return undefined
}

const formatCp = (cp: number) => `${cp > 0 ? '+' : ''}${(cp / 100).toFixed(1)}`

export class PracticeRun {
  state: RunState = 'your-move'
  moves = 0
  cp: number
  last?: string // SAN of the last reply
  lastBy?: 'Ponder' | 'Stockfish'
  failNote?: string
  readonly practice: Practice
  private pos: Chess
  private cg?: Api
  private engine: Engine
  private redraw: () => void
  private color: 'white' | 'black'
  // Ponder is sent the whole game from move 1, so this is the stored game up to
  // the drill's ply and then every move of the drill. Without it (the game is
  // gone) Stockfish replies for the whole drill.
  private maia?: { level: number; moves: string[] }
  private fetchFn: typeof fetch

  constructor(practice: Practice, engine: Engine, redraw: () => void, maia?: { level: number; moves: string[] }, fetchFn: typeof fetch = fetch) {
    this.practice = practice
    this.engine = engine
    this.redraw = redraw
    this.maia = maia && { level: maia.level, moves: [...maia.moves] }
    this.fetchFn = fetchFn
    this.cp = practice.startCp
    this.pos = Chess.fromSetup(parseFen(practice.fen).unwrap()).unwrap()
    this.color = this.pos.turn
  }

  get opponent(): 'Ponder' | 'Stockfish' {
    return this.maia ? 'Ponder' : 'Stockfish'
  }

  get orientation() {
    return this.color
  }

  mount(el: HTMLElement) {
    this.cg = Chessground(el, {
      fen: this.practice.fen,
      orientation: this.color,
      turnColor: this.color,
      coordinates: true,
      premovable: { enabled: false },
      movable: { free: false, color: this.color, dests: chessgroundDests(this.pos), showDests: true },
      events: { move: (orig, dest) => this.move(orig, dest) },
    })
  }

  destroy() {
    this.cg?.destroy()
  }

  private sync(lastMove?: string) {
    this.cg?.set({
      fen: makeFen(this.pos.toSetup()),
      turnColor: this.pos.turn,
      check: checkColor(this.pos),
      lastMove: lastMove ? ([lastMove.slice(0, 2), lastMove.slice(2, 4)] as Key[]) : undefined,
      movable: this.state === 'your-move' ? { color: this.color, dests: chessgroundDests(this.pos) } : { color: undefined, dests: new Map() },
    })
  }

  // A move made on the board
  move(orig: Key, dest: Key) {
    if (this.state !== 'your-move') return
    let uci = orig + dest
    if (this.pos.board.get(parseSquare(orig)!)?.role === 'pawn' && /[18]$/.test(dest)) uci += 'q'
    this.onUci(uci)
  }

  private async onUci(uci: string) {
    const move = parseUci(uci)!
    const san = makeSan(this.pos, move)
    const prevCp = this.cp
    const capture = this.pos.board.get(move.to) !== undefined || move.to === this.pos.epSquare
    this.maia?.moves.push(makeUci(normalizeMove(this.pos, move)))
    this.pos.play(move)
    this.moves++
    this.state = 'thinking'
    this.sync(uci)
    this.redraw()
    sound[landSound(capture, this.pos.isCheck())]()
    if (this.pos.isCheckmate()) return this.end('won')
    if (this.pos.isEnd()) {
      if (this.practice.kind !== 'defense') this.failNote = `${san} allowed a draw.`
      return this.end(this.practice.kind === 'defense' ? 'won' : 'lost') // a draw holds, but doesn't convert
    }

    const [reply, human] = await Promise.all([this.engine.search(makeFen(this.pos.toSetup()), DEPTH), this.askMaia()])
    // The search is from the engine's side: flip it for the player
    this.cp = -povCp(reply.eval, 'white')
    const early = verdict(this.practice.kind, this.practice.startCp, this.cp, this.moves)
    if (early === 'lost' || !reply.pv[0]) {
      const drop = prevCp - this.cp
      this.failNote =
        drop >= 50
          ? `${san} dropped the eval from ${formatCp(prevCp)} to ${formatCp(this.cp)}.`
          : `${san} let the position slip (${formatCp(this.cp)}).`
      return this.end(early ?? 'lost')
    }
    const replyMove = human ?? parseUci(reply.pv[0])!
    this.last = makeSan(this.pos, replyMove)
    this.lastBy = human ? 'Ponder' : 'Stockfish'
    this.maia?.moves.push(makeUci(normalizeMove(this.pos, replyMove)))
    const took = this.pos.board.get(replyMove.to) !== undefined || replyMove.to === this.pos.epSquare
    this.pos.play(replyMove)
    sound[landSound(took, this.pos.isCheck())]()
    if (this.pos.isCheckmate()) {
      this.failNote = `${san} allowed ${this.last}.`
      return this.end('lost')
    }
    if (this.pos.isEnd()) {
      if (this.practice.kind !== 'defense') this.failNote = `${san} allowed a draw.`
      return this.end(this.practice.kind === 'defense' ? 'won' : 'lost')
    }
    if (early) return this.end(early)
    this.state = 'your-move'
    this.sync(makeUci(replyMove))
    this.redraw()
  }

  // When Maia can't be reached or answers with a move that isn't legal, the
  // drill takes Stockfish's reply instead, so it still works offline
  private async askMaia() {
    if (!this.maia) return undefined
    try {
      // A resignation is not a reply: a drill is judged by Stockfish, so it plays on
      const { move: uci } = await fetchMove(this.maia.moves, this.maia.level, undefined, this.fetchFn)
      if (!uci) return undefined
      const parsed = parseUci(uci)
      const move = parsed && normalizeMove(this.pos, parsed)
      return move && this.pos.isLegal(move) ? move : undefined
    } catch {
      return undefined
    }
  }

  private async end(result: 'won' | 'lost') {
    this.state = result
    if (result === 'won') sound.win()
    else sound.lose()
    this.sync()
    recordPracticeDone()
    const p = this.practice
    const streak = result === 'won' ? p.streak + 1 : 0
    await db.practice.update(p.id, { streak, attempts: p.attempts + 1, cleared: p.cleared || streak >= CLEAR_AFTER })
    this.redraw()
  }
}
