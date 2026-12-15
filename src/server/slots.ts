import type { Chess } from 'chessops/chess'
import type { Role } from 'chessops/types'
import { makeSquare, parseSquare, parseUci } from 'chessops/util'
import { fromFen, looseList, pieceName } from './facts'
import { pinsOf, type MotifName } from './motifs'
import type { Packet, SetMembership } from './packet'
import { normalizeCastleUci, type PonderPriors } from './ponderPriors'
import { words } from './readability'
import { toneViolations } from './tone'

export interface FrameContext {
  membership: SetMembership
  solvingRef?: string
}

export const MISS_FRAME: FrameContext = { membership: 'miss' }

// NFKC and strip zero-width / bidi characters before lexical checks
export const normalize = (t: string) => t.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')

export const sentencesOf = (t: string) => t.split(/(?<=[.!?])\s+/).filter(s => s.trim())

export interface CoachVerdict {
  ok: boolean
  violations: string[]
  summary?: string
}

export function allowedMovesOf(p: Packet, ponder?: PonderPriors): Set<string> {
  const out = new Set<string>()
  const add = (san: string | undefined) => {
    if (!san) return
    out.add(san)
    out.add(san.replace(/[+#]$/, ''))
  }
  add(p.best.san)
  for (const m of p.best.pv) add(m.san)
  if (p.played) {
    add(p.played.san)
    for (const r of p.played.reply) add(r.san)
  }
  if (p.tried) {
    add(p.tried.san)
    for (const r of p.tried.reply) add(r.san)
  }
  if (p.threat) {
    add(p.threat.san)
    for (const m of p.threat.line) add(m.san)
  }
  for (const h of p.holding) add(h.san)
  for (const a of p.alternatives) add(a.san)
  if (ponder?.topHuman?.san) add(ponder.topHuman.san)
  return out
}

const TOKEN_SCAN =
  /O-O-O[+#]?|O-O[+#]?|[KQRBN][a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?[+#]?|[a-h]x[a-h][1-8](?:=[QRBN])?[+#]?|[a-h][18]=[QRBN][+#]?|[a-h][1-8][a-h][1-8][qrbn]?|[a-h][1-8][+#]?/g

const SQ_CONTEXT = /(?:^|[\s(,;:])(on|to|from|at|square|squares|file|rank|covers|guards|attacks|defends)\s*$/i
const SQ_COPULA = /\b(?:square|squares|file|rank)\s+(?:is|was)\s*:?\s*$/i
const MOVE_VERBS =
  /(?:\.{2,}|\b\d+\.+|(?:^|[\s(,;:])(?:play|plays|played|playing|move|moves|moved|try|tried|trying|with|allows|allow|allowing|meets|meet|answer|answers|push|pushes|pushed|after|then|against|was|best|instead\s+of|rather\s+than))\s*:?\s*$/i
const POST_MOVE_ACTION =
  /^\s+(?:wins|takes|captures|attacks|forks|pins|skewers|blocks|stops|traps|forces|checks|mates|drives|kicks|chases|holds|saves|works|fails|allows|threatens|opens|gains|loses|drops)\b/i
const PRE_ARTICLE = /\b(?:the|a|an|this|that|your|their)\s*$/i

export function extractChessMoves(text: string): { moves: string[]; uciMoves: string[] } {
  const clean = normalize(text)
  const moves: string[] = []
  const uciMoves: string[] = []
  let lastMoveEnd = -1

  TOKEN_SCAN.lastIndex = 0
  for (const m of clean.matchAll(TOKEN_SCAN)) {
    const tok = m[0]
    const start = m.index
    const end = start + tok.length
    const beforeChar = start > 0 ? clean[start - 1] : ''
    const afterChar = end < clean.length ? clean[end] : ''
    if ((beforeChar && /[A-Za-z0-9]/.test(beforeChar)) || (afterChar && /[A-Za-z0-9+#=]/.test(afterChar))) {
      continue
    }

    if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(tok)) {
      uciMoves.push(tok)
      continue
    }

    const isNonBare = /^(?:O-O|[KQRBN])|x|=|[+#]$/.test(tok)
    if (isNonBare) {
      moves.push(tok)
      lastMoveEnd = end
      continue
    }

    const before = clean.slice(0, start)
    if (SQ_CONTEXT.test(before) || SQ_COPULA.test(before)) continue

    const betweenLastMove = lastMoveEnd >= 0 ? clean.slice(lastMoveEnd, start) : ''
    const chainedMove = lastMoveEnd >= 0 && /^\s*(?:,|or|and|then)\s+$/.test(betweenLastMove)
    const after = clean.slice(end)
    const postAction = !PRE_ARTICLE.test(before) && POST_MOVE_ACTION.test(after)
    if (MOVE_VERBS.test(before) || chainedMove || postAction) {
      moves.push(tok)
      lastMoveEnd = end
    }
  }

  return { moves, uciMoves }
}

const ALLOWED_CHARS = /^[\x20-\x7e\r\n\t\u00a0-\u00ff\u2018\u2019\u201c\u201d\u2013\u2026\u2212]*$/
const MARKDOWN_RE = /\*\*|__|`|^\s*#{1,6}\s|^\s*[-*+]\s+|(?:^|\s)\*[^*\n]+\*(?=\s|$|[.,!?;:])/m
const PRAISE_RE = /\b(brilliant|amazing|superb|perfect|great move|excellent move|nicely done|well played)\b/i
const MATE_CLAIM_RE = /\b(check)?mat(e|es|ed|ing)\b/i
const NO_THREAT_CLAIM_RE = /\b(no (?:immediate |forcing )?threat|no forcing reply|nothing threatened|not threatening anything)\b/i
const BEST_FRAME_FORBIDDEN = /\b(best was|cost you|costs you|your move fails|you missed|you hung|gave away)\b/i
const SET_FRAME_FORBIDDEN = /\b(cost you|costs you|costs a|your move fails|blundered|not the move|missed the win)\b/i

function mentionsMoveToken(summary: string, san: string): boolean {
  const bare = san.replace(/[+#]$/, '')
  for (const target of [san, bare]) {
    const esc = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9+#=])`)
    if (re.test(summary)) return true
  }
  return false
}

const PIECE_ON_SQ_RE =
  /(?:(?:the|a|an|white(?:'s)?|black(?:'s)?|your|their|opponent(?:'s)?)\s+(pawn|knight|bishop|rook|queen|king)\s+(?:on|at)\s+([a-h][1-8])|\b(pawn|knight|bishop|rook|queen|king)\s+on\s+([a-h][1-8]))\b/gi
const CAPTURE_CLAIM_RE =
  /\b(wins?|winning|won|captures?|capturing|takes?|taking|loses?|losing|lost|drops?|dropping|hangs?|hanging)\s+(?:the|a|an|your|their|white(?:'s)?|black(?:'s)?)\s+(knight|bishop|rook|queen)\b/gi
const NEGATED_PREFIX_RE = /\b(?:without|avoid(?:s|ed|ing)?|not|never|no|instead\s+of|saves?|saved|saving|protects?|protected|protecting|keeps?|kept|keeping)\s*$/i

const MOTIF_PATTERNS: [MotifName, RegExp][] = [
  ['skewer', /\bskewer(?:s|ed|ing)?\b/i],
  ['smothered mate', /\bsmothered\s+mate\b/i],
  ['back-rank mate', /\bback[- ]rank\s+mate\b/i],
  ['discovered attack', /\bdiscovered\s+(?:attack|check)\b/i],
  ['double check', /\bdouble\s+check\b/i],
  ['fork', /\bfork(?:s|ed|ing)?\b/i],
  ['pin', /\b(?:a\s+pin|pins\s+the|pinned\s+to|pinned\s+(?:pawn|knight|bishop|rook|queen))\b/i],
]

function packetPositions(p: Packet, ponder?: PonderPriors): { initial?: Chess; all: Chess[] } {
  const seen = new Set<string>()
  const all: Chess[] = []
  const addFen = (fen: string | undefined) => {
    if (!fen || seen.has(fen)) return
    seen.add(fen)
    const pos = fromFen(fen)
    if (pos) all.push(pos)
  }
  const initial = fromFen(p.position.fenBefore)
  if (initial) {
    seen.add(p.position.fenBefore)
    all.push(initial)
  }
  const addLine = (moves?: Packet['best']['pv']) => {
    if (!moves) return
    for (const m of moves) {
      addFen(m.fenBefore)
      addFen(m.fenAfter)
    }
  }
  addLine(p.best.pv)
  if (p.played) {
    addFen(p.played.fenBefore)
    addFen(p.played.fenAfter)
    addLine(p.played.reply)
  }
  if (p.tried) {
    addFen(p.tried.fenBefore)
    addFen(p.tried.fenAfter)
    addLine(p.tried.reply)
  }
  if (p.threat) addLine(p.threat.line)
  if (initial) {
    const extraUcis = [
      ...p.alternatives.map(a => a.uci),
      ...p.holding.map(h => h.uci),
      ...(ponder?.topHuman ? [ponder.topHuman.uci] : []),
    ]
    for (const raw of extraUcis) {
      const move = parseUci(normalizeCastleUci(p.position.fenBefore, raw))
      if (!move || !initial.isLegal(move)) continue
      const next = initial.clone()
      next.play(move)
      all.push(next)
    }
  }
  return { initial, all }
}

function pieceSquareViolations(summary: string, initial: Chess | undefined, positions: Chess[]): string[] {
  if (!positions.length) return []
  const rolesBySq = new Map<string, Set<Role>>()
  for (const pos of positions) {
    for (const [sq, piece] of pos.board) {
      const name = makeSquare(sq)
      let set = rolesBySq.get(name)
      if (!set) {
        set = new Set<Role>()
        rolesBySq.set(name, set)
      }
      set.add(piece.role)
    }
  }
  const out: string[] = []
  const checked = new Set<string>()
  PIECE_ON_SQ_RE.lastIndex = 0
  for (const m of summary.matchAll(PIECE_ON_SQ_RE)) {
    const role = (m[1] ?? m[3])?.toLowerCase() as Role | undefined
    const sq = (m[2] ?? m[4])?.toLowerCase()
    if (!role || !sq) continue
    const key = `${role}@${sq}`
    if (checked.has(key)) continue
    checked.add(key)
    if (rolesBySq.get(sq)?.has(role)) continue
    const sqIdx = parseSquare(sq)
    const initPiece = initial && sqIdx !== undefined ? initial.board.get(sqIdx) : undefined
    out.push(
      `wrong piece on ${sq}: claimed ${role}, but ${sq} ${initPiece ? `holds a ${initPiece.color} ${pieceName(initPiece.role)}` : 'is empty'} initially`,
    )
  }
  return out
}

function captureClaimViolations(summary: string, p: Packet, initial?: Chess): string[] {
  const grounded = new Set<Role>()
  const actualCaptures: string[] = []
  const seenCap = new Set<string>()
  const addLine = (moves?: Packet['best']['pv']) => {
    if (!moves) return
    for (const m of moves) {
      if (!m.captured) continue
      grounded.add(m.captured)
      const label = `${pieceName(m.captured)} on ${m.to}`
      if (!seenCap.has(label)) {
        seenCap.add(label)
        actualCaptures.push(label)
      }
    }
  }
  addLine(p.best.pv)
  if (p.played) {
    if (p.played.captured) grounded.add(p.played.captured)
    addLine(p.played.reply)
  }
  if (p.tried) {
    if (p.tried.captured) grounded.add(p.tried.captured)
    addLine(p.tried.reply)
  }
  if (p.threat) addLine(p.threat.line)
  for (const c of p.certificates) {
    if (c.type !== 'tactical') continue
    for (const role of ['knight', 'bishop', 'rook', 'queen'] as const) {
      if (new RegExp(`\\b${role}\\b`, 'i').test(c.text)) grounded.add(role)
    }
  }
  const addLoose = (pos: Chess | undefined) => {
    if (!pos) return
    for (const l of [...looseList(pos, 'white'), ...looseList(pos, 'black')]) grounded.add(l.role)
  }
  addLoose(initial)
  addLoose(fromFen(p.best.pv[0]?.fenAfter ?? ''))
  if (p.played) addLoose(fromFen(p.played.fenAfter))
  if (p.tried) addLoose(fromFen(p.tried.fenAfter))

  const out: string[] = []
  CAPTURE_CLAIM_RE.lastIndex = 0
  for (const m of summary.matchAll(CAPTURE_CLAIM_RE)) {
    const role = m[2]?.toLowerCase() as Role | undefined
    if (!role || grounded.has(role)) continue
    const prefix = summary.slice(Math.max(0, m.index - 24), m.index)
    if (NEGATED_PREFIX_RE.test(prefix)) continue
    out.push(
      `ungrounded piece-win claim: "${m[0]}" (actual captures: ${actualCaptures.length ? actualCaptures.join(', ') : 'none'})`,
    )
  }
  return out
}

function motifClaimViolations(summary: string, p: Packet, initial: Chess | undefined, positions: Chess[]): string[] {
  const certified = new Set<MotifName>()
  for (const c of p.certificates) {
    if (c.motif) certified.add(c.motif)
  }
  const hasAnyPin = () => {
    if (certified.has('pin')) return true
    const check = [initial, ...positions.slice(0, 6)].filter((x): x is Chess => !!x)
    return check.some(pos => pinsOf(pos, 'white').length > 0 || pinsOf(pos, 'black').length > 0)
  }
  const out: string[] = []
  for (const [name, re] of MOTIF_PATTERNS) {
    if (!re.test(summary)) continue
    if (certified.has(name)) continue
    if (name === 'pin' && hasAnyPin()) continue
    out.push(`ungrounded motif claim: "${name}" is not present in this position`)
  }
  return out
}

export function validateCoachSummary(
  raw: unknown,
  p: Packet,
  frame: FrameContext = MISS_FRAME,
  ponder?: PonderPriors,
): CoachVerdict {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, violations: ['output must be {"summary": "..."} and nothing else'] }
  }
  const keys = Object.keys(raw)
  if (keys.length !== 1 || keys[0] !== 'summary' || typeof (raw as { summary?: unknown }).summary !== 'string') {
    return { ok: false, violations: ['output must be {"summary": "..."} and nothing else'] }
  }

  const summary = normalize((raw as { summary: string }).summary).trim()
  const v: string[] = []

  if (!summary) v.push('summary is empty')
  if (/\u2014/.test(summary)) v.push('contains em dash')
  if (/[\u2654-\u265f]/.test(summary)) v.push('contains chess figurine')
  if (MARKDOWN_RE.test(summary)) v.push('contains markdown formatting')
  if (!ALLOWED_CHARS.test(summary)) v.push('contains disallowed characters')
  if (/\?/.test(summary)) v.push('contains a question')

  const wc = words(summary).length
  if (wc < 6 || wc > 95) v.push(`summary must be 6-95 words (got ${wc})`)

  if (PRAISE_RE.test(summary)) v.push(`contains praise: "${summary.match(PRAISE_RE)![0]}"`)
  for (const t of toneViolations(summary, p.context.band)) v.push(`tone: ${t}`)

  const { moves, uciMoves } = extractChessMoves(summary)
  if (uciMoves.length) v.push(`contains raw UCI move: ${uciMoves.join(', ')}`)

  const allowed = allowedMovesOf(p, ponder)
  for (const mv of moves) {
    const bare = mv.replace(/[+#]$/, '')
    if (!allowed.has(mv) && !allowed.has(bare)) {
      v.push(`ungrounded move: ${mv}`)
    }
  }

  const anyMate =
    p.certificates.some(c => c.type === 'mate') ||
    p.threat?.consequence.type === 'mate' ||
    [p.played, p.tried].some(f => f?.reply.some(r => r.mate))
  if (!anyMate && (MATE_CLAIM_RE.test(summary) || moves.some(m => m.endsWith('#')))) {
    v.push('mate claimed when no mate is certified')
  }
  if (p.threatStatus === 'certified' && NO_THREAT_CLAIM_RE.test(summary)) {
    v.push('claims no threat when a certified opponent threat exists')
  }

  const { initial, all: positions } = packetPositions(p, ponder)
  v.push(...pieceSquareViolations(summary, initial, positions))
  v.push(...captureClaimViolations(summary, p, initial))
  v.push(...motifClaimViolations(summary, p, initial, positions))

  if (frame.membership === 'best' && BEST_FRAME_FORBIDDEN.test(summary)) {
    v.push(`best frame violation: "${summary.match(BEST_FRAME_FORBIDDEN)![0]}"`)
  } else if (frame.membership === 'set' && SET_FRAME_FORBIDDEN.test(summary)) {
    v.push(`also-good frame violation: "${summary.match(SET_FRAME_FORBIDDEN)![0]}"`)
  } else if (frame.membership === 'miss') {
    const candidates = p.holding.length > 1 ? p.holding.map(h => h.san) : [p.best.san]
    const mentioned = candidates.some(san => mentionsMoveToken(summary, san) || moves.some(m => m === san || m === san.replace(/[+#]$/, '')))
    if (!mentioned) v.push(`miss frame must mention ${candidates.join(' or ')}`)
  }

  return {
    ok: v.length === 0,
    violations: [...new Set(v)],
    ...(v.length === 0 ? { summary } : {}),
  }
}

const MOTIF_LABELS: Record<MotifName, string> = {
  fork: 'Fork',
  pin: 'Pin',
  skewer: 'Skewer',
  'discovered attack': 'Discovered attack',
  'removing the defender': 'Removing the defender',
  'trapped piece': 'Trapped piece',
  'back-rank mate': 'Back-rank mate',
  'smothered mate': 'Smothered mate',
  'double check': 'Double check',
  'hanging piece': 'Hanging piece',
  promotion: 'Promotion',
}

export function motifLabelOf(p: Packet): string | undefined {
  if (p.didactic.motifCert && p.didactic.motif !== 'none') {
    return MOTIF_LABELS[p.didactic.motif as MotifName]
  }
  if (p.best.mateIn !== null) {
    return `Mate in ${Math.abs(p.best.mateIn)}`
  }
  return undefined
}
