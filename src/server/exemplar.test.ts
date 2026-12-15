import { describe, expect, it } from 'vitest'
import type { Band } from '../db'
import { templateFloor } from './floor'
import { MODELS, narrate, type Caller } from './narrate'
import { buildPacket, packetProblems, type EngineReport, type EngineRun, type Packet } from './packet'
import { linkPlainText, plain, renderText } from './render'
import { motifLabelOf, validateCoachSummary } from './slots'

const run = (lines: EngineRun['lines'], depth = 24): EngineRun => ({ lines, depth, nodes: 1_000_000, capped: false })
const cp = (value: number) => ({ type: 'cp' as const, value })
const mate = (value: number) => ({ type: 'mate' as const, value })

// White missed Qxh7# (mate in 1, knight on g5 covers flight squares) and played Nb3
const exemplarFen = '7k/5ppp/4b3/6NQ/8/8/3N1PPP/6K1 w - - 0 1'
const exemplarReport = (band: Band = 'beginner'): EngineReport => ({
  schema: 'lidrill-report/1',
  fen: exemplarFen,
  solution: ['h5h7'],
  kind: 'missed-win',
  band,
  best: [run([{ pv: ['h5h7'], eval: mate(1) }]), run([{ pv: ['h5h7'], eval: mate(1) }])],
  played: { uci: 'd2b3', runs: [run([{ pv: ['e6b3'], eval: cp(300) }]), run([{ pv: ['e6b3'], eval: cp(300) }])] },
  habit: { recent: [] },
})

const packetOf = (r: EngineReport): Packet => {
  const b = buildPacket(r)
  if (!b.ok) throw new Error(b.error)
  return b.packet
}

const exemplarPacket = (band: Band = 'beginner'): Packet => packetOf(exemplarReport(band))

const goodSummary = 'In the game, Nb3 hung the knight. Best was Qxh7#, delivering checkmate because the knight on g5 guards h7 while the pawn on g7 blocks escape.'
const badSummary = 'In the game, Nb3 was a terrible move! Did you miss a brilliant fork on f6?'

describe('exemplar pair', () => {
  it('certifies the mate-in-1 fixture packet with c-mate-net and Mate in 1 motif', () => {
    const p = exemplarPacket()
    expect(p.meta.certification.status).toBe('certified')
    expect(p.best.mateIn).toBe(1)
    expect(motifLabelOf(p)).toBe('Mate in 1')
    expect(p.didactic.habitSlotId).toBe('habit:cct-scan')
    expect(packetProblems(p)).toEqual([])
  })

  it('validates the good exemplar summary at all three bands and links moves and squares cleanly', () => {
    for (const band of ['beginner', 'club', 'advanced'] as const) {
      const p = exemplarPacket(band)
      expect(validateCoachSummary({ summary: goodSummary }, p)).toEqual({ ok: true, violations: [], summary: goodSummary })
      const segs = linkPlainText(goodSummary, p)
      expect(plain(segs)).toBe(goodSummary)
      expect(segs.find(s => s.text === 'Nb3')?.frame).toBe('game')
      expect(segs.find(s => s.text === 'Qxh7#')?.link).toMatchObject({ from: 'h5', to: 'h7', fen: p.position.fenBefore })
      expect(segs.find(s => s.text === 'g5')?.link).toEqual({ to: 'g5', fen: p.position.fenBefore })
      expect(segs.find(s => s.text === 'g7')?.link).toEqual({ to: 'g7', fen: p.position.fenBefore })
    }
  })

  it('rejects the bad exemplar on tone, question, and ungrounded move', () => {
    const p = exemplarPacket('beginner')
    const verdict = validateCoachSummary({ summary: badSummary }, p)
    expect(verdict.ok).toBe(false)
    const all = verdict.violations.join('\n')
    expect(all).toMatch(/discouraging: "terrible"/)
    expect(all).toMatch(/contains a question/)
    expect(all).toMatch(/contains praise/)
    expect(all).toMatch(/miss frame must mention Qxh7#/)
  })

  it('serves the good summary through narrate and falls back to floor when bad three times', async () => {
    const p = exemplarPacket('beginner')
    const canned = (drafts: unknown[]): Caller => async c => ({ json: drafts.shift() ?? null, cost: 0.001, model: c.model })
    const bad = await narrate(p, canned([{ summary: badSummary }, { summary: badSummary }, { summary: badSummary }]))
    expect(bad).toMatchObject({ source: 'floor', path: 'floor', calls: 3 })
    expect(bad.reason).toMatch(/repair failed/)

    const good = await narrate(p, canned([{ summary: goodSummary }]))
    expect(good).toMatchObject({ source: 'model', path: 'one-pass', calls: 1, summary: goodSummary })
    expect(good.models).toEqual([MODELS.draft.model])
    expect(good.slots.map(s => s.slot)).toEqual(['why', 'pattern', 'nextTime'])
    expect(good.slots.find(s => s.slot === 'pattern')?.text).toBe('Mate in 1')
  })

  it('produces a valid deterministic floor at every band and frame', () => {
    for (const band of ['beginner', 'club', 'advanced'] as const) {
      const p = exemplarPacket(band)
      for (const frame of [{ membership: 'miss' as const }, { membership: 'best' as const }]) {
        const floor = templateFloor(p, frame)
        const why = renderText(floor, p).why
        expect(validateCoachSummary({ summary: why }, p, frame), `${band} ${frame.membership}`).toMatchObject({ ok: true, violations: [] })
      }
    }
  })
})
