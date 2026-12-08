import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { explainCacheKey, explainFrameOf, explainStoreKey } from './explainCache'
import { templateFloor } from './floor'
import { coachContext, narrate, type Caller } from './narrate'
import {
  acceptanceOf,
  buildPacket,
  membershipOf,
  packetProblems,
  solvingRefOf,
  validReport,
  type EngineReport,
  type EngineRun,
  type Packet,
} from './packet'
import { renderText } from './render'
import { validateCoachSummary } from './slots'

const run = (lines: EngineRun['lines'], depth = 24): EngineRun => ({ lines, depth, nodes: 1_000_000, capped: false })
const cp = (value: number) => ({ type: 'cp' as const, value })
const mate = (value: number) => ({ type: 'mate' as const, value })

// A knight fork wins the rook; the game move Ke2 let it go; no threat.
// The second MultiPV line is 480 cp (within tau_accept of 500), so Ke2 is in acceptanceSet.
const forkFen = 'r3k3/8/8/3N4/8/8/8/4K3 w - - 0 1'
const setReport = (over: Partial<EngineReport> = {}): EngineReport => ({
  schema: 'lidrill-report/1',
  fen: forkFen,
  solution: ['d5c7', 'e8d7', 'c7a8'],
  kind: 'missed-win',
  band: 'club',
  best: [
    run([{ pv: ['d5c7', 'e8d7', 'c7a8'], eval: cp(500) }, { pv: ['e1e2'], eval: cp(480) }]),
    run([{ pv: ['d5c7', 'e8d7', 'c7a8'], eval: cp(505) }, { pv: ['e1e2'], eval: cp(490) }]),
  ],
  threat: [
    run([{ pv: ['a8a1'], eval: cp(-500) }, { pv: ['a8b8'], eval: cp(-510) }]),
    run([{ pv: ['a8a1'], eval: cp(-505) }, { pv: ['a8b8'], eval: cp(-515) }]),
  ],
  played: { uci: 'e1e2', runs: [run([{ pv: ['a8a2'], eval: cp(0) }]), run([{ pv: ['a8a2'], eval: cp(10) }])] },
  habit: { recent: [] },
  ...over,
})

const packetOf = (r: EngineReport): Packet => {
  const b = buildPacket(r)
  if (!b.ok) throw new Error(b.error)
  return b.packet
}

const p = packetOf(setReport())

describe('acceptance set', () => {
  it('accepts any move within tau_accept = 30 cp of best; best first, <= 3', () => {
    expect(p.acceptanceSet).toEqual(['d5c7', 'e1e2'])
    expect(p.acceptanceSet.length).toBeLessThanOrEqual(3)
    const acc = p.certificates.find(c => c.type === 'acceptance')
    expect(acc).toMatchObject({ id: 'c-acc1', subject: 'alt1' })
    expect(acc!.text).toBe('worth only about 0.2 pawns more')
    expect(p.claimAnchors).toContain('c-acc1')
    expect(packetProblems(p)).toEqual([])
  })

  it('a move outside the window stays out; a disagreeing second opinion excludes', () => {
    const a = run([{ pv: ['a1a2'], eval: cp(500) }, { pv: ['b1b2'], eval: cp(400) }, { pv: ['c1c2'], eval: cp(490) }])
    expect(acceptanceOf(a, undefined, 'a1a2')).toEqual(['a1a2', 'c1c2'])
    const b = run([{ pv: ['a1a2'], eval: cp(500) }, { pv: ['c1c2'], eval: cp(440) }])
    expect(acceptanceOf(run([{ pv: ['a1a2'], eval: cp(500) }, { pv: ['c1c2'], eval: cp(490) }]), b, 'a1a2')).toEqual(['a1a2'])
  })

  it('any certified mate counts when best is mate', () => {
    const a = run([{ pv: ['h5h7'], eval: mate(1) }, { pv: ['h5g6'], eval: mate(2) }, { pv: ['a1a2'], eval: cp(0) }])
    const b = run([{ pv: ['h5h7'], eval: mate(1) }, { pv: ['h5g6'], eval: mate(3) }])
    expect(acceptanceOf(a, b, 'h5h7')).toEqual(['h5h7', 'h5g6'])
    const matePacket = packetOf({
      ...setReport(),
      fen: '7k/5ppp/4b3/6NQ/8/8/3N1PPP/6K1 w - - 0 1',
      solution: ['h5h7'],
      best: [a, b],
      played: { uci: 'd2b3', runs: [run([{ pv: ['e6b3'], eval: cp(300) }]), run([{ pv: ['e6b3'], eval: cp(300) }])] },
    })
    expect(matePacket.acceptanceSet).toEqual(['h5h7', 'h5g6'])
    expect(matePacket.certificates.find(c => c.type === 'acceptance')!.text).toBe('mate in 1 rather than mate in 2')
  })

  it('hold puzzles certify every holding move in the acceptance set across all frames', () => {
    const hold = packetOf(setReport({ kind: 'hold', holding: ['d5c7', 'e1e2'] }))
    expect(hold.meta.certification.status).toBe('certified')
    expect(hold.acceptanceSet).toEqual(['d5c7', 'e1e2'])
    for (const frame of [{ membership: 'miss' as const }, { membership: 'best' as const }, { membership: 'set' as const, solvingRef: 'alt1' }]) {
      const floor = templateFloor(hold, frame)
      const why = floor.find(s => s.slot === 'why')!.text
      expect(validateCoachSummary({ summary: why }, hold, frame), frame.membership).toMatchObject({ ok: true, violations: [] })
    }
    const setWhy = renderText(templateFloor(hold, { membership: 'set', solvingRef: 'alt1' }), hold).why
    expect(setWhy).toContain('Your move Ke2 works')
    expect(setWhy).toContain('Nc7+')
  })

  it('mate-in-1 hold puzzle validates cleanly across all three frames', () => {
    const mate1 = packetOf({
      ...setReport(),
      fen: '6k1/5ppp/8/8/8/8/8/R2Q2K1 w - - 0 1',
      solution: ['a1a8'],
      kind: 'hold',
      holding: ['a1a8', 'd1d8'],
      best: [
        run([{ pv: ['a1a8'], eval: mate(1) }, { pv: ['d1d8'], eval: mate(1) }]),
        run([{ pv: ['a1a8'], eval: mate(1) }, { pv: ['d1d8'], eval: mate(1) }]),
      ],
      played: undefined,
      threat: undefined,
    })
    expect(mate1.meta.certification.status).toBe('certified')
    expect(mate1.best.mateIn).toBe(1)
    expect(mate1.certificates.some(c => c.id === 'c-mate-net')).toBe(true)
    for (const frame of [{ membership: 'miss' as const }, { membership: 'best' as const }, { membership: 'set' as const, solvingRef: 'alt1' }]) {
      const floor = templateFloor(mate1, frame)
      const why = floor.find(s => s.slot === 'why')!.text
      expect(validateCoachSummary({ summary: why }, mate1, frame), frame.membership).toMatchObject({ ok: true, violations: [] })
    }
  })

  it('the corpus packets all carry a valid set containing the best move', () => {
    const reports = JSON.parse(readFileSync('src/server/fixtures/gate-reports.json', 'utf8')) as unknown[]
    for (const raw of reports) {
      const r = validReport(JSON.parse(JSON.stringify(raw)))
      if (!r) continue
      const b = buildPacket(r)
      if (!b.ok) continue
      expect(b.packet.acceptanceSet[0]).toBe(b.packet.best.uci)
      expect(b.packet.acceptanceSet.length).toBeLessThanOrEqual(3)
    }
  })
})

describe('frame lints', () => {
  it('membership: best / set / miss against the packet', () => {
    expect(membershipOf('d5c7', p)).toBe('best')
    expect(membershipOf('e1e2', p)).toBe('set')
    expect(membershipOf('d5f6', p)).toBe('miss')
    expect(membershipOf(undefined, p)).toBe('miss')
    expect(solvingRefOf('e1e2', p)).toBe('alt1')
    expect(solvingRefOf('d5c7', p)).toBe('best')
  })

  it('rejects negative or contrast phrasing in best frame', () => {
    for (const bad of [
      'You played Nc7+, and it cost you nothing.',
      'You played Nc7+, though best was Nc7+ anyway.',
      'You missed the fork until now after playing Nc7+.',
      'In the game, Ke2 gave away five pawns before Nc7+.',
    ]) {
      const verdict = validateCoachSummary({ summary: bad }, p, { membership: 'best' })
      expect(verdict.ok, bad).toBe(false)
    }
    expect(
      validateCoachSummary({ summary: 'You found Nc7+, forking the king on e8 and the rook on a8.' }, p, { membership: 'best' }),
    ).toMatchObject({ ok: true, violations: [] })
  })

  it('rejects failure phrasing in set frame and accepts affirming alternatives', () => {
    for (const bad of [
      'Your move Ke2 works, though it cost you half a pawn.',
      'Your move fails against stronger play, unlike Nc7+.',
      'You blundered the game move and missed the win.',
    ]) {
      const verdict = validateCoachSummary({ summary: bad }, p, { membership: 'set', solvingRef: 'alt1' })
      expect(verdict.ok, bad).toBe(false)
    }
    expect(
      validateCoachSummary(
        { summary: 'Your move Ke2 holds up nicely, while Nc7+ is slightly stronger and forks the king and rook.' },
        p,
        { membership: 'set', solvingRef: 'alt1' },
      ),
    ).toMatchObject({ ok: true, violations: [] })
  })

  it('requires best or holding move in miss frame', () => {
    const missing = validateCoachSummary({ summary: 'In the game, Ke2 lost control of the position.' }, p, { membership: 'miss' })
    expect(missing.ok).toBe(false)
    expect(missing.violations.join()).toMatch(/must mention Nc7\+/)

    const withBest = validateCoachSummary(
      { summary: 'In the game, Ke2 cost about five pawns. Best was Nc7+, forking the king and rook.' },
      p,
      { membership: 'miss' },
    )
    expect(withBest).toMatchObject({ ok: true, violations: [] })
  })
})

describe('per-frame floors and context', () => {
  it('best affirms the found move without miss-frame contrast', () => {
    const why = renderText(templateFloor(p, { membership: 'best' }), p).why
    expect(why).toContain('You played Nc7+')
    expect(why).not.toMatch(/cost|best was|you missed/i)
    expect(validateCoachSummary({ summary: why }, p, { membership: 'best' })).toMatchObject({ ok: true, violations: [] })
  })

  it('also-good affirms the solving move and mentions best with the certified gap', () => {
    const why = renderText(templateFloor(p, { membership: 'set', solvingRef: 'alt1' }), p).why
    expect(why).toContain('Your move Ke2 works')
    expect(why).toContain('Nc7+')
    expect(why).toContain('worth only about 0.2 pawns more')
    expect(validateCoachSummary({ summary: why }, p, { membership: 'set', solvingRef: 'alt1' })).toMatchObject({ ok: true, violations: [] })
  })

  it('miss names the game move cost and best move', () => {
    const why = renderText(templateFloor(p), p).why
    expect(why).toContain('Ke2')
    expect(why).toContain('Best was Nc7+')
    expect(validateCoachSummary({ summary: why }, p)).toMatchObject({ ok: true, violations: [] })
  })

  it('coachContext carries the solve frame and solvingMove cleanly', () => {
    const setCtx = coachContext(p, { membership: 'set', solvingRef: 'alt1' })
    expect(setCtx.frame).toBe('set')
    expect(setCtx.solvingMove).toBe('Ke2')
    const bestCtx = coachContext(p, { membership: 'best' })
    expect(bestCtx.frame).toBe('best')
    expect(bestCtx.solvingMove).toBeNull()
  })
})

describe('cache key gains the frame and optional userElo', () => {
  const slim = (solved?: string) => JSON.stringify({ v: 2, packetHash: 'sha256:' + 'a'.repeat(64), band: 'club', ...(solved ? { solved } : {}) })

  it('explainCacheKey varies by solved move', () => {
    expect(explainFrameOf(slim())).toBe('none')
    expect(explainFrameOf(slim('d5c7'))).toBe('d5c7')
    expect(explainCacheKey(18, slim('d5c7')).url).not.toBe(explainCacheKey(18, slim('e1e2')).url)
    expect(explainCacheKey(18, slim('d5c7')).url).not.toBe(explainCacheKey(18, slim()).url)
    expect(explainCacheKey(18, slim('d5c7')).url).toBe(explainCacheKey(18, slim('d5c7')).url)
  })

  it('explainStoreKey omits undefined userElo cleanly and distinguishes distinct userElo values', () => {
    const base = { fen: forkFen, played: 'e1e2', best: 'd5c7', band: 'club' as const }
    expect(explainStoreKey(base)).toBe(explainStoreKey({ ...base, userElo: undefined }))
    expect(explainStoreKey({ ...base, userElo: 1400 })).not.toBe(explainStoreKey(base))
    expect(explainStoreKey({ ...base, userElo: 1400 })).not.toBe(explainStoreKey({ ...base, userElo: 2000 }))
  })

  it('through narrate, the frame selects the matching floor on failure', async () => {
    const canned: Caller = async () => ({ json: { summary: '' }, cost: 0.001, model: 'test' })
    const best = await narrate(p, canned, { move: 'd5c7', membership: 'best' })
    expect(best.frame).toBe('best')
    expect(renderText(best.slots, p).why).toContain('You played Nc7+')

    const set = await narrate(p, canned, { move: 'e1e2', membership: 'set' })
    expect(set.frame).toBe('set')
    expect(renderText(set.slots, p).why).toContain('Your move Ke2 works')
  })
})
