import { describe, expect, it } from 'vitest'
import type { Band } from '../db'
import { buildPacket, type EngineReport, type EngineRun, type Packet } from './packet'
import {
  BAND_DEFAULT_ELO,
  buildPonderPriors,
  clampPonderElo,
  formatPonderLine,
  MASTER_ELO,
  masterEloFor,
  MAX_MASTER_ELO,
  normalizeCastleUci,
  type PolicyMap,
} from './ponderPriors'
import { MISS_FRAME } from './slots'

const run = (lines: EngineRun['lines'], depth = 24): EngineRun => ({ lines, depth, nodes: 1_000_000, capped: false })
const cp = (value: number) => ({ type: 'cp' as const, value })

const forkFen = 'r3k3/8/8/3N4/8/8/8/4K3 w - - 0 1'
const forkPacket = (over: Partial<EngineReport> = {}): Packet => {
  const b = buildPacket({
    schema: 'lidrill-report/1',
    fen: forkFen,
    solution: ['d5c7', 'e8d7', 'c7a8'],
    kind: 'missed-win',
    band: 'club',
    best: [run([{ pv: ['d5c7', 'e8d7', 'c7a8'], eval: cp(500) }, { pv: ['e1e2'], eval: cp(0) }]), run([{ pv: ['d5c7', 'e8d7', 'c7a8'], eval: cp(510) }, { pv: ['e1e2'], eval: cp(5) }])],
    threat: [run([{ pv: ['a8a1'], eval: cp(-500) }]), run([{ pv: ['a8a1'], eval: cp(-505) }])],
    played: { uci: 'e1e2', runs: [run([{ pv: ['a8a2'], eval: cp(0) }]), run([{ pv: ['a8a2'], eval: cp(10) }])] },
    habit: { recent: [] },
    ...over,
  })
  if (!b.ok) throw new Error(b.error)
  return b.packet
}

// Reference oracle for Ponder policy priors lookup without caching/aggregation shortcuts
function oraclePonderLookup(policies: PolicyMap, fen: string, userElo: number, masterElo: number, targetUci: string): { userP: number; masterP: number } {
  const norm = (u: string) => normalizeCastleUci(fen, u)
  const want = norm(targetUci)
  const sumFor = (entries: { uci: string; p: number }[] | undefined) =>
    (entries ?? []).reduce((acc, e) => (norm(e.uci) === want ? acc + Math.max(0, e.p) : acc), 0)
  const userEntries = policies[String(userElo)]
  const masterEntries = policies[String(masterElo)]?.length ? policies[String(masterElo)] : userEntries
  return { userP: sumFor(userEntries), masterP: sumFor(masterEntries) }
}

describe('clampPonderElo and masterEloFor', () => {
  it('falls back to band default for missing, non-finite, or non-positive ratings', () => {
    for (const band of ['beginner', 'club', 'advanced'] as Band[]) {
      expect(clampPonderElo(undefined, band)).toBe(BAND_DEFAULT_ELO[band])
      expect(clampPonderElo(Number.NaN, band)).toBe(BAND_DEFAULT_ELO[band])
      expect(clampPonderElo(Number.POSITIVE_INFINITY, band)).toBe(BAND_DEFAULT_ELO[band])
      expect(clampPonderElo(0, band)).toBe(BAND_DEFAULT_ELO[band])
      expect(clampPonderElo(-450, band)).toBe(BAND_DEFAULT_ELO[band])
    }
  })

  it('rounds to nearest 50 and clamps within [600, 2600]', () => {
    expect(clampPonderElo(1424, 'club')).toBe(1400)
    expect(clampPonderElo(1425, 'club')).toBe(1450)
    expect(clampPonderElo(320, 'beginner')).toBe(600)
    expect(clampPonderElo(2950, 'advanced')).toBe(2600)
  })

  it('picks master target Elo above user rating', () => {
    expect(masterEloFor(900)).toBe(MASTER_ELO)
    expect(masterEloFor(2250)).toBe(MASTER_ELO)
    expect(masterEloFor(2300)).toBe(MAX_MASTER_ELO)
    expect(masterEloFor(2450)).toBe(MAX_MASTER_ELO)
    expect(masterEloFor(2500)).toBe(2500)
    expect(masterEloFor(2600)).toBe(2600)
  })
})

describe('normalizeCastleUci', () => {
  const castleFen = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1'
  const blackCastleFen = 'r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1'
  const rookOnE1Fen = '4k3/8/8/8/8/8/8/R3R1K1 w - - 0 1'

  it('maps king-to-rook castling UCIs to standard king target squares when the mover is a king', () => {
    expect(normalizeCastleUci(castleFen, 'e1h1')).toBe('e1g1')
    expect(normalizeCastleUci(castleFen, ' E1A1 ')).toBe('e1c1')
    expect(normalizeCastleUci(blackCastleFen, 'e8h8')).toBe('e8g8')
    expect(normalizeCastleUci(blackCastleFen, 'e8a8')).toBe('e8c8')
  })

  it('leaves non-king moves on e1/e8 and malformed FENs untouched except trimming/lowercasing', () => {
    expect(normalizeCastleUci(rookOnE1Fen, 'e1h1')).toBe('e1h1')
    expect(normalizeCastleUci(castleFen, ' D5C7 ')).toBe('d5c7')
    expect(normalizeCastleUci('not a fen', 'E1H1')).toBe('e1h1')
  })
})

describe('buildPonderPriors', () => {
  it('returns undefined when user Elo policy list is missing or empty', () => {
    const p = forkPacket()
    expect(buildPonderPriors({}, p, 1400)).toBeUndefined()
    expect(buildPonderPriors({ '1400': [] }, p, 1400)).toBeUndefined()
  })

  it('extracts user and master priors, handles sparse defaults, and derives topHuman SAN', () => {
    const p = forkPacket({
      tried: { uci: 'd5f6', runs: [run([{ pv: ['a8a2'], eval: cp(0) }]), run([{ pv: ['a8a2'], eval: cp(10) }])] },
    })
    const policies: PolicyMap = {
      '1400': [
        { uci: 'e1e2', p: 0.42 },
        { uci: 'd5f6', p: 0.21 },
        { uci: 'd5c7', p: 0.14 },
      ],
      '2400': [
        { uci: 'd5c7', p: 0.81 },
        { uci: 'e1e2', p: 0.09 },
      ],
    }

    const priors = buildPonderPriors(policies, p, 1400)
    expect(priors).toEqual({
      userElo: 1400,
      masterElo: 2400,
      bestP: 0.14,
      bestMasterP: 0.81,
      playedP: 0.42,
      triedP: 0.21,
      topHuman: { uci: 'e1e2', san: 'Ke2', p: 0.42 },
    })
  })

  it('normalizes king-to-rook castling entries and matches reference oracle', () => {
    const castleFen = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1'
    const p = forkPacket({
      fen: castleFen,
      solution: ['e1g1'],
      best: [run([{ pv: ['e1g1'], eval: cp(220) }, { pv: ['e1e2'], eval: cp(10) }]), run([{ pv: ['e1g1'], eval: cp(215) }, { pv: ['e1e2'], eval: cp(10) }])],
      played: { uci: 'e1e2', runs: [run([{ pv: ['a8a2'], eval: cp(0) }]), run([{ pv: ['a8a2'], eval: cp(10) }])] },
      threat: undefined,
    })
    const policies: PolicyMap = {
      '1400': [
        { uci: 'e1h1', p: 0.55 },
        { uci: 'e1e2', p: 0.3 },
      ],
      '2400': [{ uci: 'e1h1', p: 0.9 }],
    }
    const priors = buildPonderPriors(policies, p, 1400)!
    const oracle = oraclePonderLookup(policies, castleFen, 1400, 2400, 'e1g1')
    expect(priors.bestP).toBeCloseTo(oracle.userP, 10)
    expect(priors.bestMasterP).toBeCloseTo(oracle.masterP, 10)
    expect(priors.topHuman).toEqual({ uci: 'e1g1', san: 'O-O', p: 0.55 })
  })

  it('skips topHuman when the highest-probability policy move is illegal, and falls back master to user policy when missing', () => {
    const p = forkPacket()
    const priors = buildPonderPriors({ '1400': [{ uci: 'a1h8', p: 0.9 }] }, p, 1400)!
    expect(priors.topHuman).toBeUndefined()
    expect(priors.bestP).toBe(0)
    expect(priors.bestMasterP).toBe(0)
  })
})

describe('formatPonderLine', () => {
  it('formats miss, best, set, <1%, topHuman decoy, and peer-Elo cases', () => {
    const p = forkPacket({
      tried: { uci: 'd5f6', runs: [run([{ pv: ['a8a2'], eval: cp(0) }]), run([{ pv: ['a8a2'], eval: cp(10) }])] },
    })
    const lineMissTried = formatPonderLine(
      { userElo: 1400, masterElo: 2400, bestP: 0.12, bestMasterP: 0.81, playedP: 0.4, triedP: 0.002 },
      p,
      MISS_FRAME,
    )
    expect(lineMissTried).toBe('<1% at 1400 play Nf6+ \u00b7 12% find Nc7+ vs 81% at 2400')

    const noTriedP = forkPacket()
    const lineMissPlayed = formatPonderLine(
      { userElo: 1400, masterElo: 2400, bestP: 0.12, bestMasterP: 0.81, playedP: 0.44 },
      noTriedP,
      MISS_FRAME,
    )
    expect(lineMissPlayed).toBe('44% at 1400 play Ke2 \u00b7 12% find Nc7+ vs 81% at 2400')

    const noMoveP = forkPacket({ played: undefined })
    const lineTopHuman = formatPonderLine(
      { userElo: 900, masterElo: 2400, bestP: 0.08, bestMasterP: 0.74, topHuman: { uci: 'e1e2', san: 'Ke2', p: 0.51 } },
      noMoveP,
      MISS_FRAME,
    )
    expect(lineTopHuman).toBe('Most at 900 (51%) play Ke2 \u00b7 8% find Nc7+ vs 74% at 2400')

    const lineBest = formatPonderLine(
      { userElo: 1400, masterElo: 2400, bestP: 0.18, bestMasterP: 0.76, playedP: 0.4 },
      noTriedP,
      { membership: 'best' },
    )
    expect(lineBest).toBe('Found by 18% at 1400 (76% at 2400)')

    const lineSet = formatPonderLine(
      { userElo: 1400, masterElo: 2400, bestP: 0.18, bestMasterP: 0.76, playedP: 0.4 },
      noTriedP,
      { membership: 'set', solvingRef: 'alt1' },
    )
    expect(lineSet).toBe('Found by 18% at 1400 (76% at 2400)')

    const linePeer = formatPonderLine(
      { userElo: 2550, masterElo: 2550, bestP: 0.86, bestMasterP: 0.86 },
      noMoveP,
      { membership: 'best' },
    )
    expect(linePeer).toBe('86% at 2550 find Nc7+')
  })
})
