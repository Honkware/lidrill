import { Chess } from 'chessops/chess'
import { makeFen } from 'chessops/fen'
import { parseUci } from 'chessops/util'
import type { Game, Opening, OpeningDeviation, RepMove } from '../db'
import { swings } from '../metrics'
import type { Policy, Reply } from './policy'
import { DEPTH, keyOf, posKey, startsWith } from './repertoire'

// An opening's tree against the people Maia models. From the end of the
// opening's moves, the player's turn follows their repertoire move and the
// opponent's turn takes every reply Maia plays at least THRESHOLD of the
// time, down to the player's DEPTH-th move. A turn without a repertoire
// move gets the recommended one as the tree is walked. Coverage is the
// share of the player's turns in that tree they have learned, each
// weighted by the chance of reaching it.

// Replies under 5% are dropped: one move in twenty is about the rarest a
// player meets often enough to prepare for, and keeping them makes the tree
// several times larger. The replies kept are weighted among themselves.
export const THRESHOLD = 0.05

// A position the player has gone wrong in before counts as twice as likely
// when picking which due cards come first
export const WRONG_BOOST = 2

// A move that cost this much is a mistake here even where the judgment,
// which works on winning chances, lets it pass in an already won position
const BIG_DROP_CP = 200

// A position with the player to move
export interface TreeNode {
  fen: string
  moves: string[] // UCI from the start
  reach: number // chance of reaching it from the end of the opening's moves
  answer?: string // the repertoire move, if there is one
}

export interface Tree {
  nodes: TreeNode[]
  recs: RepMove[] // recommended moves found on this walk, to store
}

export type Recommend = (moves: string[]) => Promise<string>

export const kept = (replies: Reply[]) => replies.filter(r => r.p >= THRESHOLD)

// The opponent is to move and every position the player could reach after
// its reply is past the depth
export const pastDepth = (pos: Chess) => pos.fullmoves + (pos.turn === 'black' ? 1 : 0) > DEPTH

// rep takes the recommended moves too, so a transposition later in the walk
// reuses one. walked hears the share of the tree's reach walked so far each
// time a branch ends, 1 once the walk is done: the first walk asks Maia and
// Stockfish at every turn and takes seconds, and the count of positions
// isn't known until it ends.
// enough, when given, ends the walk early once it returns true: Learn walks
// only as far as it needs for one set instead of waiting for the whole tree.
// Replies are walked most likely first, so the first lines found are the
// main ones.
export async function buildTree(opening: Opening, rep: Map<string, string>, policy: Policy, recommend?: Recommend, walked?: (share: number) => void, enough?: (nodes: TreeNode[]) => boolean): Promise<Tree> {
  const nodes: TreeNode[] = []
  const recs: RepMove[] = []
  const root = Chess.default()
  for (const m of opening.moves) root.play(parseUci(m)!)
  let done = 0
  const end = (reach: number) => {
    done += reach
    walked?.(Math.min(1, done))
  }

  const walk = async (pos: Chess, moves: string[], reach: number): Promise<void> => {
    if (enough?.(nodes)) return
    if (pos.isEnd()) return end(reach)
    if (pos.turn === opening.color) {
      if (pos.fullmoves > DEPTH) return end(reach)
      const key = keyOf(pos)
      let answer = rep.get(key)
      if (!answer && recommend) {
        answer = await recommend(moves)
        rep.set(key, answer)
        recs.push({ fen: key, uci: answer, source: 'rec' })
      }
      nodes.push({ fen: makeFen(pos.toSetup()), moves, reach, answer })
      if (!answer) return end(reach)
      const next = pos.clone()
      next.play(parseUci(answer)!)
      return walk(next, [...moves, answer], reach)
    }
    if (pastDepth(pos)) return end(reach)
    // A position where every move is under the cut (rare: it takes twenty
    // or more moves about equally likely) keeps Maia's favourite
    const all = await policy(moves)
    const replies = (kept(all).length ? kept(all) : all.slice(0, 1)).sort((a, b) => b.p - a.p)
    const total = replies.reduce((s, r) => s + r.p, 0)
    for (const r of replies) {
      const next = pos.clone()
      next.play(parseUci(r.uci)!)
      await walk(next, [...moves, r.uci], (reach * r.p) / total)
    }
  }

  await walk(root, [...opening.moves], 1)
  return { nodes, recs }
}

// learned holds the positions (posKey) the player has learned
export function coverage(nodes: TreeNode[], learned: Set<string>): number {
  const all = nodes.reduce((s, n) => s + n.reach, 0)
  const known = nodes.reduce((s, n) => s + (n.answer && learned.has(posKey(n.fen)) ? n.reach : 0), 0)
  // An opening whose own moves already reach the depth leaves nothing to learn
  return all ? known / all : 1
}

// Positions with a move to learn that the player hasn't learned yet
export const unlearned = (nodes: TreeNode[], learned: Set<string>) => nodes.filter(n => n.answer && !learned.has(posKey(n.fen)))

// Positions in the player's games, inside the tree depth, where their move
// was judged an inaccuracy or worse or lost a lot
export function wentWrong(games: Game[]): Set<string> {
  const out = new Set<string>()
  for (const g of games) {
    const big = new Set(swings(g).filter(s => s.swingCp >= BIG_DROP_CP).map(s => s.ply))
    const pos = Chess.default()
    for (const [i, m] of g.moves.slice(0, 2 * DEPTH).entries()) {
      if (pos.turn === g.color && (m.judg || big.has(i + 1))) out.add(keyOf(pos))
      pos.play(parseUci(m.uci)!)
    }
  }
  return out
}

export interface GameCardInput {
  fen: string
  moves: string[]
  opening: string
  wrong?: boolean
  deviation?: OpeningDeviation
}

function openingEndKey(o: Opening): string | undefined {
  const pos = Chess.default()
  for (const u of o.moves) {
    const m = parseUci(u)
    if (!m || !pos.isLegal(m)) return undefined
    pos.play(m)
  }
  return keyOf(pos)
}

// Cards a game makes in a trained opening it follows (or transposes into via
// the repertoire): the position where the player first left their repertoire,
// and any position with no repertoire move where they went wrong
export function gameCards(game: Game, rep: Map<string, string>, openings: Opening[], wrong: Set<string>): GameCardInput[] {
  const ucis = game.moves.map(m => m.uci)
  const sameColor = openings.filter(x => x.color === game.color)
  const prefixMatch = sameColor.find(x => startsWith(ucis, x.moves))
  const byEndKey = new Map<string, Opening>()
  if (!prefixMatch) {
    for (const x of sameColor) {
      const k = openingEndKey(x)
      if (k && !byEndKey.has(k)) byEndKey.set(k, x)
    }
  }
  let matched = prefixMatch
  let matchedAt = prefixMatch ? prefixMatch.moves.length : -1
  const out: GameCardInput[] = []
  const pos = Chess.default()
  for (const [i, uci] of ucis.slice(0, 2 * DEPTH).entries()) {
    const key = keyOf(pos)
    if (!matched && byEndKey.has(key)) {
      matched = byEndKey.get(key)
      matchedAt = i
    }
    if (pos.turn === game.color) {
      const answer = rep.get(key)
      const fen = makeFen(pos.toSetup())
      if (answer && answer !== uci && (prefixMatch ? i >= prefixMatch.moves.length : i > 0)) {
        const name =
          matched?.name ??
          sameColor.find(x => game.opening && game.opening.toLowerCase().includes(x.name.toLowerCase()))?.name ??
          sameColor[0]?.name ??
          game.opening
        if (name) {
          out.push({
            fen,
            moves: ucis.slice(0, i),
            opening: name,
            wrong: true,
            deviation: {
              gameId: game.id,
              ...(game.opponent !== undefined ? { opponent: game.opponent } : {}),
              played: uci,
              expected: answer,
            },
          })
        }
        break
      }
      if (matched && i >= matchedAt && !answer && wrong.has(key)) {
        out.push({ fen, moves: ucis.slice(0, i), opening: matched.name, wrong: true })
      }
    }
    pos.play(parseUci(uci)!)
  }
  return out
}
