import { createEmptyCard, State } from 'ts-fsrs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db, type Opening, type OpeningCard } from '../db'
import { OpeningExplorer } from './explore'
import { posKey } from './repertoire'
import { replay } from './session'
import { makeFen } from 'chessops/fen'

const ITALIAN: Opening = {
  name: 'Italian Game',
  color: 'white',
  moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4'],
}

function fenAfter(moves: string[]): string {
  return makeFen(replay(moves).toSetup())
}

function makeCard(moves: string[], opts: Partial<OpeningCard> = {}): OpeningCard {
  const id = posKey(fenAfter(moves))
  return {
    id,
    opening: ITALIAN.name,
    moves,
    reach: 0.25,
    card: createEmptyCard(new Date(0)),
    ...opts,
  }
}

beforeEach(async () => {
  await Promise.all([db.repertoire.clear(), db.openingCards.clear(), db.explorer.clear(), db.policy.clear()])
})

describe('OpeningExplorer', () => {
  it('starts at the end of opening.moves and branches without truncating', () => {
    const redraw = vi.fn()
    const ex = new OpeningExplorer({
      opening: ITALIAN,
      level: 1500,
      cards: [],
      rep: new Map(),
      notes: new Map(),
      treeNodes: [],
      redraw,
      policy: async () => [],
      masters: async () => undefined,
    })

    expect(ex.orientation).toBe('white')
    expect(ex.path).toEqual(ITALIAN.moves)
    expect(ex.node.ply).toBe(5)

    ex.flip()
    expect(ex.orientation).toBe('black')

    // Play 3...Bc5 then go back and branch with 3...Nf6
    expect(ex.move('f8', 'c5')).toBe(true)
    expect(ex.path).toEqual([...ITALIAN.moves, 'f8c5'])
    ex.back()
    expect(ex.path).toEqual(ITALIAN.moves)
    expect(ex.move('g8', 'f6')).toBe(true)
    expect(ex.path).toEqual([...ITALIAN.moves, 'g8f6'])

    // Both variations remain on the parent node
    ex.back()
    expect(ex.node.children.map(c => c.id)).toEqual(['f8c5', 'g8f6'])

    ex.first()
    expect(ex.path).toEqual([])
    ex.forward()
    expect(ex.path).toEqual(['e2e4'])
    ex.last()
    expect(ex.path).toEqual([...ITALIAN.moves, 'f8c5'])
    ex.destroy()
  })

  it('merges Maia and Masters stats and sorts repertoire move first', async () => {
    const startKey = posKey(fenAfter([...ITALIAN.moves, 'f8c5']))
    const rep = new Map([[startKey, 'c2c3']])
    const redraw = vi.fn()

    const ex = new OpeningExplorer({
      opening: ITALIAN,
      level: 1500,
      cards: [],
      rep,
      notes: new Map(),
      treeNodes: [],
      redraw,
      policy: async moves => {
        if (moves.length === 6) {
          return [
            { uci: 'd2d3', p: 0.4 },
            { uci: 'e1g1', p: 0.35 },
            { uci: 'c2c3', p: 0.15 },
          ]
        }
        return []
      },
      masters: async moves => {
        if (moves.length === 6) {
          return { moves: { c2c3: 500, e1h1: 300, d2d3: 200 } }
        }
        return undefined
      },
    })

    ex.playLine(['f8c5'])
    await vi.waitFor(() => expect(ex.candidates.length).toBe(3))

    // c2c3 is the repertoire move so it sorts first despite lower Maia probability
    expect(ex.candidates.map(c => c.uci)).toEqual(['c2c3', 'd2d3', 'e1h1'])
    expect(ex.candidates[0]).toMatchObject({ uci: 'c2c3', san: 'c3', isRep: true, maiaP: 0.15, mastersGames: 500, mastersPct: 0.5 })
    expect(ex.candidates[1]).toMatchObject({ uci: 'd2d3', san: 'd3', isRep: false, maiaP: 0.4, mastersGames: 200, mastersPct: 0.2 })
    expect(ex.candidates[2]).toMatchObject({ uci: 'e1h1', san: 'O-O', isRep: false, maiaP: 0.35, mastersGames: 300, mastersPct: 0.3 })
    ex.destroy()
  })

  it('persists repertoire moves with setRepMove and move notes with saveNote', async () => {
    const redraw = vi.fn()
    const ex = new OpeningExplorer({
      opening: ITALIAN,
      level: 1500,
      cards: [],
      rep: new Map(),
      notes: new Map(),
      treeNodes: [],
      redraw,
      policy: async () => [],
      masters: async () => undefined,
    })

    ex.playLine(['f8c5'])
    const key = posKey(ex.node.fen)

    await ex.setRepMove('c2c3')
    expect(ex.currentRepMove).toBe('c2c3')
    expect((await db.repertoire.get(key))?.uci).toBe('c2c3')

    await ex.saveNote('  Prepare d4 in the center  ')
    expect(ex.currentNote).toBe('Prepare d4 in the center')
    expect((await db.repertoire.get(key))?.note).toBe('Prepare d4 in the center')

    await ex.saveNote('   ')
    expect(ex.currentNote).toBe('')
    ex.destroy()
  })

  it('surfaces deviations and top unlearned gaps and jumps to any line with jumpToMoves', () => {
    const learnedCard = {
      ...makeCard([...ITALIAN.moves, 'f8c5'], { reach: 0.6 }),
      card: { ...createEmptyCard(new Date(0)), state: State.Review, due: new Date(Date.now() + 86_400_000) },
    }
    const devCard = makeCard([...ITALIAN.moves, 'g8f6'], {
      reach: 0.3,
      wrong: true,
      deviation: { gameId: 'lichess:g1', opponent: 'alice', played: 'b1c3', expected: 'd2d3' },
    })
    const gap1 = makeCard([...ITALIAN.moves, 'f8c5', 'c2c3', 'g8f6'], { reach: 0.4 })
    const gap2 = makeCard([...ITALIAN.moves, 'd7d6'], { reach: 0.2 })
    const gap3 = makeCard([...ITALIAN.moves, 'f8e7'], { reach: 0.1 })

    const ex = new OpeningExplorer({
      opening: ITALIAN,
      level: 1500,
      cards: [learnedCard, devCard, gap1, gap2, gap3],
      rep: new Map(),
      notes: new Map(),
      treeNodes: [],
      redraw: vi.fn(),
      policy: async () => [],
      masters: async () => undefined,
    })

    expect(ex.deviations.map(c => c.id)).toEqual([devCard.id])
    expect(ex.topGaps.map(c => c.id)).toEqual([gap1.id, devCard.id, gap2.id])

    ex.jumpToMoves(devCard.moves)
    expect(ex.path).toEqual(devCard.moves)
    expect(ex.currentCard?.id).toBe(devCard.id)
    expect(ex.currentStatus).toBe('Deviated')

    ex.jumpToMoves(learnedCard.moves)
    expect(ex.path).toEqual(learnedCard.moves)
    expect(ex.currentStatus).toBe('Learned')

    ex.jumpToMoves(gap1.moves)
    expect(ex.path).toEqual(gap1.moves)
    expect(ex.currentStatus).toBe('New')
    ex.destroy()
  })
})
