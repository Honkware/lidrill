import { Chessground } from '@lichess-org/chessground'
import type { Api } from '@lichess-org/chessground/api'
import type { DrawShape } from '@lichess-org/chessground/draw'
import type { Key } from '@lichess-org/chessground/types'
import { Chess } from 'chessops/chess'
import { chessgroundDests } from 'chessops/compat'
import { INITIAL_FEN, parseFen } from 'chessops/fen'
import { makeSan } from 'chessops/san'
import { parseSquare, parseUci } from 'chessops/util'
import { State } from 'ts-fsrs'
import { mastersAt, type Masters } from '../analysis/book'
import { Ceval } from '../analysis/ceval'
import type { Engine } from '../analysis/engine'
import { addMove, firstPath, lastPath, makeRoot, nextPath, nodeAt, parentPath, type AnalysisNode, type Path } from '../analysis/tree'
import { checkColor } from '../checkColor'
import { db, type Opening, type OpeningCard } from '../db'
import { ends } from '../puzzles/whyShapes'
import { isLearned } from './cards'
import { cachedPolicy, type Policy, type Reply } from './policy'
import { addOwnMove, norm, posKey, setMoveNote } from './repertoire'
import type { TreeNode } from './tree'

export interface Candidate {
  uci: string
  san: string
  maiaP?: number
  mastersPct?: number
  mastersGames?: number
  isRep: boolean
}

export type CardStatus = 'New' | 'Due' | 'Learned' | 'Deviated'

export interface ExplorerOpts {
  opening: Opening
  engine?: Engine
  level: number
  cards: OpeningCard[]
  rep: Map<string, string>
  notes: Map<string, string>
  treeNodes: TreeNode[]
  redraw: () => void
  token?: string
  policy?: Policy
  masters?: (play: string[]) => Promise<Masters | undefined>
}

function parsePos(fen: string): Chess {
  return Chess.fromSetup(parseFen(fen).unwrap()).unwrap()
}

function pathEquals(a: Path, b: Path): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i])
}

const MAX_CANDIDATES = 12

export class OpeningExplorer {
  readonly opening: Opening
  readonly root: AnalysisNode
  readonly ceval: Ceval
  readonly cards: OpeningCard[]
  readonly rep: Map<string, string>
  readonly notes: Map<string, string>
  readonly treeNodes: TreeNode[]
  path: Path
  flipped = false

  private cg?: Api
  private redraw: () => void
  private policy: Policy
  private fetchMasters: (play: string[]) => Promise<Masters | undefined>
  private policyCache = new Map<string, Reply[]>()
  private mastersCache = new Map<string, Masters>()
  private inflightPolicy = new Set<string>()
  private inflightMasters = new Set<string>()
  private destroyed = false

  constructor(opts: ExplorerOpts) {
    this.opening = opts.opening
    this.cards = opts.cards
    this.rep = opts.rep
    this.notes = opts.notes
    this.treeNodes = opts.treeNodes
    this.redraw = opts.redraw
    this.policy = opts.policy ?? cachedPolicy(opts.level)
    this.fetchMasters =
      opts.masters ??
      (play => (opts.token ? mastersAt(play, opts.token) : db.explorer.get(play.join(','))))

    this.root = makeRoot(INITIAL_FEN, 0)
    let cur: Path = []
    for (const uci of opts.opening.moves) {
      const added = addMove(this.root, cur, uci)
      if (!added) break
      cur = added.path
    }
    this.path = cur

    this.ceval = new Ceval(opts.engine, () => {
      this.syncShapes()
      this.redraw()
    })
  }

  get node(): AnalysisNode {
    return nodeAt(this.root, this.path) ?? this.root
  }

  get orientation(): 'white' | 'black' {
    return this.flipped ? (this.opening.color === 'white' ? 'black' : 'white') : this.opening.color
  }

  get branchLen(): number {
    return lastPath(this.root, this.path).length
  }

  get isPlayerTurn(): boolean {
    return parsePos(this.node.fen).turn === this.opening.color
  }

  get currentRepMove(): string | undefined {
    return this.rep.get(posKey(this.node.fen))
  }

  get currentNote(): string {
    return this.notes.get(posKey(this.node.fen)) ?? ''
  }

  get currentCard(): OpeningCard | undefined {
    const key = posKey(this.node.fen)
    return this.cards.find(c => c.id === key)
  }

  get currentReach(): number | undefined {
    const card = this.currentCard
    if (card) return card.reach
    const key = posKey(this.node.fen)
    return this.treeNodes.find(n => posKey(n.fen) === key)?.reach
  }

  get currentStatus(): CardStatus | undefined {
    const c = this.currentCard
    if (!c) return undefined
    if (c.deviation || c.wrong) return 'Deviated'
    if (!isLearned(c) || c.card.state === State.New) return 'New'
    if (c.card.due <= new Date()) return 'Due'
    return 'Learned'
  }

  get deviations(): OpeningCard[] {
    return this.cards.filter(c => c.deviation || c.wrong).sort((a, b) => b.reach - a.reach)
  }

  get topGaps(): OpeningCard[] {
    return this.cards
      .filter(c => !isLearned(c))
      .sort((a, b) => b.reach - a.reach)
      .slice(0, 3)
  }

  get candidates(): Candidate[] {
    const pos = parsePos(this.node.fen)
    const key = posKey(this.node.fen)
    const repUci = this.rep.get(key)
    const maia = new Map<string, number>()
    for (const r of this.policyCache.get(key) ?? []) {
      try {
        maia.set(norm(pos, r.uci), r.p)
      } catch {
        // ignore unparseable cached move
      }
    }
    const masters = this.mastersCache.get(key)
    const mastersMap = new Map<string, number>()
    let totalMasters = 0
    if (masters) {
      for (const [uci, games] of Object.entries(masters.moves)) {
        if (games <= 0) continue
        totalMasters += games
        try {
          const n = norm(pos, uci)
          mastersMap.set(n, (mastersMap.get(n) ?? 0) + games)
        } catch {
          // ignore unparseable explorer move
        }
      }
    }

    const ucis = new Set<string>([...maia.keys(), ...mastersMap.keys()])
    if (repUci) ucis.add(repUci)

    const out: Candidate[] = []
    for (const uci of ucis) {
      const m = parseUci(uci)
      if (!m || !pos.isLegal(m)) continue
      const games = mastersMap.get(uci)
      out.push({
        uci,
        san: makeSan(pos, m),
        maiaP: maia.get(uci),
        mastersGames: games,
        mastersPct: games && totalMasters > 0 ? games / totalMasters : undefined,
        isRep: uci === repUci,
      })
    }

    out.sort((a, b) => {
      if (a.isRep !== b.isRep) return a.isRep ? -1 : 1
      const freqA = a.maiaP ?? a.mastersPct ?? 0
      const freqB = b.maiaP ?? b.mastersPct ?? 0
      if (freqB !== freqA) return freqB - freqA
      return (b.mastersGames ?? 0) - (a.mastersGames ?? 0)
    })
    return out.slice(0, MAX_CANDIDATES)
  }

  mount(el: HTMLElement) {
    this.cg = Chessground(el, {
      orientation: this.orientation,
      coordinates: true,
      premovable: { enabled: false },
      events: { move: (orig, dest) => void this.move(orig, dest) },
    })
    this.sync(true)
    this.redraw()
  }

  destroy() {
    this.destroyed = true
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
    if (posChanged) {
      this.ceval.setPosition(node.fen)
      void this.fetchStats()
    }
    this.syncShapes()
  }

  private syncShapes() {
    const pos = parsePos(this.node.fen)
    const shapes: DrawShape[] = [...this.ceval.shapes(pos)]
    const repUci = this.currentRepMove
    if (repUci && pos.turn === this.opening.color) {
      const e = ends(pos, repUci)
      if (e) shapes.push({ ...e, brush: 'green' })
    }
    this.cg?.setAutoShapes(shapes)
  }

  private async fetchStats(): Promise<void> {
    const node = this.node
    const key = posKey(node.fen)
    const play = [...this.path]

    if (!this.policyCache.has(key) && !this.inflightPolicy.has(key)) {
      this.inflightPolicy.add(key)
      void this.policy(play)
        .then(replies => {
          this.policyCache.set(key, replies)
          if (!this.destroyed && posKey(this.node.fen) === key) this.redraw()
        })
        .catch(() => {
          // Maia policy is optional when offline
        })
        .finally(() => this.inflightPolicy.delete(key))
    }

    if (!this.mastersCache.has(key) && !this.inflightMasters.has(key)) {
      this.inflightMasters.add(key)
      void this.fetchMasters(play)
        .then(res => {
          if (res) {
            this.mastersCache.set(key, res)
            if (!this.destroyed && posKey(this.node.fen) === key) this.redraw()
          }
        })
        .catch(() => {
          // Masters explorer is optional when offline or signed out
        })
        .finally(() => this.inflightMasters.delete(key))
    }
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

  back() {
    this.goPath(parentPath(this.path))
  }

  forward() {
    this.goPath(nextPath(this.root, this.path))
  }

  first() {
    this.goPath(firstPath())
  }

  last() {
    this.goPath(lastPath(this.root, this.path))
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

  jumpToMoves(moves: string[]) {
    let cur: Path = []
    for (const uci of moves) {
      const added = addMove(this.root, cur, uci)
      if (!added) break
      cur = added.path
    }
    if (pathEquals(cur, this.path)) return
    this.path = cur
    this.sync(true)
    this.redraw()
  }

  async setRepMove(uci: string): Promise<void> {
    const fen = this.node.fen
    const pos = parsePos(fen)
    const normalized = norm(pos, uci)
    const key = posKey(fen)
    await addOwnMove(fen, normalized)
    this.rep.set(key, normalized)
    this.syncShapes()
    this.redraw()
  }

  async saveNote(text: string): Promise<void> {
    const key = posKey(this.node.fen)
    const clean = text.trim()
    await setMoveNote(key, clean)
    if (clean) this.notes.set(key, clean)
    else this.notes.delete(key)
    this.redraw()
  }

  toggleEngine() {
    this.ceval.toggleEnabled()
    this.syncShapes()
    this.redraw()
  }

  toggleThreat() {
    this.ceval.toggleThreat()
    this.syncShapes()
    this.redraw()
  }

  flip() {
    this.flipped = !this.flipped
    this.sync(false)
    this.redraw()
  }
}
