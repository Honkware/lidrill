import { fsrs, Rating, type Card, type Grade } from 'ts-fsrs'
import { db, queueSyncRow, type Puzzle, type Review } from './db'
import { moreFindable } from './puzzles/findable'

// Puzzles are reviewed once a day, so schedule in whole days: a graded
// puzzle must leave today's due list. ts-fsrs's default short-term mode
// (FSRS-6 learning steps of 1 m/10 m) would keep a freshly graded puzzle due
// minutes later, so the home count and the next queue would never shrink.
const scheduler = fsrs({ enable_short_term: false })

// About 12 minutes a day: at ~75 s a puzzle that's 10.
export const DAILY_CAP = 10

// After two days away the queue shrinks to this (S10 lapse planning): a short
// set to restart with, never a pile-up.
export const RECOVERY_CAP = 6
const EXTERNAL_SHARE = 0.3
const TOP_LEAK_SHARE = 0.6
const MULTI_MOVE_SHARE = 0.3
const RECENT_MS = 14 * 24 * 3600 * 1000

export interface DayQueue {
  puzzles: Puzzle[]
  recovery: boolean
  topLeak?: string
}

// Round-robin over tags (separating external Lichess puzzles from own-game
// ones) so the same kind doesn't come twice in a row when there's a choice
// (S3 interleaving)
export function interleave(puzzles: Puzzle[]): Puzzle[] {
  const buckets = new Map<string, Puzzle[]>()
  for (const p of puzzles) {
    const key = p.source === 'lichess' ? `lichess:${p.tag}` : p.tag
    buckets.set(key, [...(buckets.get(key) ?? []), p])
  }
  const out: Puzzle[] = []
  while (out.length < puzzles.length)
    for (const list of buckets.values()) {
      const next = list.shift()
      if (next) out.push(next)
    }
  return out
}

// The day's queue: recent puzzles (last 14 days) first, then shortest
// solutions and, at the same length, the one Maia finds likelier; at least
// 60% from the player's most common leak label and at least 30% multi-move
// tactics when available; Lichess puzzles keep a 30% cap when own-game
// puzzles fill the rest, backfill short queues, and are interleaved.
export function buildQueue(due: Puzzle[], all: Puzzle[], lastReviewAt: number | undefined, now: Date, limit?: number): DayQueue {
  const recovery = lastReviewAt !== undefined && +now - lastReviewAt > 2 * 24 * 3600 * 1000
  const baseCap = recovery ? RECOVERY_CAP : DAILY_CAP
  const cap = limit === undefined ? baseCap : Math.max(0, Math.min(baseCap, limit))
  if (cap === 0) return { puzzles: [], recovery }

  const recentRank = (p: Puzzle) => (+now - +p.card.due <= RECENT_MS ? 0 : 1)
  const byOrder = (a: Puzzle, b: Puzzle) =>
    recentRank(a) - recentRank(b) || a.solutionLen - b.solutionLen || moreFindable(a, b) || +a.card.due - +b.card.due
  const own = due.filter(p => p.source !== 'lichess').sort(byOrder)
  const external = due.filter(p => p.source === 'lichess').sort(byOrder)

  const counts = new Map<string, number>()
  for (const p of all) {
    if (p.source === 'lichess') continue
    const label = puzzleLeakLabel(p)
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const topLeak = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0]

  const maxExternal = Math.floor(cap * EXTERNAL_SHARE)
  const ownSlots = Math.min(own.length, cap - Math.min(maxExternal, external.length))
  const leak = own.filter(p => puzzleLeakLabel(p) === topLeak)
  const rest = own.filter(p => puzzleLeakLabel(p) !== topLeak)
  const leakSlots = Math.min(leak.length, Math.max(Math.ceil(ownSlots * TOP_LEAK_SHARE), ownSlots - rest.length))
  const chosen = [...leak.slice(0, leakSlots), ...rest.slice(0, ownSlots - leakSlots)]

  // Reserve at least 30% of own-game slots for multi-move tactics when available
  const targetMulti = Math.min(own.filter(p => p.solutionLen >= 2).length, Math.ceil(ownSlots * MULTI_MOVE_SHARE))
  const chosenIds = new Set(chosen.map(p => p.id))
  const extraMulti = own.filter(p => !chosenIds.has(p.id) && p.solutionLen >= 2)
  let multiCount = chosen.filter(p => p.solutionLen >= 2).length
  while (multiCount < targetMulti && extraMulti.length) {
    const leakIdx = extraMulti.findIndex(p => puzzleLeakLabel(p) === topLeak)
    const incoming = extraMulti.splice(leakIdx >= 0 ? leakIdx : 0, 1)[0]
    const incomingIsLeak = puzzleLeakLabel(incoming) === topLeak
    const sameGroup = chosen.findLastIndex(p => p.solutionLen < 2 && (puzzleLeakLabel(p) === topLeak) === incomingIsLeak)
    const replaceIdx = sameGroup !== -1 ? sameGroup : chosen.findLastIndex(p => p.solutionLen < 2)
    if (replaceIdx < 0) break
    chosen[replaceIdx] = incoming
    multiCount++
  }

  const ext = external.slice(0, Math.min(external.length, cap - chosen.length))
  return { puzzles: interleave([...chosen.sort(byOrder), ...ext]), recovery, topLeak }
}

// A buried puzzle is out of the deck for good: it is never queued or
// counted as due, and savePuzzles keeps the generator from replacing it
export const inDeck = (p: Puzzle) => !p.buried

export const bury = (id: string) => db.puzzles.update(id, { buried: true })
export const unbury = (id: string) => db.puzzles.update(id, { buried: undefined })

// Stores what the generator found for a game. A first analysis replaces
// the game's puzzles; a recheck of an analyzed game only adds new ones, so
// those it has keep their schedule. Neither touches a buried puzzle.
export async function savePuzzles(found: Puzzle[], replace: boolean): Promise<void> {
  const old = await db.puzzles.bulkGet(found.map(p => p.id))
  await db.puzzles.bulkPut(found.filter((_, i) => !old[i] || (replace && !old[i].buried)))
}

export async function dueQueue(now = new Date()): Promise<DayQueue> {
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const doneToday = await db.reviews.where('at').aboveOrEqual(startOfDay).count()
  const last = await db.reviews.orderBy('at').last()
  const recovery = last !== undefined && +now - last.at > 2 * 24 * 3600 * 1000
  const cap = recovery ? RECOVERY_CAP : DAILY_CAP
  const remaining = Math.max(0, cap - doneToday)
  if (remaining === 0) return { puzzles: [], recovery }
  const due = (await db.puzzles.where('card.due').belowOrEqual(now).toArray()).filter(inDeck)
  const all = (await db.puzzles.toArray()).filter(inDeck)
  return buildQueue(due, all, last?.at, now, remaining)
}

// The home "Due today" count: today's scheduled work minus what's already
// done today. Graded puzzles leave the due index (their next due is
// tomorrow), but the queue backfills to the daily cap from everything still
// due - a freshly generated card is due the moment it exists - so a raw
// queue length stays pinned at the cap no matter how many were done. Adding
// today's reviews back restores the day as it was scheduled, so the number
// reads "of the N scheduled today, this many remain"; completed puzzles
// never re-count the same day.
export async function dueToday(now = new Date()): Promise<{ remaining: number; doneToday: number }> {
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const dueNow = await db.puzzles.where('card.due').belowOrEqual(now).filter(inDeck).count()
  const doneToday = await db.reviews.where('at').aboveOrEqual(startOfDay).count()
  const last = await db.reviews.orderBy('at').last()
  const cap = last !== undefined && +now - last.at > 2 * 24 * 3600 * 1000 ? RECOVERY_CAP : DAILY_CAP
  return { remaining: Math.max(0, Math.min(cap, dueNow + doneToday) - doneToday), doneToday }
}

// The same day-based scheduling for the opening cards
export const nextCard = (card: Card, now: Date, rating: Grade): Card => scheduler.next(card, now, rating).card

// Fast first-try solve is Easy, normal first-try solve is Good, a solve after
// the hint is Hard, a miss is Again. A hinted solve doesn't count as solved in
// the stats or for calibration, the way a hint makes a Lichess puzzle unrated.
export function ratingFor(solved: boolean, hinted: boolean, fast = false): Rating.Easy | Rating.Good | Rating.Hard | Rating.Again {
  if (!solved) return Rating.Again
  if (hinted) return Rating.Hard
  return fast ? Rating.Easy : Rating.Good
}

export async function recordAttempt(
  puzzle: Puzzle,
  solved: boolean,
  now = new Date(),
  hinted = false,
  source: 'queue' | 'replay' = 'queue',
  fast = false,
): Promise<{ id: number; card: Card }> {
  const { card } = scheduler.next(puzzle.card, now, ratingFor(solved, hinted, fast))
  await db.puzzles.update(puzzle.id, { card })
  // ++id is always set on add
  const id = (await db.reviews.add({ puzzleId: puzzle.id, at: +now, solved, hinted: hinted || undefined, source }))!
  await queueSyncRow('reviews', id)
  return { id, card }
}

// Plain-English scheduling feedback with no spaced-repetition jargon
export function scheduleLabel(card: Card, solved: boolean): string {
  if (!solved) return card.lapses >= 2 ? 'Tricky one - back tomorrow' : 'Back tomorrow'
  const days = Math.round(card.scheduled_days)
  if (days <= 1) return 'Next review tomorrow'
  if (days <= 13) return `Next review in ${days} days`
  if (days <= 29) return `Next review in ${Math.round(days / 7)} weeks`
  const months = Math.max(1, Math.round(days / 30))
  return `Locked in - next check in ${months} ${months <= 1 ? 'month' : 'months'}`
}

export function themeLabel(theme: string): string {
  const spaced = theme.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/-/g, ' ').trim().toLowerCase()
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : theme
}

function fallbackLeakLabel(p: Pick<Puzzle, 'tag' | 'type'>): string {
  if (p.tag === 'mate') return 'Missed mates'
  if (p.tag === 'defensive') return 'Defense'
  if (p.type === 'conversion') return 'Conversion'
  if (p.type === 'missed-win') return 'Missed tactics'
  return 'Hanging pieces'
}

export function puzzleLeakLabel(p: Pick<Puzzle, 'themes' | 'tag' | 'type'>): string {
  return p.themes?.length ? themeLabel(p.themes[0]) : fallbackLeakLabel(p)
}

// Aggregates recurring own-game leaks, weighting lapsed and unseen puzzles
// higher and excluding mastered puzzles
export function topLeaks(puzzles: Puzzle[], limit = 3): { label: string; count: number }[] {
  const tally = new Map<string, { count: number; score: number }>()
  for (const p of puzzles) {
    if (p.buried || p.source === 'lichess') continue
    if (p.card.stability >= 21 && p.card.lapses === 0) continue
    const labels = p.themes?.length ? [...new Set(p.themes.map(themeLabel))] : [fallbackLeakLabel(p)]
    const weight = p.card.lapses > 0 ? 1 + p.card.lapses : p.card.reps === 0 ? 1.5 : 1
    for (const label of labels) {
      const cur = tally.get(label) ?? { count: 0, score: 0 }
      cur.count++
      cur.score += weight
      tally.set(label, cur)
    }
  }
  return [...tally.entries()]
    .sort((a, b) => b[1].score - a[1].score || b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([label, { count }]) => ({ label, count }))
}

// What the stats count as solved
export const cleanSolve = (r: Review) => r.solved && !r.hinted
