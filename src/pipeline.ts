import { bookFor } from './analysis/book'
import { Engine, workerEngine } from './analysis/engine'
import { eachWithEngine, runQueue, type Progress } from './analysis/queue'
import { shared } from './analysis/shared'
import { addMissing, db, type Game, type Profile, type Puzzle } from './db'
import { fetchAccount } from './lichess/api'
import { failedPuzzles, fetchActivity, fetchDashboard, fetchThemePuzzles, snapshot, weakThemes } from './lichess/puzzles'
import { journalFor, worst5Cutoff } from './metrics'
import { BAND_DEFAULTS, computeBand } from './profile'
import { findPractice } from './practice'
import { maiaFindable } from './puzzles/findable'
import { GENERATOR_VERSION, generatePuzzles, SOLUTION_PLIES_CAP } from './puzzles/generate'
import { calibrate } from './report'
import { SignInExpired } from './sync/lichess'
import { sync } from './sync/sync'
import { DAILY_CAP, dueQueue, inDeck, savePuzzles } from './train'
import { hasBaseCerts, hasTriedCert, precertify, precertifyTried, uploadPacketFor } from './explain'

export interface Accounts {
  lichessUser?: string
  lichessToken?: string
  chesscomUser?: string
}

// One engine for interactive use (drills), and a pool for background
// analysis: each pool engine takes whole games, so results match a single
// engine while using more of the device's cores. One core is left free for
// the page; four is plenty and keeps phones from cooking.
let engine: Engine | undefined
export const getEngine = () => (engine ??= new Engine(() => workerEngine()))
export const warmEngine = () => getEngine().ready().catch(() => {})

// Engines for "Why?" certification, apart from the drill's and the analysis
// pool's so neither waits behind a certification: up to three
// single-threaded workers that take a puzzle's searches side by side
let certEngines: Engine[] | undefined
export const getCertEngines = () => (certEngines ??= Array.from({ length: Math.min(3, poolSize()) }, () => new Engine(() => workerEngine())))

let pool: Engine[] | undefined
export const poolSize = () => Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1))
const getPool = () => (pool ??= Array.from({ length: poolSize() }, () => new Engine(workerEngine())))

// Merges into the stored profile and recomputes the band. A band change
// re-defaults the thresholds and is logged in bandHistory.
export async function saveProfile(patch: Partial<Omit<Profile, 'id'>>): Promise<Profile> {
  const old = await db.profile.get('me')
  const merged = { ...old, ...patch }
  const band = computeBand(await db.games.toArray(), merged.ratings)
  const keep = old?.band === band
  const profile: Profile = {
    ...merged,
    id: 'me',
    band,
    bandHistory: keep ? old.bandHistory : [...(old?.bandHistory ?? []), { band, at: Date.now() }],
    swingThresholdCp: keep ? old.swingThresholdCp : BAND_DEFAULTS[band].swingThresholdCp,
    marginCp: keep ? old.marginCp : BAND_DEFAULTS[band].marginCp,
  }
  await db.profile.put(profile)
  return profile
}

// A different Lichess account signed in on this browser. Its games aren't
// ours, so drop the old account's games and puzzles; Chess.com data stays.
export async function forgetLichessAccount(): Promise<void> {
  await db.transaction('rw', [db.games, db.puzzles, db.syncState, db.journal, db.liPuzzle, db.profile, db.practice, db.explanations], async () => {
    await db.practice.filter(p => p.gameId.startsWith('lichess:')).delete()
    await db.explanations.filter(e => e.puzzleId.startsWith('lichess:')).delete()
    await db.games.where('site').equals('lichess').delete()
    await db.puzzles.filter(p => p.gameId.startsWith('lichess:') || p.source === 'lichess').delete()
    await db.journal.filter(j => j.gameId.startsWith('lichess:')).delete()
    await db.syncState.delete('lichess')
    await db.liPuzzle.clear()
    const old = await db.profile.get('me')
    if (old) await db.profile.put({ ...old, ratings: undefined, weakThemes: undefined, puzzleActivityAt: undefined })
  })
}

const NINETY_DAYS = 90 * 24 * 3600 * 1000

// Ratings, puzzle dashboard and failed puzzles. None of it is needed to
// train, so anything but an expired sign-in is skipped quietly.
async function refreshLichess(token: string, now: Date): Promise<Partial<Profile>> {
  const patch: Partial<Profile> = {}
  const quietly = async (f: () => Promise<void>) => {
    try {
      await f()
    } catch (e) {
      if (e instanceof SignInExpired) throw e
      console.warn(e)
    }
  }
  await quietly(async () => {
    patch.ratings = (await fetchAccount(token)).perfs
  })
  await quietly(async () => {
    const dash = await fetchDashboard(token)
    await db.liPuzzle.put(snapshot(dash, now))
    patch.weakThemes = weakThemes(dash)
  })
  await quietly(async () => {
    const old = await db.profile.get('me')
    const since = old?.puzzleActivityAt ?? +now - NINETY_DAYS
    const activity = await fetchActivity(token, since + 1)
    await addMissing(db.puzzles, failedPuzzles(activity, now))
    // Solved on Lichess since: retire the ones not yet started here
    const solved = activity.filter(a => a.win).map(a => `lichess:${a.puzzle.id}`)
    await db.puzzles.where('id').anyOf(solved).filter(p => p.card.reps === 0 && inDeck(p)).delete()
    patch.puzzleActivityAt = Math.max(since, ...activity.map(a => a.date))
  })
  return patch
}

// When the player's own puzzles won't cover the next week, top up with new
// Lichess puzzles in their weak themes. The queue keeps
// these to 30% of a day; this only makes sure some exist.
async function topUpExternal(token: string, profile: Profile, now: Date): Promise<void> {
  const themes = profile.weakThemes?.map(t => t.theme) ?? []
  if (!themes.length) return
  const week = new Date(+now + 7 * 24 * 3600 * 1000)
  const supply = await db.puzzles.where('card.due').belowOrEqual(week).filter(inDeck).count()
  const unseen = await db.puzzles.filter(p => p.source === 'lichess' && p.card.reps === 0).count()
  if (supply >= 7 * DAILY_CAP || unseen >= 30) return
  for (const theme of themes.slice(0, 3)) {
    try {
      const puzzles = await fetchThemePuzzles(token, theme, 5)
      await addMissing(db.puzzles, puzzles)
    } catch (e) {
      if (e instanceof SignInExpired) throw e
      console.warn(e)
    }
  }
}

// Journal entries for every analyzed game. Re-run when the band changes,
// since the hang definition depends on it; notes and confirmations stay.
export async function rebuildJournal(profile: Profile): Promise<void> {
  const games = await db.games.filter(g => g.analyzedAt !== undefined && g.site !== 'maia').toArray()
  const cutoff = worst5Cutoff(games)
  const old = new Map((await db.journal.toArray()).map(j => [j.gameId, j]))
  await db.journal.bulkPut(games.map(g => journalFor(g, profile.band, cutoff, old.get(g.id))))
}

// New drill positions only: stored ones keep their streaks
async function addPractice(games: Game[]): Promise<void> {
  await addMissing(db.practice, games.flatMap(findPractice))
}

const genOptsFor = (profile: Profile) => ({ swingThresholdCp: profile.swingThresholdCp, marginCp: profile.marginCp, depth: 18, maxSolutionMoves: 3, band: profile.band, findable: maiaFindable() })

// Analyzes every game that has no evals yet and makes its puzzles, journal
// entry and drill positions. Run by a sync after the fetch, and on its own
// after a game against Maia, which needs nothing from the game sites.
export async function analyzePending(profile: Profile, token: string | undefined, onProgress: (p: Progress) => void, signal: AbortSignal): Promise<void> {
  // The Advanced hang depends on all analyzed games, so it's refreshed as
  // games come in and the journal is redone at the end
  let cutoff = worst5Cutoff(await db.games.filter(g => g.analyzedAt !== undefined).toArray())
  let sinceCutoff = 0
  const genOpts = genOptsFor(profile)
  await runQueue(getPool(), { depth: 14, bookPlies: bookFor(token), shared: shared() }, onProgress, signal, async (game, eng) => {
    await savePuzzles(await generatePuzzles(game, eng, genOpts), false)
    await db.games.update(game.id, { puzzlesVersion: GENERATOR_VERSION })
    if (profile.band === 'advanced' && ++sinceCutoff >= 10) {
      cutoff = worst5Cutoff(await db.games.filter(g => g.analyzedAt !== undefined).toArray())
      sinceCutoff = 0
    }
    // The streak and the weekly report are about rated games, so games
    // against Maia get puzzles and drills but no journal entry
    if (game.site !== 'maia') await db.journal.put(journalFor(game, profile.band, cutoff, await db.journal.get(game.id)))
    await addPractice([game])
  })
  if (profile.band === 'advanced') await rebuildJournal(profile)
}

export async function syncAndAnalyze(
  accounts: Accounts,
  onStatus: (s: string) => void,
  onProgress: (p: Progress) => void,
  signal: AbortSignal,
): Promise<void> {
  const now = new Date()
  onStatus('Fetching games...')
  const added = await sync(accounts)
  // Chess.com's name for no opening, kept by imports before it was dropped
  await db.games.filter(g => g.opening === 'Undefined').modify({ opening: '' })
  const lichess = accounts.lichessToken ? await refreshLichess(accounts.lichessToken, now) : {}
  const before = await db.profile.get('me')
  let profile = await saveProfile({ lichessUser: accounts.lichessUser, chesscomUser: accounts.chesscomUser, ...lichess })
  const calibrated = calibrate(profile, await db.reviews.toArray(), now)
  if (calibrated) await db.profile.put((profile = calibrated))
  if (before?.band !== profile.band || !(await db.journal.count())) await rebuildJournal(profile)
  if (!(await db.practice.count())) await addPractice(await db.games.filter(g => g.analyzedAt !== undefined).toArray())
  if (accounts.lichessToken) await topUpExternal(accounts.lichessToken, profile, now)

  onStatus(`Added ${added.lichess + added.chesscom} games. Analyzing...`)
  // Over the band cap a line is replay material, not a puzzle - drop
  // stored own-game puzzles the current band would never have generated.
  // A buried one keeps its row, or a later band could make it again.
  const plyCap = SOLUTION_PLIES_CAP[profile.band]
  await db.puzzles.filter(p => p.source === 'own' && p.solution.length > plyCap && inDeck(p)).delete()
  // Drop unreviewed multi-answer hold puzzles replaced by single-answer generation
  await db.puzzles.filter(p => p.source !== 'lichess' && !!p.alternatives?.length && p.card.reps === 0 && inDeck(p)).delete()
  await analyzePending(profile, accounts.lichessToken, onProgress, signal)
  const genOpts = genOptsFor(profile)

  // Games analyzed by an older generator get another look; puzzles they
  // already have keep their schedule
  const stale = (await db.games.filter(g => g.analyzedAt !== undefined && (g.puzzlesVersion ?? 1) < GENERATOR_VERSION).toArray()).sort(
    (a, b) => b.playedAt - a.playedAt,
  )
  let rechecked = 0
  await eachWithEngine(
    stale,
    getPool(),
    async (game, eng) => {
      onStatus(`Rechecking analyzed games for puzzles, ${++rechecked} of ${stale.length}...`)
      const found = await generatePuzzles(game, eng, genOpts)
      const foundIds = new Set(found.map(p => p.id))
      await db.puzzles
        .where('gameId')
        .equals(game.id)
        .filter(p => p.source !== 'lichess' && p.card.reps === 0 && inDeck(p) && !foundIds.has(p.id))
        .delete()
      const existing = await db.puzzles.bulkGet(found.map(p => p.id))
      await db.puzzles.bulkPut(found.filter((_, i) => !existing[i] || (existing[i].card.reps === 0 && !existing[i].buried)))
      await db.games.update(game.id, { puzzlesVersion: GENERATOR_VERSION })
    },
    signal,
  )
  if (signal.aborted) return
  onStatus('Synced.')
}

// "Why?" waits for nobody: background certification pauses while one runs
let explaining = 0
export const isExplaining = () => explaining > 0
const explainingListeners = new Set<(active: boolean) => void>()
export function onExplaining(cb: (active: boolean) => void): () => void {
  explainingListeners.add(cb)
  return () => {
    explainingListeners.delete(cb)
  }
}
function notifyExplaining(active: boolean) {
  for (const cb of explainingListeners) {
    try {
      cb(active)
    } catch (e) {
      // ignore: one failing listener must not skip the remaining subscribers
      console.warn(e)
    }
  }
}

export interface ExplainingOptions {
  puzzleId?: string
  needsEngine?: boolean
}

type PrefetchTask = {
  puzzle: Puzzle
  tried?: string
  upload?: boolean
  signal?: AbortSignal
  engines?: Engine[]
  onDone?: () => void
}

type ActivePrefetch = {
  puzzleId: string
  tried?: string
  signal?: AbortSignal
  task: PrefetchTask
  controller: AbortController
}

const urgentQueue: PrefetchTask[] = []
let dueQueueTasks: PrefetchTask[] = []
let activeTask: ActivePrefetch | undefined
let schedulerRunning: Promise<void> | undefined
const wakeResolvers: (() => void)[] = []

function wakeScheduler() {
  while (wakeResolvers.length) wakeResolvers.shift()!()
}

function waitForWake(): Promise<void> {
  return new Promise(resolve => wakeResolvers.push(resolve))
}

function prefetchEngines(override?: Engine[]): Engine[] {
  if (override) return override
  if (certEngines) return certEngines
  return typeof Worker === 'undefined' ? [] : getCertEngines()
}

function ensureScheduler() {
  if (!schedulerRunning) {
    schedulerRunning = runScheduler().finally(() => {
      schedulerRunning = undefined
      if (urgentQueue.length || dueQueueTasks.length) ensureScheduler()
    })
  }
  wakeScheduler()
}

async function runScheduler(): Promise<void> {
  while (urgentQueue.length || dueQueueTasks.length) {
    while (explaining > 0) await waitForWake()
    if (!urgentQueue.length && !dueQueueTasks.length) return

    const fromUrgent = urgentQueue.length > 0
    const task = fromUrgent ? urgentQueue[0] : dueQueueTasks.shift()!
    if (task.signal?.aborted) {
      if (fromUrgent) {
        const idx = urgentQueue.indexOf(task)
        if (idx >= 0) urgentQueue.splice(idx, 1)
      }
      task.onDone?.()
      continue
    }

    const engines = prefetchEngines(task.engines)
    if (!engines.length) {
      if (fromUrgent) {
        const idx = urgentQueue.indexOf(task)
        if (idx >= 0) urgentQueue.splice(idx, 1)
      }
      task.onDone?.()
      continue
    }

    const alreadyCached = task.tried
      ? await hasTriedCert(task.puzzle, task.tried)
      : await hasBaseCerts(task.puzzle)
    if (alreadyCached) {
      if (fromUrgent) {
        const idx = urgentQueue.indexOf(task)
        if (idx >= 0) urgentQueue.splice(idx, 1)
      }
      task.onDone?.()
      continue
    }

    const controller = new AbortController()
    const abortFromCaller = () => controller.abort()
    task.signal?.addEventListener('abort', abortFromCaller, { once: true })
    activeTask = {
      puzzleId: task.puzzle.id,
      tried: task.tried,
      signal: task.signal,
      task,
      controller,
    }

    try {
      if (task.tried) {
        await precertifyTried(task.puzzle, task.tried, engines, controller.signal)
      } else {
        await precertify(task.puzzle, engines, controller.signal)
        if (!controller.signal.aborted && task.upload && !task.signal?.aborted) {
          void uploadPacketFor(task.puzzle, engines)
        }
      }
    } catch (e) {
      // ignore: background prefetch failure on one puzzle must not stall later ones
      console.warn(e)
    } finally {
      activeTask = undefined
      task.signal?.removeEventListener('abort', abortFromCaller)
    }

    const preempted = controller.signal.aborted
    if (fromUrgent) {
      if (!preempted || task.signal?.aborted) {
        const idx = urgentQueue.indexOf(task)
        if (idx >= 0) urgentQueue.splice(idx, 1)
        task.onDone?.()
      }
    } else if (preempted && !task.signal?.aborted) {
      dueQueueTasks.unshift(task)
    } else {
      task.onDone?.()
    }
  }
}

export async function whileExplaining<T>(f: () => Promise<T>, opts?: ExplainingOptions): Promise<T> {
  const needsEngine = opts?.needsEngine ?? true
  ++explaining
  try {
    if (explaining === 1) notifyExplaining(true)
    // Only stop lower-priority background work on a different puzzle; clicking
    // "Why?" on the puzzle currently being precalculated coalesces onto its
    // in-flight Stockfish searches without losing progress.
    if (needsEngine && activeTask && activeTask.puzzleId !== opts?.puzzleId) {
      activeTask.controller.abort()
    }
    return await f()
  } finally {
    if (--explaining === 0) {
      notifyExplaining(false)
      wakeScheduler()
    }
  }
}

// Prioritizes the active puzzle first, then the next 1-2 queued puzzles
export function prefetchPuzzles(puzzles: Puzzle[], engines?: Engine[]): void {
  const seen = new Set<string>()
  const list: Puzzle[] = []
  for (const p of puzzles) {
    if (!p?.id || p.id.startsWith('sample:') || seen.has(p.id)) continue
    seen.add(p.id)
    list.push(p)
    if (list.length >= 3) break
  }
  if (!list.length) return
  if (!prefetchEngines(engines).length) return

  const headId = list[0].id
  const headTried = urgentQueue.filter(t => t.tried && t.puzzle.id === headId)
  const keepActiveHead = activeTask && activeTask.puzzleId === headId && !activeTask.tried ? activeTask.task : undefined
  const baseTasks = list.map((puzzle, i) => (i === 0 && keepActiveHead ? keepActiveHead : { puzzle, engines }))

  urgentQueue.length = 0
  if (keepActiveHead) {
    urgentQueue.push(baseTasks[0], ...headTried, ...baseTasks.slice(1))
  } else {
    urgentQueue.push(...headTried, ...baseTasks)
  }

  if (activeTask && activeTask.puzzleId !== headId) {
    activeTask.controller.abort()
  }
  ensureScheduler()
}

// Starts refutation search for a player's wrong first try immediately on miss
export function prefetchTried(puzzle: Puzzle, uci: string, engines?: Engine[]): void {
  if (!puzzle?.id || puzzle.id.startsWith('sample:')) return
  if (!prefetchEngines(engines).length) return
  if (activeTask?.puzzleId === puzzle.id && activeTask.tried === uci) return
  if (urgentQueue.some(t => t.puzzle.id === puzzle.id && t.tried === uci)) return

  const task: PrefetchTask = { puzzle, tried: uci, engines }
  if (activeTask?.puzzleId === puzzle.id && !activeTask.tried) {
    const activeIdx = urgentQueue.indexOf(activeTask.task)
    urgentQueue.splice(activeIdx >= 0 ? activeIdx + 1 : 0, 0, task)
  } else {
    urgentQueue.unshift(task)
    if (activeTask && activeTask.puzzleId !== puzzle.id) {
      activeTask.controller.abort()
    }
  }
  ensureScheduler()
}

// Certify today's and tomorrow's queue in idle time behind any urgent active puzzles
export async function precertifyDue(signal: AbortSignal, now = new Date(), engines?: Engine[]): Promise<void> {
  if (signal.aborted) return
  const soon = new Date(+now + 24 * 3600 * 1000)
  const queue = (await dueQueue(soon)).puzzles
  if (signal.aborted || !queue.length) return
  const list = prefetchEngines(engines)
  if (!list.length) return
  await new Promise<void>(resolve => {
    let remaining = queue.length
    const finishOne = () => {
      if (--remaining <= 0) cleanup()
    }
    const onAbort = () => {
      for (let i = dueQueueTasks.length - 1; i >= 0; i--) {
        if (dueQueueTasks[i].signal === signal) dueQueueTasks.splice(i, 1)
      }
      if (activeTask?.signal === signal) activeTask.controller.abort()
      cleanup()
    }
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    dueQueueTasks = queue.map(puzzle => ({ puzzle, upload: true, signal, engines: list, onDone: finishOne }))
    ensureScheduler()
  })
}
