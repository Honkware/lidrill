// @vitest-environment node
// Manual gate run:
//   GATE7=1 OPENROUTER_API_KEY=... bunx vitest run src/server/frames-gate.test.ts

import { createRequire } from 'node:module'
import { readFileSync, writeFileSync } from 'node:fs'
import { it } from 'vitest'
import { Engine, type UciEngine } from '../analysis/engine'
import { templateFloor } from './floor'
import { narrate, type Narration } from './narrate'
import { openRouter } from './openrouter'
import { buildPacket, validReport, type EngineReport, type EngineRun, type Packet } from './packet'
import { renderText, SLOTS, type Slot } from './render'
import { words } from './readability'
import { validateCoachSummary, type FrameContext } from './slots'

const BAND = 'club'
const require = createRequire(import.meta.url)
const reports = JSON.parse(readFileSync('src/server/fixtures/gate-reports.json', 'utf8')) as unknown[]

const packetOf = (raw: unknown): Packet | undefined => {
  const r = validReport(JSON.parse(JSON.stringify({ ...(raw as object), band: BAND })))
  if (!r) return undefined
  const b = buildPacket(r)
  return b.ok ? b.packet : undefined
}

const built = reports.flatMap(raw => {
  const p = packetOf(raw)
  return p ? [p] : []
})

const show = (label: string, p: Packet, slots: Slot[], n: Narration, frame: FrameContext) => {
  const text = renderText(slots, p)
  const why = slots.find(s => s.slot === 'why')?.text ?? ''
  const lints = validateCoachSummary({ summary: why }, p, frame).violations
  console.log(`\n=== ${label} ===`)
  console.log(`band: ${BAND} · frame: ${n.frame} · source: ${n.source}${n.reason ? ` (${n.reason})` : ''} · models: [${n.models.join(', ')}] · calls: ${n.calls} · cost: $${n.cost.toFixed(5)}`)
  if (lints.length) console.log(`lints fired: ${lints.join(' | ')}`)
  if (n.draftLints !== undefined) console.log(`draft lints: ${n.draftLints.length ? n.draftLints.join(' | ') : '(none - draft validated clean)'}`)
  if (n.summary) console.log(`summary: ${n.summary}`)
  for (const name of SLOTS) {
    const t = text[name]
    if (t === undefined) continue
    console.log(`${name} (${words(t).length} words): ${t}`)
  }
  return {
    label,
    frame: n.frame,
    source: n.source,
    reason: n.reason,
    cost: n.cost,
    models: n.models,
    calls: n.calls,
    lints,
    draftLints: n.draftLints,
    summary: n.summary,
    text,
    words: Object.fromEntries(SLOTS.map(s => [s, words(text[s] ?? '').length])),
  }
}

it.runIf(process.env.GATE7)('gate: one corpus mate position, three frames', async () => {
  const key = process.env.OPENROUTER_API_KEY!
  if (!key) throw new Error('OPENROUTER_API_KEY is required for gate')
  const call = openRouter(key)
  const results: unknown[] = []
  let total = 0

  const mate = built.find(x => x.best.mateIn !== null)!
  console.log(`PART A - corpus position: ${mate.position.fenBefore}`)
  console.log(`best: ${mate.best.san} (${mate.best.uci}, mate in ${mate.best.mateIn}) · acceptanceSet: [${mate.acceptanceSet.join(', ')}] · threat: ${mate.threatStatus} · certification: ${mate.meta.certification.status}`)
  const corpusRuns: { label: string; move?: string; membership: 'best' | 'set' | 'miss' }[] = [
    { label: 'best', move: mate.best.uci, membership: 'best' },
    { label: 'also-good (injected)', move: mate.alternatives[0]?.uci, membership: 'set' },
    { label: 'miss', move: mate.alternatives.at(-1)?.uci, membership: 'miss' },
  ]
  for (const run of corpusRuns) {
    const frame: FrameContext = {
      membership: run.membership,
      solvingRef: run.move && run.move !== mate.best.uci ? (mate.alternatives.find(a => a.uci === run.move)?.id ?? undefined) : 'best',
    }
    const n = await narrate(mate, call, { move: run.move, membership: run.membership })
    total += n.cost
    results.push(show(`${run.label} - solving move ${run.move ?? 'none'}`, mate, n.slots, n, frame))
  }

  console.log('\nPART B - live certification: back-rank mate-in-1, two mating holds')
  const sf = await require('stockfish')('lite-single')
  const uci: UciEngine = { send: c => sf.sendCommand(c), onLine: l => (sf.listener = l) }
  const engine = new Engine(uci)
  const fen = '6k1/5ppp/8/8/8/8/8/R2Q2K1 w - - 0 1'
  const toRaw = (rs: { eval: { cp?: number; mate?: number }; pv: string[] }[]): EngineRun['lines'] =>
    rs.map(r => ({ pv: r.pv.slice(0, 16), eval: r.eval.mate !== undefined ? { type: 'mate' as const, value: r.eval.mate } : { type: 'cp' as const, value: r.eval.cp ?? 0 } }))
  const run1 = await engine.searchLines(fen, 24, 4)
  sf.sendCommand('setoption name Clear Hash')
  const run2 = await engine.searchLines(fen, 24, 4)
  const mates = [...new Set([...run1, ...run2].filter(r => r.eval.mate !== undefined && r.eval.mate > 0).map(r => r.pv[0]))].slice(0, 2)
  if (mates.length < 2) throw new Error(`expected two mating moves, got [${mates.join(', ')}]`)
  const report: EngineReport = {
    schema: 'lidrill-report/1',
    fen,
    solution: [mates[0]!],
    holding: mates,
    kind: 'hold',
    band: BAND,
    best: [
      { lines: toRaw(run1), depth: 24, nodes: 1_000_000, capped: false },
      { lines: toRaw(run2), depth: 24, nodes: 1_000_000, capped: false },
    ],
    habit: { recent: [] },
  }
  const built2 = buildPacket(report)
  if (!built2.ok) throw new Error(built2.error)
  const p2 = built2.packet
  if (p2.acceptanceSet.length < 2) throw new Error('the live certification did not produce a two-member acceptance set')
  const setMove = p2.acceptanceSet[1]!
  const wrong = p2.alternatives.find(a => !p2.acceptanceSet.includes(a.uci))?.uci ?? 'a1b1'
  const liveRuns: { label: string; move?: string; membership: 'best' | 'set' | 'miss' }[] = [
    { label: 'best', move: p2.best.uci, membership: 'best' },
    { label: 'also-good', move: setMove, membership: 'set' },
    { label: 'miss', move: wrong, membership: 'miss' },
  ]
  for (const run of liveRuns) {
    const frame: FrameContext = {
      membership: run.membership,
      solvingRef: run.move && run.move !== p2.best.uci ? (p2.alternatives.find(a => a.uci === run.move)?.id ?? undefined) : 'best',
    }
    const n = await narrate(p2, call, { move: run.move, membership: run.membership })
    total += n.cost
    results.push(show(`${run.label} - solving move ${run.move ?? 'none'}`, p2, n.slots, n, frame))
  }

  let floorClean = true
  for (const q of built) {
    const why = templateFloor(q).find(s => s.slot === 'why')?.text ?? ''
    if (!validateCoachSummary({ summary: why }, q).ok) floorClean = false
  }
  console.log(`\nfloor validation across ${built.length} corpus packets: ${floorClean ? 'CONFIRMED' : 'BROKEN'}`)
  console.log(`total narrator cost: $${total.toFixed(5)}`)
  writeFileSync('gate7-out.json', JSON.stringify({ band: BAND, totalCost: total, results }, null, 2))
}, 30 * 60_000)
