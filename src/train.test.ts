import { createEmptyCard, Rating } from 'ts-fsrs'
import { beforeEach, describe, expect, it } from 'vitest'
import { db, type Puzzle, type PuzzleTag, type PuzzleType } from './db'
import { nextAction } from './next'
import { buildQueue, bury, DAILY_CAP, dueQueue, dueToday, interleave, puzzleLeakLabel, ratingFor, RECOVERY_CAP, recordAttempt, savePuzzles, scheduleLabel, topLeaks, unbury } from './train'

let n = 0
const puzzle = (type: PuzzleType, tag: PuzzleTag = 'hang', solutionLen = 1, source: Puzzle['source'] = 'own'): Puzzle => ({
  id: `p${n++}`,
  gameId: source === 'lichess' ? '' : 'g',
  source,
  ply: 20,
  fen: '',
  played: '',
  solution: [],
  solutionLen,
  type,
  tag,
  swingCp: 300,
  card: createEmptyCard(new Date(0)),
})

const now = new Date('2026-10-06T12:00:00Z')

describe('buildQueue', () => {
  it('caps the day and interleaves Lichess puzzles up to 30%', () => {
    const own = Array.from({ length: 20 }, () => puzzle('hang'))
    const ext = Array.from({ length: 10 }, () => puzzle('external', 'hang', 1, 'lichess'))
    const q = buildQueue([...ext, ...own], [...own, ...ext], +now - 3600e3, now)
    expect(q.puzzles.length).toBe(DAILY_CAP)
    const extCount = q.puzzles.filter(p => p.source === 'lichess').length
    expect(extCount).toBe(Math.floor(DAILY_CAP * 0.3))
    const firstExt = q.puzzles.findIndex(p => p.source === 'lichess')
    expect(firstExt).toBeLessThan(DAILY_CAP - extCount)
    expect(q.puzzles.slice(firstExt).every(p => p.source === 'lichess')).toBe(false)
  })

  it('keeps the 30% cap when own puzzles fill the rest', () => {
    const own = Array.from({ length: 7 }, () => puzzle('hang'))
    const ext = Array.from({ length: 10 }, () => puzzle('external', 'hang', 1, 'lichess'))
    const q = buildQueue([...ext, ...own], [...own, ...ext], +now - 3600e3, now)
    expect(q.puzzles.length).toBe(DAILY_CAP)
    expect(q.puzzles.filter(p => p.source === 'lichess').length).toBe(Math.floor(DAILY_CAP * 0.3))
  })

  it('backfills remaining daily slots with Lichess puzzles when own puzzles run short', () => {
    const own = [puzzle('hang')]
    const ext = Array.from({ length: 10 }, () => puzzle('external', 'hang', 1, 'lichess'))
    const q = buildQueue([...own, ...ext], own, undefined, now)
    expect(q.puzzles.length).toBe(DAILY_CAP)
    expect(q.puzzles.filter(p => p.source === 'lichess').length).toBe(DAILY_CAP - 1)
  })

  it('gives at least 60% to the most common leak label', () => {
    const forks = Array.from({ length: 11 }, () => ({ ...puzzle('hang', 'hang', 2), themes: ['fork'] }))
    const pins = Array.from({ length: 10 }, () => ({ ...puzzle('hang', 'hang', 1), themes: ['pin'] }))
    const all = [...forks, ...pins]
    const q = buildQueue(all, all, undefined, now)
    expect(q.topLeak).toBe('Fork')
    expect(q.puzzles.filter(p => puzzleLeakLabel(p) === 'Fork').length).toBeGreaterThanOrEqual(Math.ceil(DAILY_CAP * 0.6))
  })

  it('reserves at least 30% of own-game slots for multi-move puzzles when available', () => {
    const ones = Array.from({ length: 15 }, () => puzzle('hang', 'hang', 1))
    const twos = Array.from({ length: 5 }, () => puzzle('hang', 'hang', 2))
    const all = [...ones, ...twos]
    const q = buildQueue(all, all, undefined, now)
    expect(q.puzzles.length).toBe(DAILY_CAP)
    expect(q.puzzles.filter(p => p.solutionLen >= 2).length).toBeGreaterThanOrEqual(Math.ceil(DAILY_CAP * 0.3))
  })

  it('boosts puzzles from the last 14 days ahead of older backlog puzzles', () => {
    const old = Array.from({ length: 15 }, () => ({ ...puzzle('hang'), card: createEmptyCard(new Date(+now - 30 * 86400e3)) }))
    const recent = Array.from({ length: 3 }, () => ({ ...puzzle('hang'), card: createEmptyCard(new Date(+now - 2 * 86400e3)) }))
    const all = [...old, ...recent]
    const q = buildQueue(all, all, undefined, now)
    const ids = new Set(q.puzzles.map(p => p.id))
    for (const p of recent) expect(ids.has(p.id)).toBe(true)
    expect(q.puzzles.slice(0, 3).map(p => p.id)).toEqual(recent.map(p => p.id))
  })

  it('puts the puzzle Maia finds likelier first among solutions of one length', () => {
    const [rare, common, longer] = [puzzle('hang'), puzzle('hang'), puzzle('hang', 'hang', 2)]
    Object.assign(rare, { maiaP: 0.05 })
    Object.assign(common, { maiaP: 0.6 })
    Object.assign(longer, { maiaP: 0.9 })
    const all = [longer, rare, common]
    expect(buildQueue(all, all, undefined, now).puzzles).toEqual([common, rare, longer])
  })

  it('orders puzzles Maia was never asked about by their due date, as before', () => {
    const [later, sooner] = [puzzle('hang'), puzzle('hang')]
    later.card = createEmptyCard(new Date(1000))
    const all = [later, sooner]
    expect(buildQueue(all, all, undefined, now).puzzles).toEqual([sooner, later])
  })

  it('shrinks after two days away', () => {
    const all = Array.from({ length: 20 }, () => puzzle('hang'))
    const q = buildQueue(all, all, +now - 3 * 24 * 3600e3, now)
    expect(q.recovery).toBe(true)
    expect(q.puzzles.length).toBe(RECOVERY_CAP)
  })
})

describe('interleave', () => {
  it('alternates tags while it can', () => {
    const q = interleave([puzzle('hang', 'hang'), puzzle('hang', 'hang'), puzzle('hang', 'mate'), puzzle('hang', 'mate')])
    expect(q.map(p => p.tag)).toEqual(['hang', 'mate', 'hang', 'mate'])
  })
})

describe('due count', () => {
  beforeEach(async () => {
    await db.puzzles.clear()
    await db.reviews.clear()
  })

  // Regression: the home "Due today" number derives from stored cards via
  // dueQueue, so grading a puzzle mid-session must drop it immediately and
  // for the rest of the day. ts-fsrs's default short-term mode instead kept a
  // graded puzzle due 1–10 minutes later, and the count climbed back to the
  // full queue (the next session re-served the same puzzles, forever stuck in
  // the learning steps).
  it('drops by one per graded puzzle, straight from the stored cards', async () => {
    const ps = Array.from({ length: DAILY_CAP }, () => puzzle('hang'))
    await db.puzzles.bulkPut(ps)
    expect((await dueQueue(now)).puzzles.length).toBe(DAILY_CAP)

    // Grade 5 of 12; there is no session-end step and none is needed
    for (const p of ps.slice(0, 5)) await recordAttempt(p, true, now)
    expect((await dueQueue(now)).puzzles.length).toBe(DAILY_CAP - 5)

    // A graded puzzle stays out of today's queue for hours, not minutes
    const stored = (await db.puzzles.get(ps[0].id))!
    expect(+stored.card.due).toBeGreaterThan(+now + 6 * 3600e3)
  })

  it('a missed puzzle comes back tomorrow, not in minutes', async () => {
    const p = puzzle('hang')
    await db.puzzles.put(p)
    await recordAttempt(p, false, now)
    expect((await dueQueue(now)).puzzles.length).toBe(0)
    expect((await dueQueue(new Date(+now + 2 * 86400e3))).puzzles.length).toBe(1)
  })

  it('caps dueQueue by remaining work after doneToday even with a bottomless supply', async () => {
    const ps = Array.from({ length: DAILY_CAP + 15 }, () => puzzle('hang'))
    await db.puzzles.bulkPut(ps)
    for (const p of ps.slice(0, 6)) await recordAttempt(p, true, now)
    expect((await dueQueue(now)).puzzles.length).toBe(DAILY_CAP - 6)
    for (const p of ps.slice(6, DAILY_CAP)) await recordAttempt(p, true, now)
    expect((await dueQueue(now)).puzzles).toEqual([])
  })

  it('grades fast clean solves as Rating.Easy with longer stability than Rating.Good', async () => {
    expect(ratingFor(true, false, true)).toBe(Rating.Easy)
    expect(ratingFor(true, false, false)).toBe(Rating.Good)
    expect(ratingFor(true, true, true)).toBe(Rating.Hard)
    expect(ratingFor(false, false, true)).toBe(Rating.Again)

    const [fastP, normalP] = [puzzle('hang'), puzzle('hang')]
    await db.puzzles.bulkPut([fastP, normalP])
    const fastRes = await recordAttempt(fastP, true, now, false, 'queue', true)
    const normalRes = await recordAttempt(normalP, true, now, false, 'queue', false)
    expect(fastRes.card.stability).toBeGreaterThan(normalRes.card.stability)
  })
})

describe('dueToday (home count)', () => {
  beforeEach(async () => {
    await db.puzzles.clear()
    await db.reviews.clear()
  })

  // Regression: fresh cards are due the moment they're created, so the due
  // pool behind the daily queue is bottomless for anyone syncing new games.
  // The old count (the queue length) backfilled to the cap as graded puzzles
  // left - do 6 of 12, leave, come back, and it said 12 again, ignoring the
  // work. The count must be the day's scheduled work minus done-today.
  it('counts remaining-after-done instead of backfilling to the cap', async () => {
    // 12 scheduled plus a bottomless supply of brand-new cards, all due now
    const ps = Array.from({ length: DAILY_CAP + 20 }, () => puzzle('hang'))
    await db.puzzles.bulkPut(ps)
    expect((await dueToday(now)).remaining).toBe(DAILY_CAP)

    // Grade 6 and leave mid-session; coming back home the count must drop
    for (const p of ps.slice(0, 6)) await recordAttempt(p, true, now)
    const after = await dueToday(now)
    expect(after.doneToday).toBe(6)
    expect(after.remaining).toBe(DAILY_CAP - 6)

    // There is no session-end step: re-reading the count later drops nothing
    expect((await dueToday(new Date(+now + 6 * 3600e3))).remaining).toBe(DAILY_CAP - 6)
  })

  it('does not double-count when the pool has no backfill supply', async () => {
    const ps = Array.from({ length: DAILY_CAP }, () => puzzle('hang'))
    await db.puzzles.bulkPut(ps)
    for (const p of ps.slice(0, 5)) await recordAttempt(p, true, now)
    // 5 graded, 7 still sitting due; the graded ones must not subtract twice
    expect((await dueToday(now)).remaining).toBe(DAILY_CAP - 5)
  })

  it('floors at zero and reports the day done', async () => {
    const ps = Array.from({ length: DAILY_CAP }, () => puzzle('hang'))
    await db.puzzles.bulkPut(ps)
    for (const p of ps) await recordAttempt(p, true, now)
    const late = await dueToday(new Date(+now + 6 * 3600e3))
    expect(late.remaining).toBe(0)
    expect(late.doneToday).toBe(DAILY_CAP)
  })

  it("next day, yesterday's work no longer subtracts", async () => {
    const ps = Array.from({ length: DAILY_CAP + 10 }, () => puzzle('hang'))
    await db.puzzles.bulkPut(ps)
    for (const p of ps.slice(0, 4)) await recordAttempt(p, true, now)
    const tomorrow = new Date(+now + 86400e3)
    const { remaining, doneToday } = await dueToday(tomorrow)
    expect(doneToday).toBe(0)
    // Yesterday's 4 are not subtracted today; the fresh supply means the
    // count resets to the full daily target either way
    expect(remaining).toBe(DAILY_CAP)
  })
})

// Bury takes a puzzle out of the deck by a flag on its row. The row has to
// outlive every pass that writes puzzles, or the generator would hand the
// same position back.
describe('a buried puzzle', () => {
  beforeEach(async () => {
    await db.puzzles.clear()
    await db.reviews.clear()
  })

  it('leaves the queue and the due count, and the next thing to do is no longer puzzles', async () => {
    const [a, b] = [puzzle('hang'), puzzle('hang')]
    await db.puzzles.bulkPut([a, b])
    await bury(a.id)
    expect((await dueQueue(now)).puzzles.map(p => p.id)).toEqual([b.id])
    expect((await dueToday(now)).remaining).toBe(1)
    await bury(b.id)
    const due = { game: false, puzzles: (await dueToday(now)).remaining, reviews: 0, fresh: 0, practice: 0 }
    expect(nextAction(due).go).toBe('play')
  })

  it('does not count towards the most common leak', async () => {
    const hangs = [puzzle('hang'), puzzle('hang')]
    const win = puzzle('missed-win')
    await db.puzzles.bulkPut([...hangs, win])
    for (const p of hangs) await bury(p.id)
    expect((await dueQueue(now)).topLeak).toBe('Missed tactics')
  })

  it('comes back as it was when the bury is undone', async () => {
    const p = puzzle('hang')
    await db.puzzles.put(p)
    await recordAttempt(p, true, now)
    const card = (await db.puzzles.get(p.id))!.card
    await bury(p.id)
    await unbury(p.id)
    const row = (await db.puzzles.get(p.id))!
    expect('buried' in row).toBe(false)
    expect(row.card).toEqual(card)
    expect((await dueQueue(new Date(+now + 30 * 86400e3))).puzzles.length).toBe(1)
  })

  it('is not replaced when its game is analyzed again', async () => {
    const [a, b] = [puzzle('hang'), puzzle('hang')]
    await db.puzzles.bulkPut([a, b])
    await recordAttempt(b, true, now)
    await bury(a.id)
    await savePuzzles([{ ...a }, { ...b }], true)
    expect((await db.puzzles.get(a.id))!.buried).toBe(true)
    // The other puzzle of the game is new again, as before
    expect((await db.puzzles.get(b.id))!.card.reps).toBe(0)
    expect((await dueQueue(now)).puzzles.map(p => p.id)).toEqual([b.id])
  })

  it('is not added again by a recheck, which keeps every stored puzzle and adds the new one', async () => {
    const [a, b, c] = [puzzle('hang'), puzzle('hang'), puzzle('hang')]
    await db.puzzles.bulkPut([a, b])
    await recordAttempt(b, true, now)
    await bury(a.id)
    await savePuzzles([{ ...a }, { ...b }, c], false)
    expect((await db.puzzles.get(a.id))!.buried).toBe(true)
    expect((await db.puzzles.get(b.id))!.card.reps).toBe(1)
    expect(await db.puzzles.count()).toBe(3)
    expect((await dueQueue(now)).puzzles.map(p => p.id)).toEqual([c.id])
  })
})

describe('scheduleLabel', () => {
  const card = (scheduled_days: number, lapses = 0) => ({ ...createEmptyCard(now), scheduled_days, lapses })

  it('uses plain English for missed puzzles and repeats', () => {
    expect(scheduleLabel(card(1, 0), false)).toBe('Back tomorrow')
    expect(scheduleLabel(card(1, 1), false)).toBe('Back tomorrow')
    expect(scheduleLabel(card(1, 2), false)).toBe('Tricky one - back tomorrow')
  })

  it('formats solved intervals across days, weeks, and months', () => {
    expect(scheduleLabel(card(1), true)).toBe('Next review tomorrow')
    expect(scheduleLabel(card(5), true)).toBe('Next review in 5 days')
    expect(scheduleLabel(card(14), true)).toBe('Next review in 2 weeks')
    expect(scheduleLabel(card(21), true)).toBe('Next review in 3 weeks')
    expect(scheduleLabel(card(30), true)).toBe('Locked in - next check in 1 month')
    expect(scheduleLabel(card(75), true)).toBe('Locked in - next check in 3 months')
  })
})

describe('topLeaks', () => {
  it('humanizes themes, falls back to tag/type for older puzzles, and skips buried and Lichess puzzles', () => {
    const withTheme = (themes: string[], lapses = 0, reps = 1): Puzzle => ({
      ...puzzle('hang'),
      themes,
      card: { ...createEmptyCard(now), lapses, reps },
    })
    const legacy = (type: PuzzleType, tag: PuzzleTag): Puzzle => ({
      ...puzzle(type, tag),
      card: { ...createEmptyCard(now), reps: 1 },
    })
    const buried = { ...withTheme(['fork'], 3), buried: true }
    const lichess = { ...puzzle('external', 'hang', 1, 'lichess'), themes: ['fork'] }

    const list = [
      withTheme(['discoveredAttack']),
      withTheme(['discovered attack']),
      withTheme(['backRankMate'], 2),
      legacy('hang', 'hang'),
      legacy('missed-win', 'mate'),
      legacy('hang', 'defensive'),
      legacy('conversion', 'hang'),
      legacy('missed-win', 'hang'),
      buried,
      lichess,
    ]

    expect(topLeaks(list, 3)).toEqual([
      { label: 'Back rank mate', count: 1 },
      { label: 'Discovered attack', count: 2 },
      { label: 'Conversion', count: 1 },
    ])
  })

  it('falls back cleanly across all tag and type categories when themes are absent', () => {
    const items = [
      puzzle('hang', 'hang'),
      puzzle('missed-win', 'mate'),
      puzzle('hang', 'defensive'),
      puzzle('conversion', 'hang'),
      puzzle('missed-win', 'hang'),
    ]
    const labels = topLeaks(items, 5).map(x => x.label)
    expect(labels).toEqual(['Conversion', 'Defense', 'Hanging pieces', 'Missed mates', 'Missed tactics'])
  })

  it('excludes mastered puzzles (stability >= 21 and lapses === 0)', () => {
    const mastered: Puzzle = {
      ...puzzle('hang'),
      themes: ['fork'],
      card: { ...createEmptyCard(now), stability: 21, lapses: 0, reps: 3 },
    }
    const lapsedHighStability: Puzzle = {
      ...puzzle('hang'),
      themes: ['pin'],
      card: { ...createEmptyCard(now), stability: 25, lapses: 1, reps: 4 },
    }
    const active: Puzzle = {
      ...puzzle('hang'),
      themes: ['skewer'],
      card: { ...createEmptyCard(now), stability: 10, lapses: 0, reps: 2 },
    }
    expect(topLeaks([mastered, lapsedHighStability, active], 5)).toEqual([
      { label: 'Pin', count: 1 },
      { label: 'Skewer', count: 1 },
    ])
  })
})
