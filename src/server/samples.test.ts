import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildCoachSlots, templateFloor } from './floor'
import { canNarrate, coachContext, narrate, type Caller } from './narrate'
import { buildPacket, validReport, type Packet } from './packet'
import { linkPlainText, plain, renderText } from './render'
import { motifLabelOf, validateCoachSummary } from './slots'

// Frozen corpus picks from sample-gate-reports.json:
//   sample 1 (mate):     4k1n1/p3n2Q/2p3p1/1p3p2/6q1/1B1bK3/1P1N1PPP/7R
//   sample 2 (material): 4k1n1/p3n2Q/2p3p1/1p1q1p2/1B3K2/3b4/1P1N1PPP/3B3R
//   sample 3 (quiet):    3q3r/2pbn1k1/prn2pp1/1p2b2p/1P2P1P1/PQP4P/1B1NN1B1/K2R1R2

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
const sample3 = built.find(x => x.packet.best.mateIn === null && x.packet.didactic.motif === 'none')!
const sample1 =
  built.find(x => x.packet.best.mateIn !== null && x.packet.threatStatus === 'certified') ?? built.find(x => x.packet.best.mateIn !== null)!

describe('samples as permanent fixtures', () => {
  it('the three class picks match the recorded positions', () => {
    expect(sample1.packet.best.mateIn).not.toBeNull()
    expect(sample2.packet.played?.san).toBe('Qd4+')
    expect(sample3.packet.didactic.motif).toBe('none')
  })

  it('builds coach context and validates floor summaries across all three class picks', () => {
    for (const { packet } of [sample1, sample2, sample3]) {
      const ctx = coachContext(packet)
      expect(ctx.best.san).toBe(packet.best.san)
      expect(JSON.stringify(ctx)).not.toContain('{ref:')
      expect(JSON.stringify(ctx)).not.toContain(packet.position.fenBefore)

      for (const frame of [{ membership: 'miss' as const }, { membership: 'best' as const }]) {
        const floor = templateFloor(packet, frame)
        const why = floor.find(s => s.slot === 'why')!.text
        expect(validateCoachSummary({ summary: why }, packet, frame)).toMatchObject({ ok: true, violations: [] })
        const segs = linkPlainText(why, packet)
        expect(plain(segs)).toBe(why)
      }
    }
  })

  it('allows quiet certified packets to reach narrate and omits pattern when motif is absent', async () => {
    expect(canNarrate(sample3.packet)).toBe(true)
    expect(motifLabelOf(sample3.packet)).toBeUndefined()
    const summary = `In the game, ${sample3.packet.played!.san} left the defense exposed. Best was ${sample3.packet.best.san}, neutralizing the threat.`
    const call: Caller = async c => ({ json: { summary }, cost: 0.001, model: c.model })
    const res = await narrate(sample3.packet, call)
    expect(res).toMatchObject({ source: 'model', path: 'one-pass', summary })
    expect(res.slots.map(s => s.slot)).toEqual(['why', 'nextTime'])
    expect(res.slots.find(s => s.slot === 'nextTime')?.text).toBe('When they make a threat, I meet it with my move.')
  })

  it('rejects hallucinated mate on non-mate sample2 and repairs to valid summary', async () => {
    const p = sample2.packet
    const fakeMate = `In the game, ${p.played!.san} hung everything. Best was ${p.best.san}, delivering checkmate immediately.`
    expect(validateCoachSummary({ summary: fakeMate }, p).ok).toBe(false)

    const valid = `In the game, ${p.played!.san} walked into a discovered attack. Best was ${p.best.san}, stopping their threat while opening the diagonal.`
    const answers = [fakeMate, valid]
    const call: Caller = async c => ({ json: { summary: answers.shift() }, cost: 0.001, model: c.model })
    const res = await narrate(p, call)
    expect(res).toMatchObject({ source: 'model', path: 'repair', calls: 2, summary: valid })
    expect(renderText(buildCoachSlots(valid, p), p).pattern).toBe('Discovered attack')
  })
})
