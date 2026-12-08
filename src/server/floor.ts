import type { Band } from '../db'
import { amount } from './amount'
import { pieceName } from './facts'
import { HABITS } from './habits'
import { deltaText, type Packet, type TypedEval } from './packet'
import type { PonderPriors } from './ponderPriors'
import { words } from './readability'
import type { Slot } from './render'
import { MISS_FRAME, motifLabelOf, type FrameContext } from './slots'

export function buildCoachSlots(summary: string, p: Packet): Slot[] {
  const out: Slot[] = [{ slot: 'why', text: summary, refs: [] }]
  const motif = motifLabelOf(p)
  if (motif) out.push({ slot: 'pattern', text: motif, refs: [] })

  const habit = HABITS.find(h => h.id === p.didactic.habitSlotId)
  if (habit) {
    const concepts = p.concepts.map(c => c.tag)
    const mechanismMatches = !habit.when || habit.when.some(m => concepts.includes(m))
    const threatMatches = !habit.threat || p.threatStatus === 'certified'
    if (mechanismMatches && threatMatches) {
      out.push({ slot: 'nextTime', text: habit.text, refs: [] })
    }
  }
  return out
}

const hasAnyMate = (p: Packet): boolean =>
  p.certificates.some(c => c.type === 'mate') ||
  p.threat?.consequence.type === 'mate' ||
  [p.played, p.tried].some(f => f?.reply.some(r => r.mate))

function costPhrase(swing: TypedEval, band: Band, anyMate: boolean): string {
  if (swing.type === 'mate') {
    return anyMate ? `mate in ${Math.abs(swing.value)}` : 'a winning advantage'
  }
  const text = amount(swing.value, band)
  return text.startsWith('more than ') ? text : `about ${text}`
}

function threatConsequencePhrase(p: Packet): string {
  const t = p.threat!
  const head = t.line[0]
  if (t.consequence.type === 'mate') return 'which threatened mate'
  if (head?.captured) return `which threatened to win the ${pieceName(head.captured)} on ${head.to}`
  if (t.consequence.type === 'winsMaterial') return 'which threatened to win material'
  return 'which threatened a decisive advantage'
}

const capitalize = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s)

export function templateFloor(
  p: Packet,
  frame: FrameContext = MISS_FRAME,
  _ponder?: PonderPriors,
): Slot[] {
  const band = p.context.band
  const anyMate = hasAnyMate(p)
  const mateCert = p.certificates.find(c => c.id === 'c-mate' && c.subject === 'best')
  const netCert = p.certificates.find(c => c.id === 'c-mate-net')
  const motifCert = p.certificates.find(c => c.id === 'c-motif')
  const stopsThreat = p.certificates.some(c => c.id === 'c-stops')
  const forced = p.best.unique && p.certificates.some(c => c.id === 'c-forced')

  const drawSentence = (rule: NonNullable<Packet['position']['drawRule']>): string => {
    if (rule === 'dead-draw') {
      return `Neither side has enough material left to force a win, and ${p.best.san} keeps the draw.`
    }
    if (rule === 'claimable') {
      return `A draw can be claimed here by repetition or the fifty-move rule, and ${p.best.san} keeps the balance.`
    }
    return `The game is drawn by rule here, and ${p.best.san} maintains it.`
  }

  const bestReasonClause = (prefixBest: boolean): string => {
    if (mateCert && p.best.mateIn !== null) {
      if (p.best.mateIn === 1) {
        if (netCert) {
          const full = prefixBest ? `Best was ${p.best.san}: ${netCert.text}.` : `${netCert.text}.`
          if (words(full).length <= 75) return full
        }
        return prefixBest ? `Best was ${p.best.san}, which gives checkmate on the spot.` : `${p.best.san} gives checkmate on the spot.`
      }
      const follow = p.best.pv.slice(1, 4).map(m => m.san)
      const tail = follow.length ? ` after ${follow.join(', ')}` : ''
      return prefixBest
        ? `Best was ${p.best.san}, forcing mate in at most ${p.best.mateIn}${tail}.`
        : `It forces mate in at most ${p.best.mateIn}${tail}.`
    }

    if (stopsThreat && p.threat) {
      const cons = threatConsequencePhrase(p)
      return prefixBest
        ? `Best was ${p.best.san}, stopping ${p.threat.san}, ${cons}.`
        : `It stops ${p.threat.san}, ${cons}.`
    }

    if (motifCert) {
      return prefixBest ? `Best was ${p.best.san}: ${motifCert.text}.` : `${capitalize(motifCert.text)}.`
    }

    if (p.threatStatus === 'certified' && p.threat) {
      const cons = threatConsequencePhrase(p)
      return prefixBest
        ? `They threatened ${p.threat.san}, ${cons}, so best was ${p.best.san}.`
        : `It meets their threat of ${p.threat.san}, ${cons}.`
    }

    if (p.features?.deltas?.length) {
      const dt = deltaText(p.features.deltas[0]!)
      return prefixBest ? `Best was ${p.best.san}: ${dt}.` : `${capitalize(dt)}.`
    }

    if (forced) {
      return prefixBest
        ? `Best was ${p.best.san}, the only move that keeps the advantage.`
        : 'It is the only move that keeps the advantage.'
    }

    if (p.best.pv.length > 1) {
      const line = p.best.pv.slice(1, 4).map(m => m.san).join(', ')
      return prefixBest
        ? `Best was ${p.best.san}, continuing ${line}.`
        : `Play continues ${line}.`
    }

    return prefixBest
      ? `Best was ${p.best.san}.`
      : p.holding.length > 1
        ? 'It holds the position cleanly.'
        : 'It keeps the strongest continuation.'
  }

  let s1: string
  let s2: string | undefined

  if (frame.membership === 'best') {
    s1 = `You played ${p.best.san}, the engine's top move here.`
    s2 = p.position.drawRule ? drawSentence(p.position.drawRule) : bestReasonClause(false)
  } else if (frame.membership === 'set') {
    const alt = frame.solvingRef ? p.alternatives.find(a => a.id === frame.solvingRef) : undefined
    const hold = frame.solvingRef ? p.holding.find(h => h.id === frame.solvingRef) : undefined
    const solvingSan = alt?.san ?? hold?.san
    const accCert = frame.solvingRef ? p.certificates.find(c => c.type === 'acceptance' && c.subject === frame.solvingRef) : undefined
    const safeAccText = accCert && (anyMate || !/\bmate\b/i.test(accCert.text)) ? accCert.text : undefined

    if (solvingSan && safeAccText) {
      s1 = `Your move ${solvingSan} works, while the top choice ${p.best.san} is ${safeAccText}.`
    } else if (solvingSan) {
      s1 = `Your move ${solvingSan} holds up, while the engine's first choice is ${p.best.san}.`
    } else {
      s1 = `Your move works, while the engine's first choice is ${p.best.san}.`
    }
    s2 = p.position.drawRule ? drawSentence(p.position.drawRule) : bestReasonClause(false)
  } else if (p.position.drawRule) {
    s1 = drawSentence(p.position.drawRule)
  } else if (p.tried) {
    const tryReply = p.tried.reply[0]
    if (tryReply?.mate && anyMate) {
      s1 = `You tried ${p.tried.san}, which allows mate after ${tryReply.san}.`
    } else if (p.tried.swing) {
      s1 = `You tried ${p.tried.san}, which loses ${costPhrase(p.tried.swing, band, anyMate)}.`
    } else {
      s1 = `You tried ${p.tried.san}, which misses the strongest reply.`
    }
    s2 = bestReasonClause(true)
  } else if (p.played) {
    const gameReply = p.played.reply[0]
    if (gameReply?.mate && anyMate) {
      s1 = `In the game, ${p.played.san} allowed mate after ${gameReply.san}.`
    } else if (p.played.swing) {
      s1 = `In the game, ${p.played.san} cost ${costPhrase(p.played.swing, band, anyMate)}.`
    } else {
      s1 = `In the game, ${p.played.san} missed the strongest reply.`
    }
    s2 = bestReasonClause(true)
  } else if (p.holding.length > 1) {
    s1 = `Any of ${p.holding.map(h => h.san).join(' or ')} holds the position.`
    s2 = bestReasonClause(false)
  } else {
    s1 = bestReasonClause(true)
  }

  let summary = s2 ? `${s1} ${s2}` : s1
  if (words(summary).length > 95 && s2) {
    // Keep deterministic floors inside the 95-word validator ceiling even on large mate nets
    const fallbackS2 = frame.membership === 'miss' ? `Best was ${p.best.san}.` : 'It keeps the strongest continuation.'
    summary = `${s1} ${fallbackS2}`
  }

  return buildCoachSlots(summary, p)
}
