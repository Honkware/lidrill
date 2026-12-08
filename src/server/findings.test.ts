import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildCoachSlots, templateFloor } from './floor'
import { buildPacket, validReport, type Packet } from './packet'
import { renderText } from './render'
import { motifLabelOf, validateCoachSummary } from './slots'

// Historical findings pinned as regressions:
// 1. Cost language belongs to the miss frame, never affirm (best / set) frames.
// 2. Summaries must stay concise under the 95-word budget without redundant filler.
// 3. pattern slot comes solely from certified motif/mate via motifLabelOf (omitted when absent).
// 4. nextTime emits the mechanism-matched habit (habit:meet-threat on threat-meeting puzzles).

const reports = JSON.parse(readFileSync('src/server/fixtures/sample-gate-reports.json', 'utf8')) as unknown[]

const packetOf = (raw: unknown, band: 'beginner' | 'club' | 'advanced' = 'club'): Packet => {
  const r = validReport(JSON.parse(JSON.stringify({ ...(raw as object), band })))
  if (!r) throw new Error('report does not validate')
  const b = buildPacket(r)
  if (!b.ok) throw new Error(b.error)
  return b.packet
}

const swingOf = (p: Packet) => Math.abs(p.played?.swing?.type === 'cp' ? p.played.swing.value : 0)
const built = reports.flatMap(raw => {
  try {
    return [{ raw, packet: packetOf(raw) }]
  } catch {
    return []
  }
})

const sample2 = built.find(x => x.packet.best.mateIn === null && swingOf(x.packet) >= 300)!
const sample3 = built.find(x => x.packet.didactic.glossId === 'gloss:meeting-the-threat')!

describe('finding 1 - cost language on an affirm frame', () => {
  it('rejects game-move cost phrasing in best and set frames, while allowing it in miss frame', () => {
    const p = sample2.packet
    const costLine = `In the game, ${p.played!.san} cost you about three pawns.`
    const bestVerdict = validateCoachSummary(
      { summary: `You played ${p.best.san}. ${costLine}` },
      p,
      { membership: 'best' },
    )
    expect(bestVerdict.ok).toBe(false)
    expect(bestVerdict.violations.join()).toMatch(/best frame violation/)

    const setVerdict = validateCoachSummary(
      { summary: `Your move works. ${costLine}` },
      p,
      { membership: 'set', solvingRef: 'alt1' },
    )
    expect(setVerdict.ok).toBe(false)
    expect(setVerdict.violations.join()).toMatch(/also-good frame violation/)

    const missVerdict = validateCoachSummary(
      { summary: `${costLine} Best was ${p.best.san}.` },
      p,
    )
    expect(missVerdict).toMatchObject({ ok: true, violations: [] })
  })
})

describe('finding 2 - concise word cap and non-bloated floors', () => {
  it('rejects bloated summaries over 95 words while keeping templateFloor concise', () => {
    const p = sample2.packet
    const bloated = `${`In the game, ${p.played!.san} cost about three pawns. Best was ${p.best.san}. `}${'This position rewards careful attention to loose pieces on the board. '.repeat(12)}`
    const verdict = validateCoachSummary({ summary: bloated }, p)
    expect(verdict.ok).toBe(false)
    expect(verdict.violations.join()).toMatch(/6-95 words/)

    const floorWhy = renderText(templateFloor(p), p).why
    expect(validateCoachSummary({ summary: floorWhy }, p)).toMatchObject({ ok: true, violations: [] })
  })
})

describe('finding 3 - motif label only when certified', () => {
  it('omits pattern when neither motif nor mate is certified, and emits motif label when present', () => {
    const quiet = sample3.packet
    expect(quiet.didactic.motif).toBe('none')
    expect(motifLabelOf(quiet)).toBeUndefined()
    const quietSlots = buildCoachSlots(`In the game, ${quiet.played!.san} allowed a threat; best was ${quiet.best.san}.`, quiet)
    expect(quietSlots.some(s => s.slot === 'pattern')).toBe(false)

    const tactic = sample2.packet
    expect(motifLabelOf(tactic)).toBe('Discovered attack')
    const tacticSlots = buildCoachSlots(`Best was ${tactic.best.san}, uncovering an attack.`, tactic)
    expect(tacticSlots.find(s => s.slot === 'pattern')?.text).toBe('Discovered attack')
  })
})

describe('finding 4 - mechanism-keyed habit selection', () => {
  it('keeps the meet-threat habit on a threat-meeting puzzle floor', () => {
    const p = sample3.packet
    expect(p.didactic.glossId).toBe('gloss:meeting-the-threat')
    expect(p.didactic.habitSlotId).toBe('habit:meet-threat')
    const floor = templateFloor(p)
    expect(floor.find(s => s.slot === 'nextTime')?.text).toBe('When they make a threat, I meet it with my move.')
    const why = floor.find(s => s.slot === 'why')!.text
    expect(validateCoachSummary({ summary: why }, p)).toMatchObject({ ok: true, violations: [] })
  })
})
