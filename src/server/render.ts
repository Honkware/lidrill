import { Chess } from 'chessops/chess'
import { makeFen, parseFen } from 'chessops/fen'
import { makeSan } from 'chessops/san'
import { parseUci } from 'chessops/util'
import type { Band } from '../db'
import { amount, mateIn, points } from './amount'
import { HABITS } from './habits'
import { MOTIF_KEYS, motifEntry } from './motifLib'
import { cpOf, VALUE, type Packet, type PvMove, type SlotName, type TypedEval } from './packet'
import { normalizeCastleUci, type PonderPriors } from './ponderPriors'

// Turns explanation slots into screen segments with board links.
// Supports both plain-text coach summaries (p3.0) and legacy {ref:id} slots.

export const SLOTS: SlotName[] = ['whatHappened', 'why', 'pattern', 'nextTime']
export const REF = /\{ref:([a-z0-9:-]+)\}|\bNO_THREAT\b/g
const HAS_REF = /\{ref:([a-z0-9:-]+)\}|\bNO_THREAT\b/
export const NO_THREAT_ID = 'c-nothreat'

export interface Slot {
  slot: SlotName
  text: string
  refs: string[]
}

export interface BoardLink {
  from?: string
  to: string
  fen?: string
  after?: string
}

export interface Segment {
  text: string
  ref?: string
  link?: BoardLink
  frame?: 'game'
}

export { amount }

export function evalAmount(e: TypedEval, band: Band): string {
  if (e.type === 'mate') return `a ${mateIn(e.value)}`
  return amount(e.value, band)
}

const POINTS = points

export function materialText(n: number, band: Band): string {
  if (n === 0) return 'level material'
  const exact = band === 'beginner' ? '' : ` (${n > 0 ? '+' : '−'}${Math.abs(n)})`
  return n > 0 ? `an extra ${POINTS(n).replace(/^an? /, '')}${exact}` : `${POINTS(-n)} less${exact}`
}

const CONSEQUENCE = (p: Packet) => {
  const t = p.threat!
  const head = t.line[0]
  if (t.consequence.type === 'mate') return 'which would mate'
  const pieceName = (n: number) => points(n).replace(/^an? /, '')
  if (head?.captured) return `which would win the ${pieceName(t.consequence.material ?? VALUE[head.captured])} on ${head.to}`
  if (t.consequence.type === 'winsMaterial') return `which would win ${points(t.consequence.material ?? 0)}`
  return `which would gain ${amount(t.consequence.swingCp, p.context.band)}`
}

export function movesById(p: Packet): Map<string, PvMove> {
  const out = new Map<string, PvMove>()
  for (const m of p.best.pv) out.set(m.id, m)
  out.set('best', p.best.pv[0])
  for (const f of [p.played, p.tried]) {
    if (!f) continue
    out.set(f.id, f)
    for (const r of f.reply) out.set(r.id, r)
  }
  if (p.threat) {
    for (const m of p.threat.line) out.set(m.id, m)
    out.set('threat', p.threat.line[0])
  }
  return out
}

export function renderRef(id: string, p: Packet): string | undefined {
  const band = p.context.band
  if (id === 'threat' && p.threat) return `${p.threat.san}, ${CONSEQUENCE(p)}`
  const move = movesById(p).get(id)
  if (move) return move.san
  if (id === 'swing' && p.played?.swing) return evalAmount(p.played.swing, band)
  if (id === 'tryswing' && p.tried?.swing) return evalAmount(p.tried.swing, band)
  if (id === 'material') return materialText(p.material.before, band)
  if (id === 'check') return 'the check'
  const hold = p.holding.find(h => h.id === id)
  if (hold) return hold.san
  const alt = p.alternatives.find(a => a.id === id)
  if (alt) return alt.san
  const cert = p.certificates.find(c => c.id === id)
  if (cert) return cert.text
  if (id.startsWith('habit:')) return HABITS.find(h => h.id === id)?.text
  if (id.startsWith('gloss:')) {
    const key = MOTIF_KEYS.find(k => motifEntry(k, band).id === id)
    if (!key) return undefined
    const e = motifEntry(key, band)
    return `${e.gloss} ${e.rule}`
  }
  return undefined
}

export function gameFrameIds(p: Packet): Set<string> {
  const out = new Set<string>()
  if (p.played) {
    out.add('played')
    out.add('swing')
    for (const r of p.played.reply) out.add(r.id)
  }
  if (p.certificates.some(c => c.id === 'c-punish')) out.add('c-punish')
  return out
}

const SQUARE_AT = /\b[a-h][1-8]\b/y
const SAN_LINK = /^(?:[NBRQK]|O-O|.*x|.*[+#=])/
const moveLink = (m: PvMove): BoardLink => ({ from: m.from, to: m.to, fen: m.fenBefore, after: m.fenAfter })

function sanLinks(moves: Map<string, PvMove>): Map<string, BoardLink> {
  const out = new Map<string, BoardLink>()
  const ambiguous = new Set<string>()
  for (const m of moves.values()) {
    if (!SAN_LINK.test(m.san) || ambiguous.has(m.san)) continue
    const prev = out.get(m.san)
    if (prev) {
      if (prev.fen !== m.fenBefore) {
        out.delete(m.san)
        ambiguous.add(m.san)
      }
    } else out.set(m.san, moveLink(m))
  }
  return out
}

const derivedBoardLink = (uci: string, fen: string): { san: string; link: BoardLink } | undefined => {
  const setup = parseFen(fen)
  if (setup.isErr) return undefined
  const pos = Chess.fromSetup(setup.value)
  if (pos.isErr) return undefined
  const normUci = normalizeCastleUci(fen, uci)
  const move = parseUci(normUci)
  if (!move || !pos.value.isLegal(move)) return undefined
  const san = makeSan(pos.value, move)
  pos.value.play(move)
  return {
    san,
    link: {
      from: normUci.slice(0, 2),
      to: normUci.slice(2, 4),
      fen,
      after: makeFen(pos.value.toSetup()),
    },
  }
}

const derivedMove = (id: string, p: Packet): BoardLink | undefined => {
  const m = p.holding.find(h => h.id === id) ?? p.alternatives.find(a => a.id === id)
  if (!m || typeof m.uci !== 'string') return undefined
  return derivedBoardLink(m.uci, p.position.fenBefore)?.link
}

type LinkSlot = BoardLink | 'ambiguous'

interface CandidateMaps {
  puzzleExact: Map<string, LinkSlot>
  puzzleBare: Map<string, LinkSlot>
  gameExact: Map<string, LinkSlot>
  gameBare: Map<string, LinkSlot>
}

function recordCandidate(map: Map<string, LinkSlot>, key: string, link: BoardLink) {
  const prev = map.get(key)
  if (prev === undefined) {
    map.set(key, link)
  } else if (prev !== 'ambiguous' && (prev.fen !== link.fen || prev.after !== link.after)) {
    map.set(key, 'ambiguous')
  }
}

function buildCandidates(p: Packet, ponder?: PonderPriors): CandidateMaps {
  const puzzleExact = new Map<string, LinkSlot>()
  const puzzleBare = new Map<string, LinkSlot>()
  const gameExact = new Map<string, LinkSlot>()
  const gameBare = new Map<string, LinkSlot>()

  const addPuzzle = (san: string, link: BoardLink) => {
    recordCandidate(puzzleExact, san, link)
    recordCandidate(puzzleBare, san.replace(/[+#]$/, ''), link)
  }
  const addGame = (san: string, link: BoardLink) => {
    recordCandidate(gameExact, san, link)
    recordCandidate(gameBare, san.replace(/[+#]$/, ''), link)
  }

  for (const m of p.best.pv) addPuzzle(m.san, moveLink(m))
  if (p.threat) {
    for (const m of p.threat.line) addPuzzle(m.san, moveLink(m))
  }
  if (p.tried) {
    addPuzzle(p.tried.san, moveLink(p.tried))
    for (const r of p.tried.reply) addPuzzle(r.san, moveLink(r))
  }
  if (p.played) {
    addGame(p.played.san, moveLink(p.played))
    for (const r of p.played.reply) addGame(r.san, moveLink(r))
  }

  const fen = p.position.fenBefore
  for (const h of p.holding) {
    if (typeof h.uci !== 'string') continue
    const d = derivedBoardLink(h.uci, fen)
    if (d) addPuzzle(h.san || d.san, d.link)
  }
  for (const a of p.alternatives) {
    if (typeof a.uci !== 'string') continue
    const d = derivedBoardLink(a.uci, fen)
    if (d) addPuzzle(a.san || d.san, d.link)
  }
  if (ponder?.topHuman) {
    const d = derivedBoardLink(ponder.topHuman.uci, fen)
    if (d) addPuzzle(ponder.topHuman.san || d.san, d.link)
  }

  return { puzzleExact, puzzleBare, gameExact, gameBare }
}

function resolveCandidate(tok: string, maps: CandidateMaps, inGameSentence: boolean): { link: BoardLink; isGame: boolean } | undefined {
  const bare = tok.replace(/[+#]$/, '')
  const lookup = (exact: Map<string, LinkSlot>, bareMap: Map<string, LinkSlot>): BoardLink | 'ambiguous' | undefined => {
    const ex = exact.get(tok)
    if (ex !== undefined) return ex
    return bareMap.get(bare)
  }

  if (inGameSentence) {
    const g = lookup(maps.gameExact, maps.gameBare)
    if (g && g !== 'ambiguous') return { link: g, isGame: true }
    if (g === 'ambiguous') return undefined
    const pz = lookup(maps.puzzleExact, maps.puzzleBare)
    if (pz && pz !== 'ambiguous') return { link: pz, isGame: false }
    return undefined
  }

  const pz = lookup(maps.puzzleExact, maps.puzzleBare)
  if (pz && pz !== 'ambiguous') return { link: pz, isGame: false }
  if (pz === 'ambiguous') return undefined
  const g = lookup(maps.gameExact, maps.gameBare)
  if (g && g !== 'ambiguous') return { link: g, isGame: true }
  return undefined
}

const PLAIN_TOKEN =
  /O-O-O[+#]?|O-O[+#]?|[KQRBN][a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?[+#]?|[a-h]x[a-h][1-8](?:=[QRBN])?[+#]?|[a-h][18]=[QRBN][+#]?|[a-h][1-8][a-h][1-8][qrbn]?|[a-h][1-8][+#]?/g
const GAME_SENTENCE = /\b(?:in the game|in your game|the game move|your game move|from the game)\b/i
const SQ_PRE = /(?:^|[\s(,;:])(on|to|from|at|square|squares|file|rank|covers|guards|attacks|defends)\s*$/i
const SQ_COPULA = /\b(?:square|squares|file|rank)\s+(?:is|was)\s*:?\s*$/i
const MOVE_PRE =
  /(?:\.{2,}|\b\d+\.+|(?:^|[\s(,;:])(play|plays|played|playing|move|moves|moved|with|after|then|try|tried|allow|allows|allowing|was|is|best|meets|answer|answers|push|pushes|pushed|against))\s*:?\s*$/i
const POST_MOVE_ACTION =
  /^\s+(?:wins|takes|captures|attacks|forks|pins|skewers|blocks|stops|traps|forces|checks|mates|drives|kicks|chases|holds|saves|works|fails|allows|threatens|opens|gains|loses|drops)\b/i
const PRE_ARTICLE = /\b(?:the|a|an|this|that|your|their)\s*$/i
const SENT_END = /[.!?]\s+/g

function sentenceSpanAt(text: string, idx: number): string {
  SENT_END.lastIndex = 0
  let start = 0
  for (const m of text.matchAll(SENT_END)) {
    const end = m.index + m[0].length
    if (end <= idx) {
      start = end
    } else {
      return text.slice(start, m.index + 1)
    }
  }
  return text.slice(start)
}

function pushSegment(out: Segment[], seg: Segment) {
  const prev = out[out.length - 1]
  if (prev && !prev.link && !prev.ref && !prev.frame && !seg.link && !seg.ref && !seg.frame) {
    prev.text += seg.text
  } else {
    out.push(seg)
  }
}

export function linkPlainText(text: string, p: Packet, ponder?: PonderPriors): Segment[] {
  if (!text) return []
  const maps = buildCandidates(p, ponder)
  const out: Segment[] = []
  let last = 0
  let lastMoveEnd = -1

  PLAIN_TOKEN.lastIndex = 0
  for (const m of text.matchAll(PLAIN_TOKEN)) {
    const tok = m[0]
    const start = m.index
    const end = start + tok.length
    const beforeChar = start > 0 ? text[start - 1] : ''
    const afterChar = end < text.length ? text[end] : ''
    if ((beforeChar && /[A-Za-z0-9]/.test(beforeChar)) || (afterChar && /[A-Za-z0-9+#=]/.test(afterChar))) {
      continue
    }
    // Leave raw 4-5 char UCI strings unlinked as plain text
    if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(tok)) continue

    if (start > last) pushSegment(out, { text: text.slice(last, start) })

    const sent = sentenceSpanAt(text, start)
    const inGameSentence = GAME_SENTENCE.test(sent)
    const squareFen = inGameSentence && p.played ? p.played.fenAfter : p.position.fenBefore
    const isNonBareMove = /^(?:O-O|[KQRBN])|x|=|[+#]$/.test(tok)

    if (isNonBareMove) {
      const resolved = resolveCandidate(tok, maps, inGameSentence)
      if (resolved) {
        pushSegment(out, {
          text: tok,
          link: resolved.link,
          ...(resolved.isGame ? { frame: 'game' as const } : {}),
        })
        lastMoveEnd = end
      } else {
        pushSegment(out, { text: tok })
      }
    } else {
      const prefix = text.slice(0, start)
      const isSqPre = SQ_PRE.test(prefix) || SQ_COPULA.test(prefix)
      const betweenLastMove = lastMoveEnd >= 0 ? text.slice(lastMoveEnd, start) : ''
      const afterMoveConj = lastMoveEnd >= 0 && /^\s*(?:,|or|and|then)\s+$/.test(betweenLastMove)
      const postAction = !PRE_ARTICLE.test(prefix) && POST_MOVE_ACTION.test(text.slice(end))
      const isMovePre = !isSqPre && (MOVE_PRE.test(prefix) || afterMoveConj || postAction)
      const resolved = isMovePre ? resolveCandidate(tok, maps, inGameSentence) : undefined
      if (resolved) {
        pushSegment(out, {
          text: tok,
          link: resolved.link,
          ...(resolved.isGame ? { frame: 'game' as const } : {}),
        })
        lastMoveEnd = end
      } else {
        pushSegment(out, { text: tok, link: { to: tok, fen: squareFen } })
      }
    }
    last = end
  }

  if (last < text.length) pushSegment(out, { text: text.slice(last) })
  return out
}

export function renderSlot(s: Slot, p: Packet, ponder?: PonderPriors): Segment[] {
  if ((s.slot === 'pattern' || s.slot === 'nextTime') && !HAS_REF.test(s.text)) {
    return [{ text: s.text }]
  }
  if (!HAS_REF.test(s.text)) {
    return linkPlainText(s.text, p, ponder)
  }

  const moves = movesById(p)
  const sans = sanLinks(moves)
  const game = gameFrameIds(p)
  const out: Segment[] = []
  let last = 0
  REF.lastIndex = 0
  for (const m of s.text.matchAll(REF)) {
    if (m.index > last) out.push({ text: s.text.slice(last, m.index) })
    const id = m[1] ?? NO_THREAT_ID
    let words = renderRef(id, p) ?? ''
    if (words.endsWith('.') && s.text[m.index + m[0].length] === '.') words = words.slice(0, -1)
    const frame = game.has(id) ? ({ frame: 'game' } as const) : {}
    const move = moves.get(id)
    if (id === 'threat' && p.threat) {
      const t = p.threat.line[0]
      out.push({ text: t.san, ref: id, link: moveLink(t), ...frame })
      out.push({ text: words.slice(t.san.length), ref: id, ...frame })
    } else if (move) out.push({ text: words, ref: id, link: moveLink(move), ...frame })
    else {
      const link = derivedMove(id, p)
      if (link) out.push({ text: words, ref: id, link, ...frame })
      else if (id.startsWith('c-')) out.push(...certLinks(words, id, certPosition(id, p, moves), sans, frame.frame))
      else out.push({ text: words, ref: id, ...frame })
    }
    last = m.index + m[0].length
  }
  if (last < s.text.length) out.push({ text: s.text.slice(last) })
  return out
}

function certPosition(id: string, p: Packet, moves: Map<string, PvMove>): string | undefined {
  const moveId = (p.certificates.find(c => c.id === id)?.payload as { moveId?: string } | undefined)?.moveId
  return moveId ? moves.get(moveId)?.fenAfter : undefined
}

function certLinks(text: string, ref: string, fen: string | undefined, sans: Map<string, BoardLink>, frame?: 'game'): Segment[] {
  const byLength = [...sans.keys()].sort((a, b) => b.length - a.length)
  const out: Segment[] = []
  const tail = () => ({ ref, ...(frame ? { frame } : {}) }) as const
  let last = 0
  let i = 0
  while (i < text.length) {
    let hit: { len: number; link: BoardLink } | undefined
    if (i === 0 || !/[A-Za-z0-9]/.test(text[i - 1])) {
      for (const san of byLength) {
        if (!text.startsWith(san, i)) continue
        const next = text[i + san.length]
        if (next !== undefined && /[A-Za-z0-9+#=]/.test(next)) continue
        hit = { len: san.length, link: sans.get(san)! }
        break
      }
    }
    if (!hit) {
      SQUARE_AT.lastIndex = i
      const sq = SQUARE_AT.exec(text)
      if (sq) hit = { len: sq[0].length, link: { to: sq[0], fen } }
    }
    if (!hit) {
      i++
      continue
    }
    if (i > last) out.push({ text: text.slice(last, i), ...tail() })
    out.push({ text: text.slice(i, i + hit.len), ...tail(), link: hit.link })
    i += hit.len
    last = i
  }
  if (last < text.length) out.push({ text: text.slice(last), ...tail() })
  return out
}

export const plain = (segments: Segment[]) => segments.map(s => s.text).join('')

export function renderText(slots: Slot[], p: Packet, ponder?: PonderPriors): Record<SlotName, string> {
  const out = {} as Record<SlotName, string>
  for (const s of slots) out[s.slot] = plain(renderSlot(s, p, ponder))
  return out
}

export const cp = cpOf
