import { amount } from './amount'
import { fromFen, looseList, pieceList, pieceName } from './facts'
import { buildCoachSlots, templateFloor } from './floor'
import { deltaText, solvingRefOf, type Packet, type SetMembership } from './packet'
import type { PonderPriors } from './ponderPriors'
import type { Slot } from './render'
import { MISS_FRAME, validateCoachSummary, type FrameContext } from './slots'
import { costWords } from './surface'

export interface LlmCall {
  pass: 'draft' | 'repair'
  model: string
  temperature: number
  maxTokens: number
  system: string
  user: string
  schema: Record<string, unknown>
  routing?: { usdPerMTokIn: number; usdPerMTokOut: number }
}

export interface LlmResult {
  json?: unknown
  cost: number
  model?: string
}

export type Caller = (call: LlmCall) => Promise<LlmResult>

export const MODELS = {
  draft: { model: 'google/gemini-3.8-flash', temperature: 0.3, maxTokens: 450, usdPerMTokIn: 0.75, usdPerMTokOut: 3.75 },
  smooth: { model: 'google/gemini-3.8-flash', temperature: 0.3, maxTokens: 450, usdPerMTokIn: 0.75, usdPerMTokOut: 3.75 },
} as const

export const BUDGET_USD = 0.05
export const MAX_CALLS = 3

export interface NarrateOptions {
  fast?: boolean
  ponder?: PonderPriors
}

export const SYSTEM_V3 = [
  'You are a concise, observant chess coach explaining one puzzle position to an improving player.',
  'Write 2 to 3 short plain-English sentences (6 to 95 words total) as {"summary": "..."}.',
  'Adapt your vocabulary to band: beginner uses everyday piece names and concrete threats with no jargon; club uses clear tactical and positional reasons; advanced uses crisp calculation and forcing alternatives.',
  'Respect the solve frame: in miss, explain concretely why the tried or game move failed (or if tried.label is "good", note that it is playable while the puzzle asks for best.san) and state the best move (or holding move) and why it works; in best, affirm the found move without praise words and explain why it works (never say "best was", "cost you", "you missed", "you hung", or "gave away"); in set, confirm the solving move works while noting the engine top choice (never say "cost you", "your move fails", "blundered", or "missed the win").',
  'Use only the concrete facts given in position.pieces, hangingBefore, tacticalEffect, leftHanging, steps, captures, motifs, threat, features, and eval verdicts.',
  'Only name a piece on a square if it actually stands there in position.pieces, steps, motifs, or threat. Only claim a move wins or loses a piece type if that piece appears in captures, hangingBefore, tacticalEffect, leftHanging, threat, or motifs.',
  'Only name a tactical motif (fork, pin, skewer, discovered attack, double check, back-rank mate, smothered mate, trapped piece) if it appears in motifs.',
  'If engineNote is present, explain the stored puzzle line neutrally without claiming it is the only winning move.',
  'When ponder data is present and shows a clear human decoy or rating gap between userElo and masterElo, you may briefly weave in that human insight.',
  'Cite only moves present in the provided lines using standard algebraic notation (such as Nc7+, O-O, exd5). Never write raw UCI coordinates like d5c7.',
  'Only mention checkmate or mate if canSayMate is true.',
  'Never use {ref:id} tokens, markdown formatting, emojis, chess figurines, em dashes, praise labels (brilliant, amazing, superb, perfect, great move, excellent move, nicely done, well played), sarcasm, or rhetorical questions.',
  'Return JSON only matching {"summary": "..."}.',
].join('\n')

export const COACH_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
  },
  required: ['summary'],
  additionalProperties: false,
}

const hasAnyMate = (p: Packet): boolean =>
  p.certificates.some(c => c.type === 'mate') ||
  p.threat?.consequence.type === 'mate' ||
  [p.played, p.tried].some(f => f?.reply.some(r => r.mate))

function describeMoves(moves: Packet['best']['pv']): string[] {
  return moves.map(m => {
    const actor = m.side === 'w' ? 'White' : 'Black'
    const notes: string[] = []
    if (m.captured) notes.push(`captures ${pieceName(m.captured)} on ${m.to}`)
    if (m.mate) notes.push('checkmate')
    else if (m.givesCheck) notes.push('check')
    return notes.length ? `${actor}: ${m.san} (${notes.join(', ')})` : `${actor}: ${m.san}`
  })
}

function capturesOf(moves: Packet['best']['pv']): string[] {
  const out: string[] = []
  for (const m of moves) {
    if (m.captured) out.push(`${pieceName(m.captured)} on ${m.to}`)
  }
  return out
}

function threatConsequenceText(p: Packet): string {
  const t = p.threat!
  const head = t.line[0]
  if (t.consequence.type === 'mate') return 'threatens mate'
  if (head?.captured) return `wins the ${pieceName(head.captured)} on ${head.to}`
  if (t.consequence.type === 'winsMaterial') return 'wins material'
  return `gains ${amount(t.consequence.swingCp, p.context.band)}`
}

export function coachContext(p: Packet, frame: FrameContext = MISS_FRAME, ponder?: PonderPriors) {
  const anyMate = hasAnyMate(p)
  const solvingMove =
    frame.solvingRef === 'best'
      ? p.best.san
      : frame.solvingRef
        ? (p.alternatives.find(a => a.id === frame.solvingRef)?.san ?? p.holding.find(h => h.id === frame.solvingRef)?.san ?? null)
        : null

  const moveCost = (swing: NonNullable<Packet['played']>['swing']) => {
    if (!swing) return null
    if (swing.type === 'mate') return anyMate ? `mate in ${Math.abs(swing.value)}` : 'a winning advantage'
    return costWords(Math.abs(swing.value)) ?? amount(swing.value, p.context.band)
  }

  const engineDisagrees = p.meta.certification.refusals.includes('engine best move is not the puzzle answer')
  const showPlayed = frame.membership === 'miss' && !!p.played

  const playerColor = p.position.playerColor
  const oppColor = playerColor === 'white' ? 'black' : 'white'
  const beforePos = fromFen(p.position.fenBefore)
  const loosePlayerBefore = beforePos ? looseList(beforePos, playerColor) : []
  const looseOppBefore = beforePos ? looseList(beforePos, oppColor) : []
  const afterBestPos = fromFen(p.best.pv[0]?.fenAfter ?? '')
  const loosePlayerAfterBest = afterBestPos ? looseList(afterBestPos, playerColor) : []
  const looseOppAfterBest = afterBestPos ? looseList(afterBestPos, oppColor) : []
  const savedByBest = loosePlayerBefore
    .filter(b => !loosePlayerAfterBest.some(a => a.square === b.square && a.role === b.role))
    .map(l => `saves the ${pieceName(l.role)} on ${l.square}`)
  const newlyLooseOpp = looseOppAfterBest
    .filter(a => !looseOppBefore.some(b => b.square === a.square && b.role === a.role))
    .map(l => l.text)
  const tacticalEffect = [...savedByBest, ...newlyLooseOpp]

  const leftHangingAfter = (fenAfter: string) => {
    const afterPos = fromFen(fenAfter)
    if (!afterPos) return []
    return looseList(afterPos, playerColor)
      .filter(a => !loosePlayerBefore.some(b => b.square === a.square && b.role === a.role))
      .map(l => l.text)
  }

  return {
    band: p.context.band,
    frame: frame.membership,
    solvingMove,
    canSayMate: anyMate,
    ...(engineDisagrees ? { engineNote: 'Stockfish prefers another move at this depth; explain the stored puzzle line neutrally without claiming it is uniquely best.' } : {}),
    position: {
      side: playerColor,
      opponent: oppColor,
      moveNumber: p.position.moveNumber,
      phase: p.position.phase,
      inCheck: p.position.check.before,
      evalBefore: p.eval.verdict.before,
      ...(beforePos ? { pieces: pieceList(beforePos) } : {}),
      ...(loosePlayerBefore.length || looseOppBefore.length
        ? {
            hangingBefore: {
              player: loosePlayerBefore.map(l => l.text),
              opponent: looseOppBefore.map(l => l.text),
            },
          }
        : {}),
      ...(p.context.opening ? { opening: p.context.opening } : {}),
      ...(p.position.drawRule ? { drawRule: p.position.drawRule } : {}),
    },
    played: showPlayed
      ? {
          san: p.played!.san,
          label: p.played!.label,
          evalVerdictBefore: p.eval.verdict.before,
          evalVerdictAfter: p.eval.verdict.afterPlayed ?? null,
          costWords: moveCost(p.played!.swing),
          mate: p.played!.reply.some(r => r.mate),
          refutationLine: p.played!.reply.slice(0, 5).map(r => r.san),
          steps: describeMoves([p.played!, ...p.played!.reply.slice(0, 4)]),
          captures: capturesOf(p.played!.reply.slice(0, 4)),
          leftHanging: leftHangingAfter(p.played!.fenAfter),
        }
      : null,
    tried: p.tried
      ? {
          san: p.tried.san,
          label: p.tried.label,
          costWords: moveCost(p.tried.swing),
          mate: p.tried.reply.some(r => r.mate),
          refutationLine: p.tried.reply.slice(0, 5).map(r => r.san),
          steps: describeMoves([p.tried, ...p.tried.reply.slice(0, 4)]),
          captures: capturesOf(p.tried.reply.slice(0, 4)),
          leftHanging: leftHangingAfter(p.tried.fenAfter),
        }
      : null,
    best: {
      san: p.best.san,
      isMate: anyMate && p.best.mateIn !== null,
      mateIn: anyMate ? p.best.mateIn : null,
      unique: p.best.unique,
      forcingGapWords: p.best.uniquenessGapCp !== null ? amount(p.best.uniquenessGapCp, p.context.band) : null,
      materialGainAfterLine: p.best.materialAfterPv,
      line: p.best.pv.slice(0, 5).map(m => m.san),
      steps: describeMoves(p.best.pv.slice(0, 5)),
      captures: capturesOf(p.best.pv.slice(0, 5)),
      ...(tacticalEffect.length ? { tacticalEffect } : {}),
    },
    holding: p.holding.map(h => h.san),
    alternatives: p.alternatives.map(a => ({
      san: a.san,
      verdict: a.verdict,
      gapWords: a.eval.type === 'mate' && anyMate ? `mate in ${Math.abs(a.eval.value)}` : amount(a.gapCp, p.context.band),
      accepted: p.acceptanceSet.includes(a.uci),
    })),
    threat:
      p.threatStatus === 'certified' && p.threat
        ? {
            san: p.threat.san,
            consequence: threatConsequenceText(p),
            stoppedByBest: p.certificates.some(c => c.id === 'c-stops'),
            steps: describeMoves(p.threat.line.slice(0, 4)),
          }
        : null,
    motifs: p.certificates
      .filter(c => c.type !== 'acceptance')
      .map(c => ({
        id: c.id,
        type: c.type,
        motif: c.motif ?? null,
        text: c.id === 'c-draw' && !anyMate ? c.text.replace(/checkmate/gi, 'force a win') : c.text,
      })),
    features: (p.features?.deltas ?? []).slice(0, 3).map(d => deltaText(d)),
    ponder: ponder
      ? {
          userElo: ponder.userElo,
          masterElo: ponder.masterElo,
          bestPct: Math.round(ponder.bestP * 100),
          bestMasterPct: Math.round(ponder.bestMasterP * 100),
          ...(ponder.playedP !== undefined ? { playedPct: Math.round(ponder.playedP * 100) } : {}),
          ...(ponder.triedP !== undefined ? { triedPct: Math.round(ponder.triedP * 100) } : {}),
          ...(ponder.topHuman ? { topHuman: { san: ponder.topHuman.san, pct: Math.round(ponder.topHuman.p * 100) } } : {}),
        }
      : null,
  }
}

export interface Narration {
  slots: Slot[]
  source: 'model' | 'floor'
  reason?: string
  calls: number
  cost: number
  models: string[]
  frame: FrameContext['membership']
  path: 'one-pass' | 'repair' | 'floor'
  summary?: string
  draftLints?: string[]
}

export interface SolveInput {
  move?: string
  membership: SetMembership
}

function narrateRefusal(p: Packet): string | undefined {
  if (!p.best?.san || !p.best.pv.length) {
    return 'packet has no best move line'
  }
  return undefined
}

export function canNarrate(p: Packet): boolean {
  return narrateRefusal(p) === undefined
}

export async function narrate(
  p: Packet,
  call: Caller,
  solve: SolveInput = { membership: 'miss' },
  opts: NarrateOptions = {},
): Promise<Narration> {
  let calls = 0
  let cost = 0
  const models: string[] = []
  const frame: FrameContext = { membership: solve.membership, solvingRef: solvingRefOf(solve.move, p) }
  const floor = (reason: string): Narration => ({
    slots: templateFloor(p, frame, opts.ponder),
    source: 'floor',
    reason,
    calls,
    cost,
    models,
    frame: frame.membership,
    path: 'floor',
  })

  const refusal = narrateRefusal(p)
  if (refusal) return floor(refusal)

  const ctx = JSON.stringify(coachContext(p, frame, opts.ponder))

  const ask = async (pass: LlmCall['pass'], user: string): Promise<unknown> => {
    const m = MODELS.draft
    const worst = ((SYSTEM_V3.length + user.length) / 3) * (m.usdPerMTokIn / 1e6) + m.maxTokens * (m.usdPerMTokOut / 1e6)
    if (calls >= MAX_CALLS || cost + worst > BUDGET_USD) return undefined
    calls++
    try {
      const r = await call({
        pass,
        model: m.model,
        temperature: m.temperature,
        maxTokens: m.maxTokens,
        system: SYSTEM_V3,
        user,
        schema: COACH_SCHEMA,
      })
      cost += r.cost
      if (r.model) models.push(r.model)
      return r.json
    } catch {
      // Fail closed on network/caller errors and fall back to repair or deterministic floor
      return undefined
    }
  }

  const draft = await ask('draft', `Position context:\n${ctx}\n\nWrite the coaching summary JSON.`)
  const firstVerdict = validateCoachSummary(draft, p, frame, opts.ponder)
  if (firstVerdict.ok) {
    return {
      slots: buildCoachSlots(firstVerdict.summary!, p),
      source: 'model',
      calls,
      cost,
      models,
      frame: frame.membership,
      path: 'one-pass',
      summary: firstVerdict.summary,
      draftLints: [],
    }
  }

  if (opts.fast) {
    return {
      ...floor(`draft failed: ${firstVerdict.violations.slice(0, 3).join('; ')}`),
      draftLints: firstVerdict.violations,
    }
  }

  let lastDraft = draft
  let lastVerdict = firstVerdict
  for (let attempt = 1; attempt <= 2; attempt++) {
    const repairPrompt = [
      `Position context:\n${ctx}`,
      `Your previous draft:\n${JSON.stringify(lastDraft ?? null)}`,
      `Fix every listed violation and return {"summary": "..."}:\n- ${lastVerdict.violations.slice(0, 20).join('\n- ')}`,
    ].join('\n\n')

    const prevCalls = calls
    const repaired = await ask('repair', repairPrompt)
    if (repaired === undefined && calls === prevCalls) break
    const repairVerdict = validateCoachSummary(repaired, p, frame, opts.ponder)
    if (repairVerdict.ok) {
      return {
        slots: buildCoachSlots(repairVerdict.summary!, p),
        source: 'model',
        calls,
        cost,
        models,
        frame: frame.membership,
        path: 'repair',
        summary: repairVerdict.summary,
        draftLints: firstVerdict.violations,
      }
    }
    lastDraft = repaired
    lastVerdict = repairVerdict
  }

  return {
    ...floor(`repair failed: ${lastVerdict.violations.slice(0, 3).join('; ')}`),
    draftLints: lastVerdict.violations,
  }
}
