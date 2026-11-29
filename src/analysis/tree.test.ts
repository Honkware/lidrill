import { INITIAL_FEN } from 'chessops/fen'
import { describe, expect, it } from 'vitest'
import type { Move } from '../db'
import {
  addMove,
  firstPath,
  fromMoves,
  isMainline,
  lastPath,
  makeRoot,
  nextPath,
  nodeAt,
  nodesAlong,
  parentPath,
} from './tree'

describe('analysis tree', () => {
  it('creates a root node with default and custom ply', () => {
    const root = makeRoot(INITIAL_FEN)
    expect(root).toEqual({ id: '', ply: 0, fen: INITIAL_FEN, children: [] })

    const mid = makeRoot('4k3/8/8/8/8/8/8/4K3 w - - 0 40', 78)
    expect(mid.ply).toBe(78)
    expect(mid.id).toBe('')
  })

  it('builds a mainline chain from game moves with metadata', () => {
    const moves: Move[] = [
      { san: 'e4', uci: 'e2e4', book: true, eval: { cp: 30 } },
      { san: 'e5', uci: 'e7e5', book: true, eval: { cp: 25 } },
      { san: 'Qh5', uci: 'd1h5', book: false, eval: { cp: -40 }, judg: 'inaccuracy' },
    ]
    const root = fromMoves(moves)
    expect(root.fen).toBe(INITIAL_FEN)
    expect(root.ply).toBe(0)

    const n1 = nodeAt(root, ['e2e4'])
    expect(n1?.san).toBe('e4')
    expect(n1?.ply).toBe(1)
    expect(n1?.book).toBe(true)
    expect(n1?.eval).toEqual({ cp: 30 })

    const n3 = nodeAt(root, ['e2e4', 'e7e5', 'd1h5'])
    expect(n3?.san).toBe('Qh5')
    expect(n3?.ply).toBe(3)
    expect(n3?.judg).toBe('inaccuracy')
    expect(n3?.eval).toEqual({ cp: -40 })
  })

  it('adds mainline moves and branches variations without truncating children[0]', () => {
    const root = makeRoot(INITIAL_FEN)
    const e4 = addMove(root, [], 'e2e4', { mark: 'good', solution: true })
    expect(e4?.path).toEqual(['e2e4'])
    expect(e4?.node.san).toBe('e4')
    expect(e4?.node.mark).toBe('good')
    expect(e4?.node.solution).toBe(true)

    const e5 = addMove(root, ['e2e4'], 'e7e5')
    expect(e5?.path).toEqual(['e2e4', 'e7e5'])
    expect(e5?.node.san).toBe('e5')

    // Branch a variation at ply 1 without losing 1...e5
    const c5 = addMove(root, ['e2e4'], 'c7c5')
    expect(c5?.path).toEqual(['e2e4', 'c7c5'])
    expect(c5?.node.san).toBe('c5')

    const afterE4 = nodeAt(root, ['e2e4'])!
    expect(afterE4.children.map(c => c.id)).toEqual(['e7e5', 'c7c5'])
  })

  it('navigates to an existing child without duplicating and merges metadata', () => {
    const root = makeRoot(INITIAL_FEN)
    const first = addMove(root, [], 'e2e4')
    const again = addMove(root, [], 'e2e4', { eval: { cp: 35 }, book: true })

    expect(again?.node).toBe(first?.node)
    expect(again?.path).toEqual(['e2e4'])
    expect(root.children).toHaveLength(1)
    expect(first?.node.eval).toEqual({ cp: 35 })
    expect(first?.node.book).toBe(true)
  })

  it('rejects illegal moves and missing parent paths', () => {
    const root = makeRoot(INITIAL_FEN)
    expect(addMove(root, [], 'e2e5')).toBeUndefined()
    expect(addMove(root, ['notamove'], 'e2e4')).toBeUndefined()
    expect(nodeAt(root, ['e2e4'])).toBeUndefined()
  })

  it('handles castling and pawn promotion SAN and FEN generation', () => {
    const castleRoot = makeRoot('r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1')
    const oo = addMove(castleRoot, [], 'e1g1')
    expect(oo?.node.san).toBe('O-O')
    expect(oo?.node.fen).toContain('R4RK1')

    const promoRoot = makeRoot('8/4P2k/8/8/8/8/8/4K3 w - - 0 1')
    const promo = addMove(promoRoot, [], 'e7e8q')
    expect(promo?.node.san).toBe('e8=Q')
    expect(promo?.node.fen).toContain('4Q3/')
  })

  it('returns nodes along a path and stops cleanly at missing segments', () => {
    const root = fromMoves([
      { san: 'e4', uci: 'e2e4' },
      { san: 'e5', uci: 'e7e5' },
    ])
    expect(nodesAlong(root, ['e2e4', 'e7e5']).map(n => n.id)).toEqual(['', 'e2e4', 'e7e5'])
    expect(nodesAlong(root, ['e2e4', 'c7c5', 'g1f3']).map(n => n.id)).toEqual(['', 'e2e4'])
  })

  it('navigates paths and identifies mainline vs variations', () => {
    const root = fromMoves([
      { san: 'e4', uci: 'e2e4' },
      { san: 'e5', uci: 'e7e5' },
      { san: 'Nf3', uci: 'g1f3' },
    ])
    addMove(root, ['e2e4'], 'c7c5')
    addMove(root, ['e2e4', 'c7c5'], 'g1f3')

    expect(firstPath()).toEqual([])
    expect(parentPath([])).toEqual([])
    expect(parentPath(['e2e4', 'e7e5'])).toEqual(['e2e4'])
    expect(nextPath(root, [])).toEqual(['e2e4'])
    expect(nextPath(root, ['e2e4', 'e7e5', 'g1f3'])).toEqual(['e2e4', 'e7e5', 'g1f3'])
    expect(lastPath(root, [])).toEqual(['e2e4', 'e7e5', 'g1f3'])
    expect(lastPath(root, ['e2e4', 'c7c5'])).toEqual(['e2e4', 'c7c5', 'g1f3'])

    expect(isMainline(root, [])).toBe(true)
    expect(isMainline(root, ['e2e4', 'e7e5', 'g1f3'])).toBe(true)
    expect(isMainline(root, ['e2e4', 'c7c5'])).toBe(false)
    expect(isMainline(root, ['e2e4', 'c7c5', 'g1f3'])).toBe(false)
    expect(isMainline(root, ['e2e4', 'missing'])).toBe(false)
  })

  it('normalizes king-to-rook and two-square castling UCI without duplicating variations', () => {
    const castleFen = 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1'

    // Kingside: stored as e1h1 / e8h8, replayed as e1g1 / e8g8
    const ks = fromMoves(
      [
        { san: 'O-O', uci: 'e1h1' },
        { san: 'O-O', uci: 'e8h8' },
      ],
      castleFen,
    )
    const whiteKs = addMove(ks, [], 'e1g1')
    expect(whiteKs?.path).toEqual(['e1h1'])
    expect(ks.children).toHaveLength(1)
    expect(isMainline(ks, whiteKs!.path)).toBe(true)
    expect(nextPath(ks, whiteKs!.path)).toEqual(['e1h1', 'e8h8'])

    const blackKs = addMove(ks, whiteKs!.path, 'e8g8')
    expect(blackKs?.path).toEqual(['e1h1', 'e8h8'])
    expect(whiteKs!.node.children).toHaveLength(1)
    expect(isMainline(ks, blackKs!.path)).toBe(true)

    // Queenside: added as e1c1 / e8c8, replayed as e1a1 / e8a8
    const qs = makeRoot(castleFen)
    const whiteQs = addMove(qs, [], 'e1c1')
    expect(whiteQs?.node.san).toBe('O-O-O')
    const whiteQsAgain = addMove(qs, [], 'e1a1')
    expect(whiteQsAgain?.node).toBe(whiteQs?.node)
    expect(qs.children).toHaveLength(1)

    const blackQs = addMove(qs, whiteQs!.path, 'e8c8')
    expect(blackQs?.node.san).toBe('O-O-O')
    const blackQsAgain = addMove(qs, whiteQs!.path, 'e8a8')
    expect(blackQsAgain?.node).toBe(blackQs?.node)
    expect(whiteQs!.node.children).toHaveLength(1)
  })

  it('derives starting ply from custom startFen in fromMoves', () => {
    const blackToMove = '8/8/4k3/8/8/4K3/4P3/8 b - - 0 25'
    const root = fromMoves([{ san: 'Ke5', uci: 'e6e5' }], blackToMove)
    expect(root.ply).toBe(49)
    expect(nodeAt(root, ['e6e5'])?.ply).toBe(50)

    const whiteToMove = '8/8/4k3/8/8/4K3/4P3/8 w - - 0 25'
    const rootWhite = fromMoves([{ san: 'Kd3', uci: 'e3d3' }], whiteToMove)
    expect(rootWhite.ply).toBe(48)
    expect(nodeAt(rootWhite, ['e3d3'])?.ply).toBe(49)
  })
})
