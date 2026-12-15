// Offline explanation gate over src/server/fixtures/gate-reports.json.
// Exercises all reports across all 3 bands and all 3 solve frames (miss, best, set)
// without network or LLM calls:
//   - 100% of certified packets must reach canNarrate()
//   - 100% of templateFloor() outputs must pass validateCoachSummary()
//   - 100% of injected hallucinations must be rejected by validateCoachSummary()
//
//   bun run gate:offline [--json out.json]

import { readFileSync, writeFileSync } from 'node:fs'
import { parseSquare } from 'chessops'
import type { Band } from '../src/db'
import { fromFen, looseList } from '../src/server/facts'
import { templateFloor } from '../src/server/floor'
import { canNarrate } from '../src/server/narrate'
import { buildPacket, packetProblems, validReport, type EngineReport, type Packet } from '../src/server/packet'
import { allowedMovesOf, validateCoachSummary, type FrameContext } from '../src/server/slots'

const REPORTS = 'src/server/fixtures/gate-reports.json'
const BANDS: Band[] = ['beginner', 'club', 'advanced']
const FRAMES: FrameContext[] = [{ membership: 'miss' }, { membership: 'best' }, { membership: 'set', solvingRef: 'alt1' }]

const PIECE_CANDIDATES = ['Qa1', 'Rb8', 'Nc6', 'Bf4', 'Kh1', 'Qd1', 'Re8', 'Ng5', 'Bc1', 'Kg2']
const PAWN_CANDIDATES = ['a3', 'h3', 'a6', 'h6', 'b3', 'g3', 'c3', 'f3']

const hasAnyMate = (p: Packet): boolean =>
  p.certificates.some(c => c.type === 'mate') ||
  p.threat?.consequence.type === 'mate' ||
  [p.played, p.tried].some(f => f?.reply.some(r => r.mate))

const allPacketPositions = (p: Packet) => {
  const fens = new Set<string>([p.position.fenBefore])
  for (const m of p.best.pv) {
    fens.add(m.fenBefore)
    fens.add(m.fenAfter)
  }
  for (const f of [p.played, p.tried]) {
    if (!f) continue
    fens.add(f.fenAfter)
    for (const r of f.reply) {
      fens.add(r.fenBefore)
      fens.add(r.fenAfter)
    }
  }
  if (p.threat) {
    for (const m of p.threat.line) {
      fens.add(m.fenBefore)
      fens.add(m.fenAfter)
    }
  }
  return [...fens].filter(Boolean).map(fromFen).filter((x): x is NonNullable<typeof x> => !!x)
}

interface Injection {
  name: string
  apply(summary: string, p: Packet, frame: FrameContext): string | undefined
}

const INJECTIONS: Injection[] = [
  {
    name: 'invented piece move',
    apply: (summary, p) => {
      const allowed = allowedMovesOf(p)
      const san = PIECE_CANDIDATES.find(m => !allowed.has(m))
      return san ? `${summary} Also consider ${san}.` : undefined
    },
  },
  {
    name: 'invented castling',
    apply: (summary, p) => {
      const allowed = allowedMovesOf(p)
      const castle = ['O-O', 'O-O-O'].find(c => !allowed.has(c))
      return castle ? `${summary} Playing ${castle} keeps the king safe.` : undefined
    },
  },
  {
    name: 'invented pawn push',
    apply: (summary, p) => {
      const allowed = allowedMovesOf(p)
      const sq = PAWN_CANDIDATES.find(m => !allowed.has(m))
      return sq ? `${summary} Playing ${sq} wins on the spot.` : undefined
    },
  },
  {
    name: 'fake mate claim',
    apply: (summary, p) => (hasAnyMate(p) ? undefined : `${summary} The line ends in mate.`),
  },
  {
    name: '"cost you" in best frame',
    apply: (summary, _p, frame) => (frame.membership === 'best' ? `${summary} That cost you nothing.` : undefined),
  },
  {
    name: 'missing best move in miss frame',
    apply: (_summary, _p, frame) =>
      frame.membership === 'miss' ? 'The move played weakened the position and dropped an important advantage.' : undefined,
  },
  {
    name: '>95 words',
    apply: summary => `${summary}${' Keep your pieces coordinated across the board.'.repeat(14)}`,
  },
  {
    name: 'praise label',
    apply: summary => `${summary} That was a brilliant move.`,
  },
  {
    name: 'raw UCI move',
    apply: summary => `${summary} Playing d5c7 fails here.`,
  },
  {
    name: 'wrong piece on square',
    apply: (summary, p) => {
      const positions = allPacketPositions(p)
      const sq = parseSquare('a8')!
      const seen = new Set(positions.map(pos => pos.board.get(sq)?.role).filter(Boolean))
      const wrong = (['queen', 'bishop', 'knight', 'rook'] as const).find(r => !seen.has(r))
      return wrong ? `${summary} That leaves the ${wrong} on a8 exposed.` : undefined
    },
  },
  {
    name: 'invented piece capture',
    apply: (summary, p) => {
      const roles = ['queen', 'rook', 'bishop', 'knight'] as const
      const used = new Set<string>()
      if (p.played?.captured) used.add(p.played.captured)
      if (p.tried?.captured) used.add(p.tried.captured)
      for (const line of [p.best.pv, p.played?.reply ?? [], p.tried?.reply ?? [], p.threat?.line ?? []]) {
        for (const m of line) if (m.captured) used.add(m.captured)
      }
      for (const fen of [p.position.fenBefore, p.best.pv[0]?.fenAfter, p.played?.fenAfter, p.tried?.fenAfter]) {
        const pos = fen ? fromFen(fen) : undefined
        if (!pos) continue
        for (const l of [...looseList(pos, 'white'), ...looseList(pos, 'black')]) used.add(l.role)
      }
      const certText = p.certificates.map(c => c.text).join(' ').toLowerCase()
      const missing = roles.find(r => !used.has(r) && !certText.includes(r))
      return missing ? `${summary} It wins the ${missing} cleanly.` : undefined
    },
  },
  {
    name: 'invented motif',
    apply: (summary, p) => {
      const motifs = new Set(p.certificates.map(c => c.motif).filter(Boolean))
      if (!motifs.has('skewer')) return `${summary} It sets up a skewer.`
      if (!motifs.has('smothered mate')) return `${summary} It sets up a smothered mate.`
      return undefined
    },
  },
]

const rawReports = JSON.parse(readFileSync(REPORTS, 'utf8')) as unknown[]
const reports = rawReports.map(r => validReport(r))
if (reports.some(r => !r)) throw new Error(`${REPORTS}: a report failed validReport`)

let packets = 0
let certified = 0
let certifiedNarratable = 0
let floorCases = 0
let floorPassed = 0
const floorFailures: { fen: string; band: Band; frame: string; violations: string[] }[] = []
const stats = Object.fromEntries(INJECTIONS.map(i => [i.name, { applicable: 0, rejected: 0 }]))

for (const report of reports as EngineReport[]) {
  for (const band of BANDS) {
    const built = buildPacket({ ...report, band })
    if (!built.ok) throw new Error(`packet build failed for ${report.fen}: ${built.error}`)
    const p = built.packet
    packets++
    if (packetProblems(p).length) throw new Error(`packet self-check failed for ${report.fen} (${band})`)

    if (p.meta.certification.status === 'certified') {
      certified++
      if (canNarrate(p)) certifiedNarratable++
    }

    for (const baseFrame of FRAMES) {
      const frame: FrameContext =
        baseFrame.membership === 'set'
          ? { membership: 'set', solvingRef: p.alternatives[0]?.id }
          : baseFrame
      const floor = templateFloor(p, frame)
      const why = floor.find(s => s.slot === 'why')?.text ?? ''
      const fv = validateCoachSummary({ summary: why }, p, frame)
      floorCases++
      if (fv.ok) floorPassed++
      else floorFailures.push({ fen: p.position.fenBefore, band, frame: frame.membership, violations: fv.violations })

      for (const inj of INJECTIONS) {
        const mutated = inj.apply(why, p, frame)
        if (mutated === undefined) continue
        const o = stats[inj.name]!
        o.applicable++
        const iv = validateCoachSummary({ summary: mutated }, p, frame)
        if (!iv.ok) o.rejected++
      }
    }
  }
}

const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(0)}%` : 'n/a')
const lines = [
  `${reports.length} reports x ${BANDS.length} bands = ${packets} packets (${REPORTS})`,
  `certified packets reaching canNarrate: ${certifiedNarratable} / ${certified} (${pct(certifiedNarratable, certified)})`,
  `templateFloor passing validateCoachSummary across all frames: ${floorPassed} / ${floorCases} (${pct(floorPassed, floorCases)})`,
  ...floorFailures.slice(0, 10).map(f => `  FAIL ${f.band} ${f.frame} ${f.fen}: ${f.violations.join('; ')}`),
  'injected hallucinations (rejected / applicable):',
  ...INJECTIONS.map(i => {
    const o = stats[i.name]!
    return `  ${i.name}: ${o.rejected} / ${o.applicable} (${pct(o.rejected, o.applicable)})`
  }),
]

const totals = Object.values(stats).reduce((acc, o) => [acc[0] + o.rejected, acc[1] + o.applicable], [0, 0])
lines.push(`  all: ${totals[0]} / ${totals[1]} (${pct(totals[0], totals[1])})`)
console.log(lines.join('\n'))

const outIdx = process.argv.indexOf('--json')
if (outIdx > 0 && process.argv[outIdx + 1]) {
  writeFileSync(
    process.argv[outIdx + 1]!,
    `${JSON.stringify({ packets, certified, certifiedNarratable, floorCases, floorPassed, floorFailures, injections: stats }, null, 2)}\n`,
  )
}

if (certifiedNarratable < certified || floorPassed < floorCases || totals[0] < totals[1]) {
  process.exit(1)
}
