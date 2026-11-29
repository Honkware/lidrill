import { Chess, normalizeMove } from 'chessops/chess'
import { INITIAL_FEN, makeFen, parseFen } from 'chessops/fen'
import { makeSan } from 'chessops/san'
import { makeUci, parseUci } from 'chessops/util'
import type { Eval, Judgment, Move } from '../db'

export type Path = string[] // sequence of child ids (uci strings); [] is root

export interface AnalysisNode {
  id: string // uci ('e2e4') or '' for root
  ply: number
  fen: string
  uci?: string
  san?: string
  children: AnalysisNode[] // children[0] = mainline; children[1..] = variations
  eval?: Eval
  judg?: Judgment
  book?: boolean
  mark?: 'good' | 'win'
  solution?: boolean
}

type NodeMeta = Partial<Pick<AnalysisNode, 'eval' | 'judg' | 'book' | 'mark' | 'solution'>>

function parsePosition(fen: string): Chess | undefined {
  const setup = parseFen(fen)
  if (setup.isErr) return undefined
  const pos = Chess.fromSetup(setup.value)
  return pos.isOk ? pos.value : undefined
}

export function makeRoot(fen: string, ply = 0): AnalysisNode {
  return { id: '', ply, fen, children: [] }
}

export function fromMoves(moves: Move[], startFen = INITIAL_FEN): AnalysisNode {
  const pos = parsePosition(startFen)
  const startPly = pos ? (pos.fullmoves - 1) * 2 + (pos.turn === 'black' ? 1 : 0) : 0
  const root = makeRoot(startFen, startPly)
  if (!pos) return root
  let cur = root
  for (const m of moves) {
    const parsed = parseUci(m.uci)
    if (!parsed || !pos.isLegal(parsed)) break
    const id = makeUci(normalizeMove(pos, parsed))
    pos.play(parsed)
    const child: AnalysisNode = {
      id,
      ply: cur.ply + 1,
      fen: makeFen(pos.toSetup()),
      uci: id,
      san: m.san,
      children: [],
      eval: m.eval,
      judg: m.judg,
      book: m.book,
    }
    cur.children.push(child)
    cur = child
  }
  return root
}

export function nodeAt(root: AnalysisNode, path: Path): AnalysisNode | undefined {
  let cur: AnalysisNode | undefined = root
  for (const id of path) {
    cur = cur.children.find(c => c.id === id)
    if (!cur) return undefined
  }
  return cur
}

export function nodesAlong(root: AnalysisNode, path: Path): AnalysisNode[] {
  const out: AnalysisNode[] = [root]
  let cur = root
  for (const id of path) {
    const next = cur.children.find(c => c.id === id)
    if (!next) break
    out.push(next)
    cur = next
  }
  return out
}

export function addMove(
  root: AnalysisNode,
  path: Path,
  uci: string,
  meta?: NodeMeta,
): { node: AnalysisNode; path: Path } | undefined {
  const parent = nodeAt(root, path)
  if (!parent) return undefined
  const pos = parsePosition(parent.fen)
  if (!pos) return undefined
  const m = parseUci(uci)
  if (!m || !pos.isLegal(m)) return undefined

  const id = makeUci(normalizeMove(pos, m))
  const existing = parent.children.find(c => c.id === id)
  if (existing) {
    if (meta) Object.assign(existing, meta)
    return { node: existing, path: [...path, id] }
  }

  const san = makeSan(pos, m)
  pos.play(m)
  const node: AnalysisNode = {
    id,
    ply: parent.ply + 1,
    fen: makeFen(pos.toSetup()),
    uci: id,
    san,
    children: [],
    ...meta,
  }
  parent.children.push(node)
  return { node, path: [...path, id] }
}

export function parentPath(path: Path): Path {
  return path.slice(0, -1)
}

export function nextPath(root: AnalysisNode, path: Path): Path {
  const child = nodeAt(root, path)?.children[0]
  return child ? [...path, child.id] : path
}

export function firstPath(): Path {
  return []
}

export function lastPath(root: AnalysisNode, path: Path): Path {
  let cur = nodeAt(root, path)
  if (!cur) return path
  const out = [...path]
  while (cur.children[0]) {
    cur = cur.children[0]
    out.push(cur.id)
  }
  return out
}

export function isMainline(root: AnalysisNode, path: Path): boolean {
  let cur = root
  for (const id of path) {
    const first = cur.children[0]
    if (!first || first.id !== id) return false
    cur = first
  }
  return true
}
