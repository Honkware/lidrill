import { Chess } from 'chessops/chess'
import { makeFen, parseFen } from 'chessops/fen'
import { parseUci } from 'chessops/util'
import type { CertifiedRun, Engine } from './analysis/engine'
import { db, type Band, type ExplanationRow, type Game, type Profile, type Puzzle } from './db'
import { buildPacket, CERT, dedupeKey, nullMoveFen, packetHash, PROMPT_VERSION, REPORT_SCHEMA, type EngineReport, type Packet, type PuzzleKind } from './server/packet'
import { EXPLAIN_VERSION } from './server/explainVersion'
import { gameState } from './server/gamestate'
import { lineEvalCp, reconcileWithLine } from './server/consistency'
import { clampPonderElo, type PonderPriors } from './server/ponderPriors'
import type { Slot } from './server/render'
import { sha256Hex, solve } from './server/sha256'

// Client side of "Why?": Stockfish certifies the facts here, in
// the browser; lidrill's Worker builds the packet from that report, has the
// narrator word it, checks it, and sends back the four slots in ref form
// with the packet that renders them. Stored per (puzzle, first wrong try,
// solving move) - the solving move selects the explanation frame,
// so it is part of the row key.

export { EXPLAIN_VERSION } from './server/explainVersion'

export interface ExplainContext {
  band: Band
  userElo?: number
  history?: string[] // earlier FENs of the game, for repetition counts
  lineCp?: number // the game's stored eval line at the puzzle position, player's point of view
  weeklyFocusHabit?: string
  opening?: string
  eco?: string
}

export type Progress = (done: number, total: number) => void

const after = (fen: string, ucis: string[]): string => {
  const pos = Chess.fromSetup(parseFen(fen).unwrap()).unwrap()
  for (const u of ucis) pos.play(parseUci(u)!)
  return makeFen(pos.toSetup())
}

export const kindOf = (p: Puzzle): PuzzleKind =>
  p.source === 'lichess' || p.type === 'external' ? 'lichess' : p.alternatives ? 'hold' : p.tag === 'defensive' ? 'defensive' : p.type === 'conversion' ? 'conversion' : p.type === 'hang' ? 'hang' : 'missed-win'

// Bumped when the search settings change: older cached runs are redone
export const CERT_RUN_VERSION = 'certrun/2'

type Job = [name: string, fen: string, multipv: number, budget: number]

const triedKey = (uci: string) => `tried:${uci}`

const isTriedMove = (p: Puzzle, tried?: string): tried is string =>
  !!tried && tried !== p.played && !(p.alternatives ?? [p.solution[0]]).includes(tried)

// Engine lines can run past what the Worker accepts; the packet uses at most 8 plies
const trimRun = (r: CertifiedRun): CertifiedRun => ({
  ...r,
  lines: r.lines.map(l => ({ ...l, pv: l.pv.slice(0, 16) })),
  check: r.check && { ...r.check, pv: r.check.pv.slice(0, 16) },
})

// The searches a puzzle needs: the answer at MultiPV 2, the
// null-move threat at MultiPV 3, the game move at MultiPV 1. One run each:
// the stability check is the same search two iterations earlier.
function jobsFor(p: Puzzle): Job[] {
  const jobs: Job[] = [['best', p.fen, Math.max(CERT.multipv, Math.min(CERT.kMax, (p.alternatives?.length ?? 0) + 1)), CERT.budgetMs.best]]
  const nullFen = nullMoveFen(p.fen)
  if (nullFen) jobs.push(['threat', nullFen, CERT.threatMultipv, CERT.budgetMs.threat])
  if (p.played) jobs.push(['played', after(p.fen, [p.played]), 1, CERT.budgetMs.line])
  return jobs
}

export const hasAllBaseCerts = (p: Puzzle, saved?: { version: string; runs: Record<string, CertifiedRun[]> }): boolean =>
  saved?.version === CERT_RUN_VERSION && jobsFor(p).every(([name]) => !!saved.runs[name]?.length)

export async function hasBaseCerts(p: Puzzle): Promise<boolean> {
  return hasAllBaseCerts(p, await db.certs.get(p.id))
}

export async function hasTriedCert(p: Puzzle, uci: string): Promise<boolean> {
  if (!isTriedMove(p, uci)) return true
  const saved = await db.certs.get(p.id)
  return saved?.version === CERT_RUN_VERSION && !!saved.runs[triedKey(uci)]?.length
}

export async function needsCertJobs(p: Puzzle, tried?: string): Promise<boolean> {
  const saved = await db.certs.get(p.id)
  if (!hasAllBaseCerts(p, saved)) return true
  return isTriedMove(p, tried) ? !saved?.runs[triedKey(tried)]?.length : false
}

// Atomic per-job persistence: parallel workers and background precalculation
// save finished searches without clobbering each other or discarding work on interrupt
async function saveCertJob(puzzleId: string, key: string, run: CertifiedRun): Promise<void> {
  const trimmed = trimRun(run)
  await db.transaction('rw', db.certs, async () => {
    const cur = await db.certs.get(puzzleId)
    const runs: Record<string, CertifiedRun[]> = cur?.version === CERT_RUN_VERSION ? { ...cur.runs } : {}
    runs[key] = [trimmed]
    if (key.startsWith('tried:')) {
      const triedKeys = Object.keys(runs).filter(k => k.startsWith('tried:'))
      while (triedKeys.length > 3) delete runs[triedKeys.shift()!]
    }
    await db.certs.put({ puzzleId, version: CERT_RUN_VERSION, runs, createdAt: Date.now() })
  })
}

type InflightEntry = { promise: Promise<CertifiedRun | undefined>; signal?: AbortSignal }
const inflightJobs = new Map<string, InflightEntry>()
const jobId = (puzzleId: string, key: string) => `${puzzleId}:${key}`

const hasInflightFor = (puzzleId: string): boolean => {
  for (const [k, entry] of inflightJobs) {
    if (k.startsWith(`${puzzleId}:`) && !entry.signal?.aborted) return true
  }
  return false
}

// Side by side across engines, coalescing any search already running for the same puzzle job
async function executeJobs(
  puzzleId: string,
  jobs: Job[],
  engines: Engine[],
  progress: Progress,
  signal?: AbortSignal,
): Promise<Record<string, CertifiedRun[]>> {
  const out: Record<string, CertifiedRun[]> = {}
  const total = jobs.length
  if (!total || signal?.aborted) return out
  let done = 0
  let pending = jobs
  progress(0, total)

  while (pending.length && !signal?.aborted) {
    const joined: [Job, InflightEntry][] = []
    const local: { job: Job; resolve: (r: CertifiedRun | undefined) => void; reject: (e: unknown) => void; promise: Promise<CertifiedRun | undefined> }[] = []

    for (const job of pending) {
      const existing = inflightJobs.get(jobId(puzzleId, job[0]))
      if (existing && !existing.signal?.aborted) {
        joined.push([job, existing])
      } else if (engines.length) {
        let resolve!: (r: CertifiedRun | undefined) => void
        let reject!: (e: unknown) => void
        const promise = new Promise<CertifiedRun | undefined>((res, rej) => {
          resolve = res
          reject = rej
        })
        promise.catch(() => {})
        inflightJobs.set(jobId(puzzleId, job[0]), { promise, signal })
        local.push({ job, resolve, reject, promise })
      }
    }

    let next = 0
    let firstErr: unknown
    const retry: Job[] = []

    const runLocal = async () => {
      if (!local.length) return
      try {
        await Promise.all(
          engines.map(async engine => {
            while (next < local.length && !signal?.aborted) {
              const item = local[next++]
              const [name, fen, multipv, budget] = item.job
              try {
                const run = await engine.certify(fen, { depth: CERT.depth, nodes: CERT.nodesCap, movetime: budget, multipv, clearHash: true, signal })
                if (signal?.aborted || !run.lines.length) {
                  item.resolve(undefined)
                  continue
                }
                const trimmed = trimRun(run)
                await saveCertJob(puzzleId, name, trimmed)
                out[name] = [trimmed]
                progress(++done, total)
                item.resolve(trimmed)
              } catch (err) {
                firstErr ??= err
                item.reject(err)
              }
            }
          }),
        )
      } finally {
        for (const item of local) {
          item.resolve(undefined)
          const k = jobId(puzzleId, item.job[0])
          if (inflightJobs.get(k)?.promise === item.promise) inflightJobs.delete(k)
        }
      }
    }

    const runJoined = Promise.all(
      joined.map(async ([job, entry]) => {
        const run = await entry.promise
        if (signal?.aborted) return
        if (run && run.lines.length) {
          out[job[0]] = [trimRun(run)]
          progress(++done, total)
        } else {
          retry.push(job)
        }
      }),
    )

    await Promise.all([runLocal(), runJoined])
    if (firstErr !== undefined && !signal?.aborted) throw firstErr
    if (!retry.length || !engines.length || signal?.aborted) break

    const saved = await db.certs.get(puzzleId)
    const cached = saved?.version === CERT_RUN_VERSION ? saved.runs : {}
    pending = []
    for (const job of retry) {
      if (cached[job[0]]?.length) {
        out[job[0]] = cached[job[0]].map(trimRun)
        progress(++done, total)
      } else {
        pending.push(job)
      }
    }
  }
  return out
}

// Certify ahead, in idle or solve time: each completed job saves incrementally
export async function precertify(p: Puzzle, engines: Engine[], signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  const saved = await db.certs.get(p.id)
  if (hasAllBaseCerts(p, saved)) return
  const cached = saved?.version === CERT_RUN_VERSION ? saved.runs : {}
  const missing = jobsFor(p).filter(([name]) => !cached[name]?.length)
  if (missing.length) await executeJobs(p.id, missing, engines, () => {}, signal)
}

// Pre-calculate the player's wrong first try immediately when they miss at step 0
export async function precertifyTried(p: Puzzle, uci: string, engines: Engine[], signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || !isTriedMove(p, uci)) return
  const saved = await db.certs.get(p.id)
  if (saved?.version === CERT_RUN_VERSION && saved.runs[triedKey(uci)]?.length) return
  await executeJobs(p.id, [[triedKey(uci), after(p.fen, [uci]), 1, CERT.budgetMs.line]], engines, () => {}, signal)
}

export async function certifyReport(p: Puzzle, engines: Engine[], ctx: ExplainContext, tried: string | undefined, recent: string[], progress: Progress = () => {}): Promise<EngineReport> {
  const saved = await db.certs.get(p.id)
  const cached = saved?.version === CERT_RUN_VERSION ? saved.runs : {}
  const tryIt = isTriedMove(p, tried)
  const jobs: Job[] = [
    ...jobsFor(p).filter(([name]) => !cached[name]?.length),
    ...(tryIt && !cached[triedKey(tried)]?.length ? [[triedKey(tried), after(p.fen, [tried]), 1, CERT.budgetMs.line] as Job] : []),
  ]
  const fresh = jobs.length ? await executeJobs(p.id, jobs, engines, progress) : {}
  const out = Object.fromEntries(Object.entries({ ...cached, ...fresh }).map(([k, v]) => [k, v.map(trimRun)]))
  const triedRuns = tryIt ? out[triedKey(tried)] ?? out.tried : undefined
  return {
    schema: REPORT_SCHEMA,
    fen: p.fen,
    history: ctx.history?.slice(-600),
    lineCp: ctx.lineCp,
    solution: p.solution,
    holding: p.alternatives,
    kind: kindOf(p),
    band: ctx.band,
    themes: p.themes,
    opening: ctx.opening,
    eco: ctx.eco,
    best: out.best,
    threat: out.threat,
    played: p.played && out.played ? { uci: p.played, runs: out.played } : undefined,
    tried: tryIt && triedRuns ? { uci: tried, runs: triedRuns } : undefined,
    habit: { weeklyFocus: ctx.weeklyFocusHabit, recent },
  }
}

// The proof of work for the request, in slices so the page stays responsive
async function proof(body: string): Promise<string> {
  const res = await fetch('/api/challenge')
  if (!res.ok) throw new Error(`Failed to explain: the challenge returned HTTP ${res.status}.`)
  const c = (await res.json()) as { nonce: string; exp: number; bits: number; sig: string }
  const hash = sha256Hex(body)
  for (let start = 0; start < 1 << 24; start += 4096) {
    const found = solve(c.nonce, hash, c.bits, 4096, start)
    if (found !== undefined) return `${c.nonce}.${c.exp}.${c.bits}.${c.sig}.${found}`
    await new Promise(r => setTimeout(r, 0))
  }
  throw new Error('Failed to explain: no proof of work found for the challenge.')
}

// A request with its proof of work. A challenge is tied to the address it
// was issued to, so a 401 gets one more try with a new challenge: a phone
// that changed network between the two requests shouldn't have to be asked
// to tap again.
async function send(path: string, body: string): Promise<Response> {
  const post = async () => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-lidrill-proof': await proof(body) }, body })
  const res = await post()
  return res.status === 401 ? post() : res
}

// Fire-and-forget packet upload: after a certification the
// report goes to the packet store so the slim /api/explain can serve the
// position without the engine chain. Failures change nothing - the next
// build retries, and KV dedupe makes repeats harmless. Resolves to whether
// the packet is stored (true includes the already-stored dedupe hit).
export function uploadPacket(report: EngineReport): Promise<boolean> {
  const body = JSON.stringify({ ...report, tier: 'client-lite' })
  return (async () => {
    try {
      const res = await send('/api/packet', body)
      return res.ok
    } catch {
      return false
    }
  })()
}

// Which habits the packet build should avoid repeating: the three newest
// explanations' habit ids, oldest first (rows without a habit carry null)
export const recentHabits = async (): Promise<string[]> =>
  (await db.explanations.orderBy('createdAt').reverse().limit(3).toArray()).map(e => e.habitId).filter((h): h is string => !!h).reverse()

// The sync-time build: from the cached certification runs
// (no new engine work when precertify already covered the puzzle) build the
// report and upload it. Returns whether the packet is stored.
export async function uploadPacketFor(p: Puzzle, engines: Engine[]): Promise<boolean> {
  const saved = await db.certs.get(p.id)
  if (!hasAllBaseCerts(p, saved)) return false
  const game = p.gameId ? await db.games.get(p.gameId) : undefined
  const ctx = await contextFor(p, game)
  const report = await certifyReport(p, engines, ctx, undefined, await recentHabits())
  return uploadPacket(report)
}

const WEEK = 7 * 24 * 3600 * 1000

const bestRatingFromProfile = (profile?: Profile): number | undefined =>
  profile?.ratings?.rapid?.rating ?? profile?.ratings?.classical?.rating ?? profile?.ratings?.blitz?.rating

// What the packet needs from the rest of the app: the band, the player's
// rating for Ponder priors, the game's earlier positions (repetitions), its
// opening, and the weekly focus as a habit when the week's journal says
// hanging pieces are the leak
export async function contextFor(p: Puzzle, game?: Game): Promise<ExplainContext> {
  const profile = await db.profile.get('me')
  const band = profile?.band ?? 'beginner'
  const userElo = clampPonderElo(game?.rating || bestRatingFromProfile(profile), band)
  const history: string[] = []
  if (game && p.ply > 1) {
    const pos = Chess.default()
    history.push(makeFen(pos.toSetup()))
    for (const m of game.moves.slice(0, p.ply - 2)) {
      pos.play(parseUci(m.uci)!)
      history.push(makeFen(pos.toSetup()))
    }
  }
  const week = await db.journal.where('at').above(Date.now() - WEEK).toArray()
  const hangs = week.filter(j => j.hung).length
  const weeklyFocusHabit = week.length >= 3 && hangs / week.length >= 0.3 ? 'habit:blunder-check' : undefined
  // The game's own stored eval line at the puzzle position, so the
  // packet can be reconciled against what the review screen already shows
  const lineCp = game ? lineEvalCp(game, p.ply) : undefined
  return { band, userElo, history, lineCp, weeklyFocusHabit, opening: game?.opening, eco: game?.eco }
}

export const rowId = (puzzleId: string, tried?: string, solved?: string) => `${puzzleId}|${tried ?? ''}|${solved ?? ''}`

export const isCurrent = (e: ExplanationRow | undefined, band: Band, userElo?: number): e is ExplanationRow =>
  !!e &&
  !e.floor &&
  e.version === EXPLAIN_VERSION &&
  e.band === band &&
  e.promptVersion === PROMPT_VERSION &&
  (userElo === undefined || e.userElo === undefined || e.userElo === userElo)

export interface ExplainResult {
  slots: Slot[]
  packet: Packet
  floor: boolean
  ponder?: PonderPriors
}

interface ExplainResponse {
  slots?: Slot[]
  packet?: Packet
  ponder?: PonderPriors
  source?: string
  version?: number
  models?: string[]
  error?: string
}

// The slim shape: one cheap request carrying only the
// packet reference. A miss, a band/tried mismatch, or any failure resolves
// undefined and the caller falls back to the certify-and-POST path - the
// legacy path is the safety net, not a parallel code path. `solved` is the
// move that solved the puzzle: the Worker frames the explanation by it
// And the cache key carries it.
async function explainSlim(p: Puzzle, band: Band, tried: string | undefined, solved?: string, userElo?: number): Promise<ExplainResponse | undefined> {
  try {
    const hash = await packetHash({ fen: p.fen, solution: p.solution, band })
    const body = JSON.stringify({
      v: 2,
      packetHash: hash,
      band,
      ...(userElo !== undefined ? { userElo } : {}),
      ...(tried ? { tried } : {}),
      ...(solved ? { solved } : {}),
    })
    const res = await send('/api/explain', body)
    if (!res.ok) return undefined
    const data = (await res.json()) as ExplainResponse
    return data.slots && data.packet && data.source === 'model' ? data : undefined
  } catch {
    return undefined
  }
}

export async function explain(
  p: Puzzle,
  engines: Engine[],
  ctx: ExplainContext,
  tried?: string,
  progress?: Progress,
  solved?: string,
  onPacket?: (packet: Packet) => void,
): Promise<ExplainResult> {
  const id = rowId(p.id, tried, solved)
  const saved = await db.explanations.get(id)
  if (isCurrent(saved, ctx.band, ctx.userElo)) return { slots: saved.slots, packet: saved.packet, floor: saved.floor, ponder: saved.ponder }
  const recent = await recentHabits()

  // Slim first only when no local runs are cached/in-flight and no tried move is set
  // (v2 always 404s on tried)
  const savedCert = await db.certs.get(p.id)
  const hasCert = hasAllBaseCerts(p, savedCert)
  if (tried === undefined && !hasCert && !hasInflightFor(p.id)) {
    const slim = await explainSlim(p, ctx.band, tried, solved, ctx.userElo)
    if (slim) return storeRow(id, p, ctx, tried, slim)
  }

  // Certify locally, emit the packet immediately so board arrows appear right away, then ask the Worker
  if (!engines.length && (await needsCertJobs(p, tried)) && !hasInflightFor(p.id)) throw new Error("Failed to explain: Stockfish isn't loaded yet.")
  const report = await certifyReport(p, engines, ctx, tried, recent, progress)
  const built = buildPacket(report)
  if (built.ok) {
    const pkt = ctx.lineCp !== undefined ? reconcileWithLine(built.packet, ctx.lineCp) : built.packet
    pkt.meta.packetHash = await packetHash({ fen: report.fen, solution: report.solution, band: report.band })
    onPacket?.(pkt)
  }

  const body = JSON.stringify({ ...report, ...(ctx.userElo !== undefined ? { userElo: ctx.userElo } : {}), ...(solved ? { solved } : {}) })
  const res = await send('/api/explain', body)
  const data = (await res.json().catch(() => ({}))) as ExplainResponse
  if (!res.ok || !data.slots || !data.packet || data.source !== 'model') {
    throw new Error(data.error ?? `Failed to explain: the server returned HTTP ${res.status}${res.ok ? ' with no explanation' : ''}.`)
  }
  return storeRow(id, p, ctx, tried, data)
}

async function storeRow(id: string, p: Puzzle, ctx: ExplainContext, tried: string | undefined, data: ExplainResponse): Promise<ExplainResult> {
  const row: ExplanationRow = {
    id,
    puzzleId: p.id,
    tried,
    dedupeKey: dedupeKey({ fen: p.fen, occurrenceCount: gameState(Chess.fromSetup(parseFen(p.fen).unwrap()).unwrap(), ctx.history).occurrenceCount, band: ctx.band, kind: kindOf(p) }),
    packetHash: data.packet!.meta.packetHash,
    band: ctx.band,
    slots: data.slots!,
    floor: data.source !== 'model',
    models: Array.isArray(data.models) ? data.models.slice(0, 5).map(String) : undefined,
    certTier: data.packet!.meta.certification.tier ?? 'client-lite',
    promptVersion: data.packet!.meta.promptVersion,
    version: data.version ?? EXPLAIN_VERSION,
    habitId: data.packet!.didactic.habitSlotId,
    ponder: data.ponder,
    userElo: data.ponder?.userElo ?? ctx.userElo,
    createdAt: Date.now(),
    packet: data.packet!,
  }
  await db.explanations.put(row)
  return { slots: row.slots, packet: row.packet, floor: row.floor, ponder: row.ponder }
}
