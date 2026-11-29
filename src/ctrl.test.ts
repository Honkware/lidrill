import type { Key } from '@lichess-org/chessground/types'
import { createEmptyCard } from 'ts-fsrs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Ctrl } from './ctrl'
import { db, type Puzzle } from './db'
import type { Drill } from './drill'
import { getEngine, saveProfile, whileExplaining } from './pipeline'
import { SAMPLES } from './samples'

// What a visitor with nothing stored gets: a puzzle to play at once, from
// the samples, with nothing written for it. And where every address lands
// for a player with games, the old ones included.

// jsdom has no workers; no search is asked of this one
class NoEngine {
  postMessage() {}
  addEventListener() {}
  terminate() {}
}

// The one-move solution, made as the board makes it
const solve = (d: Drill) => d.move(d.puzzle.solution[0].slice(0, 2) as Key, d.puzzle.solution[0].slice(2, 4) as Key)

const open = async (hash: string) => {
  location.hash = hash
  const ctrl = new Ctrl(() => {})
  await vi.waitFor(() => expect(ctrl.drill).toBeDefined())
  return ctrl
}

// A Ctrl listens on the window for good, so a test takes its listeners off
// again or it would go on routing through the tests after it
const listeners: Parameters<typeof window.addEventListener>[] = []
afterEach(() => {
  for (const [type, f] of listeners.splice(0)) window.removeEventListener(type, f)
  vi.restoreAllMocks()
})

beforeEach(async () => {
  const add = window.addEventListener.bind(window)
  vi.spyOn(window, 'addEventListener').mockImplementation((...args: Parameters<typeof window.addEventListener>) => {
    listeners.push(args)
    add(...args)
  })
  vi.stubGlobal('Worker', NoEngine)
  vi.stubGlobal('scrollTo', () => {})
  // A username starts a sync, which must not leave the machine
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')))
  await Promise.all([db.games.clear(), db.puzzles.clear(), db.reviews.clear(), db.profile.clear(), db.syncQueue.clear()])
})

describe('a first visit', () => {
  it('opens on the first sample puzzle, whatever the address', async () => {
    for (const hash of ['', '#/today', '#/games', '#/settings']) {
      const ctrl = await open(hash)
      expect([ctrl.screen, ctrl.sample, ctrl.drill!.puzzle.id]).toEqual(['drill', true, 'sample:1'])
    }
  })

  it('plays the samples without storing a puzzle, a review or a row to sync', async () => {
    const ctrl = await open('')
    for (const s of SAMPLES) {
      const d = ctrl.drill!
      expect(d.puzzle).toBe(s.puzzle)
      d.go(d.start)
      expect(solve(d)).toBe(true)
      await vi.waitFor(() => expect(ctrl.answered).toBe(true))
      await ctrl.next()
    }
    expect([ctrl.sessionDone, ctrl.session]).toEqual([true, ['clean', 'clean', 'clean']])
    expect([await db.puzzles.count(), await db.reviews.count(), await db.syncQueue.count()]).toEqual([0, 0, 0])
  })

  it('offers the sign-in once a sample is solved, not after a miss', async () => {
    const ctrl = await open('')
    const d = ctrl.drill!
    d.go(d.start)
    d.viewSolution()
    await vi.waitFor(() => expect(ctrl.answered).toBe(true))
    expect(ctrl.ownGames).toBe(false)
    await ctrl.next()
    const next = ctrl.drill!
    next.go(next.start)
    solve(next)
    await vi.waitFor(() => expect(ctrl.ownGames).toBe(true))
  })

  it('cannot bury a sample, hides retry on a clean solve, and keeps its explanation and arrows on a retry', async () => {
    const ctrl = await open('')
    const d = ctrl.drill!
    d.go(d.start)
    solve(d)
    await vi.waitFor(() => expect(ctrl.answered).toBe(true))
    expect([ctrl.canBury, ctrl.canRetry]).toEqual([false, false])
    await ctrl.next()
    const d2 = ctrl.drill!
    d2.go(d2.start)
    d2.viewSolution()
    await vi.waitFor(() => expect(ctrl.answered).toBe(true))
    expect([ctrl.canBury, ctrl.canRetry]).toEqual([false, true])
    ctrl.retry()
    expect(ctrl.drill).not.toBe(d2)
    expect([ctrl.drill!.opts.note, ctrl.drill!.opts.arrows, ctrl.drill!.opts.record]).toEqual([SAMPLES[1].why, SAMPLES[1].arrows, false])
    expect(ctrl.session).toEqual(['clean', 'shown'])
  })

  it('shows the sign-in alone once there are games but no account', async () => {
    await db.games.add({ id: 'lichess:g', site: 'lichess', url: '', pgn: '', color: 'white', result: 'win', rating: 1500, speed: 'rapid', eco: '', opening: '', playedAt: 1, moves: [], termination: '' })
    location.hash = ''
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.ready).toBe(true))
    expect([ctrl.screen, ctrl.sample, ctrl.drill]).toEqual(['welcome', false, undefined])
  })
})

describe('with an account', () => {
  const due: Puzzle = {
    id: 'p:1', gameId: '', ply: 11, fen: 'rn1qkbnr/ppp2pp1/3p3p/4N3/2B1P3/2N5/PPPP1PPP/R1BbK2R w KQkq - 0 6',
    played: 'e1d1', solution: ['c4f7', 'e8e7', 'c3d5'], solutionLen: 2, type: 'missed-win', tag: 'mate', swingCp: 900, card: createEmptyCard(new Date(0)),
  }

  const land = async (hash: string) => {
    location.hash = hash
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.ready).toBe(true))
    return [ctrl.screen, location.hash]
  }

  beforeEach(() => saveProfile({ chesscomUser: 'someone' }))

  it('opens Train on the board while a puzzle is due, from the bare address, #/train and the old #/drills', async () => {
    await db.puzzles.put(due)
    for (const hash of ['', '#/train', '#/drills', '#/nowhere']) expect(await land(hash)).toEqual(['drill', '#/drill'])
  })

  it('keeps the old Today as the overview on Train, puzzles due or not', async () => {
    await db.puzzles.put(due)
    expect(await land('#/today')).toEqual(['train', '#/train/day'])
    await db.puzzles.clear()
    expect(await land('#/today')).toEqual(['train', '#/train/day'])
  })

  it('opens Train on the overview when nothing is due', async () => {
    expect(await land('')).toEqual(['train', ''])
    expect(await land('#/train')).toEqual(['train', '#/train'])
  })

  it('still opens every page by its old address', async () => {
    await db.puzzles.put(due)
    for (const name of ['play', 'games', 'settings', 'precision', 'openings', 'practice']) expect(await land(`#/${name}`)).toEqual([name, `#/${name}`])
    expect(await land('#/review')).toEqual(['games', '#/games'])
    expect(await land('#/conversion')).toEqual(['practice', '#/practice'])
    expect(await land('#/defense')).toEqual(['practice', '#/practice'])
  })

  it('pressing Train on the board keeps the puzzle that was on it', async () => {
    await db.puzzles.bulkPut([due, { ...due, id: 'p:2' }])
    location.hash = ''
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.drill).toBeDefined())
    const { id } = ctrl.drill!.puzzle
    location.hash = '#/train'
    await vi.waitFor(() => expect(location.hash).toBe('#/drill'))
    await vi.waitFor(() => expect(ctrl.drill).toBeDefined())
    expect([ctrl.drill!.puzzle.id, ctrl.queueLeft]).toEqual([id, 1])
  })

  it('burying the puzzle on the board moves on, and Undo puts it back as the next', async () => {
    await db.puzzles.bulkPut([due, { ...due, id: 'p:2' }])
    location.hash = ''
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.drill).toBeDefined())
    const { id } = ctrl.drill!.puzzle
    await ctrl.bury()
    expect([(await db.puzzles.get(id))!.buried, ctrl.drill!.puzzle.id === id, ctrl.queueLeft, ctrl.notice?.text]).toEqual([true, false, 0, 'Buried.'])
    ctrl.notice!.undo!()
    await vi.waitFor(() => expect(ctrl.notice).toBeUndefined())
    expect([(await db.puzzles.get(id))!.buried, ctrl.queueLeft]).toEqual([undefined, 1])
    await ctrl.next()
    expect(ctrl.drill!.puzzle.id).toBe(id)
  })

  it('Space and Enter press Next on the summary of a run', async () => {
    await db.puzzles.put(due)
    location.hash = ''
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.drill).toBeDefined())
    const goNext = vi.spyOn(ctrl, 'goNext').mockResolvedValue(undefined)
    const press = (key: string) => window.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true }))
    press(' ')
    expect(goNext).not.toHaveBeenCalled()
    ctrl.drill!.viewSolution()
    await vi.waitFor(() => expect(ctrl.answered).toBe(true))
    await ctrl.next()
    expect([ctrl.sessionDone, !!ctrl.nextUp]).toEqual([true, true])
    expect([press(' '), press('Enter'), press('w')]).toEqual([false, false, true])
    expect(goNext).toHaveBeenCalledTimes(2)
  })

  it('a buried puzzle no longer opens the board', async () => {
    await db.puzzles.put({ ...due, buried: true })
    expect(await land('#/train')).toEqual(['train', '#/train'])
  })

  it('tracks navigation depth across hashchange links and calls history.back() on back()', async () => {
    location.hash = '#/games'
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.ready).toBe(true))
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => {})
    // Simulate clicking an <a href="#/settings"> link directly
    location.hash = '#/settings'
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await vi.waitFor(() => expect(ctrl.screen).toBe('settings'))
    ctrl.back('train')
    expect(backSpy).toHaveBeenCalledTimes(1)
    // A second back() when depth is 0 falls back to go('train')
    ctrl.back('train')
    expect(backSpy).toHaveBeenCalledTimes(1)
    expect(location.hash).toBe('#/train')
  })

  it('records Maia origin on solvePuzzles and clears it on startDrill', async () => {
    await db.puzzles.put(due)
    location.hash = '#/play'
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.ready).toBe(true))
    ctrl.solvePuzzles([due.id], 'maia:1')
    expect(ctrl.drillFromMaia).toBe('maia:1')
    await ctrl.startDrill()
    expect(ctrl.drillFromMaia).toBeUndefined()
  })

  it('caches games scan in toggleMore and invalidates when games change', async () => {
    location.hash = '#/train/day'
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.ready).toBe(true))
    const toArray = vi.spyOn(db.games, 'toArray')
    await ctrl.toggleMore()
    expect(toArray).not.toHaveBeenCalled()
    await ctrl.toggleMore() // close
    await db.games.add({ id: 'lichess:g1', site: 'lichess', url: '', pgn: '', color: 'white', result: 'win', rating: 1500, speed: 'rapid', eco: '', opening: '', playedAt: 1, moves: [], termination: '' })
    await ctrl.toggleMore()
    expect(toArray).toHaveBeenCalledTimes(1)
    expect(ctrl.counts.games).toBe(1)
  })

  it('only toggles ? key help on drill screen and not inside inputs', async () => {
    location.hash = '#/games'
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.ready).toBe(true))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '?' }))
    expect(ctrl.keysOpen).toBe(false)
    await db.puzzles.put(due)
    await ctrl.startDrill()
    await vi.waitFor(() => expect(ctrl.screen).toBe('drill'))
    const select = document.createElement('select')
    document.body.append(select)
    select.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }))
    expect(ctrl.keysOpen).toBe(false)
    select.remove()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '?' }))
    expect(ctrl.keysOpen).toBe(true)
  })

  it('clears drillFromMaia when leaving drill and returning to daily puzzles', async () => {
    await db.puzzles.put(due)
    location.hash = '#/play'
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.ready).toBe(true))
    ctrl.solvePuzzles([due.id], 'maia:1')
    await vi.waitFor(() => expect([ctrl.screen, ctrl.drill?.puzzle.id]).toEqual(['drill', due.id]))
    expect(ctrl.drillFromMaia).toBe('maia:1')
    ctrl.drill!.viewSolution()
    await vi.waitFor(() => expect(ctrl.answered).toBe(true))
    location.hash = '#/games'
    await vi.waitFor(() => expect(ctrl.screen).toBe('games'))
    expect(ctrl.drillFromMaia).toBeUndefined()
    await db.puzzles.put({ ...due, id: 'p:2', gameId: 'lichess:other' })
    location.hash = '#/train'
    await vi.waitFor(() => expect([ctrl.screen, ctrl.drill?.puzzle.id]).toEqual(['drill', 'p:2']))
    expect(ctrl.drillFromMaia).toBeUndefined()
  })

  it('keeps depth accurate on rapid double back() before async hashchange fires', async () => {
    location.hash = '#/train/day'
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.ready).toBe(true))
    location.hash = '#/games'
    await vi.waitFor(() => expect(ctrl.screen).toBe('games'))
    location.hash = '#/settings'
    await vi.waitFor(() => expect(ctrl.screen).toBe('settings'))

    const pending: (() => void)[] = []
    const targets = ['#/games', '#/train/day']
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => {
      const target = targets.shift()!
      pending.push(() => {
        location.hash = target
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      })
    })

    ctrl.back('play')
    ctrl.back('play')
    expect(backSpy).toHaveBeenCalledTimes(2)
    while (pending.length) pending.shift()!()
    await vi.waitFor(() => expect(ctrl.screen).toBe('train'))

    ctrl.back('play')
    expect(backSpy).toHaveBeenCalledTimes(2)
    expect(location.hash).toBe('#/play')
  })

  it('resets depth on native browser Back button via history.state', async () => {
    location.hash = '#/train/day'
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.ready).toBe(true))
    location.hash = '#/games'
    await vi.waitFor(() => expect(ctrl.screen).toBe('games'))

    history.back()
    await vi.waitFor(() => expect([location.hash, ctrl.screen]).toEqual(['#/train/day', 'train']))

    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => {})
    ctrl.back('settings')
    expect(backSpy).not.toHaveBeenCalled()
    expect(location.hash).toBe('#/settings')
  })

  it('SessionReview pauses/resumes Ceval preserving onExplaining, ignores no-op back, and stops all drills on teardown/newRun', async () => {
    localStorage.setItem('lidrill.ceval', '1')
    const calls: { fen: string; stopped: boolean; emit: (lines: { eval: { cp: number }; pv: string[]; depth: number; multipv: number }[], depth: number) => void }[] = []
    vi.spyOn(getEngine(), 'stream').mockImplementation((fen, _opts, onUpdate) => {
      const entry = { fen, stopped: false, emit: onUpdate }
      if (fen === due.fen) calls.push(entry)
      return { stop: () => { entry.stopped = true } }
    })

    await db.puzzles.bulkPut([due, { ...due, id: 'p:2' }, { ...due, id: 'p:3' }])
    location.hash = ''
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.drill).toBeDefined())

    // Complete first two puzzles so ctrl.drills has [d0, d1] and live is d2 (playing)
    ctrl.drill!.viewSolution()
    await vi.waitFor(() => expect(ctrl.answered).toBe(true))
    await ctrl.next()
    ctrl.drill!.viewSolution()
    await vi.waitFor(() => expect(ctrl.answered).toBe(true))
    await ctrl.next()
    expect(ctrl.drills).toHaveLength(2)
    expect(ctrl.drill!.state).toBe('playing')
    // Suspended drills should have their streams stopped
    expect(calls.every(c => c.stopped)).toBe(true)

    // Step back to d1 then d0
    ctrl.sessionBack()
    expect(ctrl.displayDrill).toBe(ctrl.drills[1])
    const d1Stream = calls.at(-1)!
    expect(d1Stream.stopped).toBe(false)

    ctrl.sessionBack()
    expect(ctrl.displayDrill).toBe(ctrl.drills[0])
    expect(d1Stream.stopped).toBe(true)
    const d0Stream = calls.at(-1)!
    expect(d0Stream.stopped).toBe(false)
    d0Stream.emit([{ eval: { cp: 450 }, pv: ['c4f7'], depth: 16, multipv: 1 }], 16)
    expect(ctrl.drills[0].ceval.depth).toBe(16)

    // No-op sessionBack at index 0 must not restart Ceval or wipe lines/depth
    const callsBeforeNoop = calls.length
    ctrl.sessionBack()
    expect(calls).toHaveLength(callsBeforeNoop)
    expect(d0Stream.stopped).toBe(false)
    expect(ctrl.drills[0].ceval.depth).toBe(16)
    expect(ctrl.drills[0].ceval.lines).toHaveLength(1)

    // whileExplaining still pauses and resumes d0 after next() + SessionReview switch
    let paused = false
    await whileExplaining(async () => {
      paused = d0Stream.stopped
    })
    expect(paused).toBe(true)
    expect(calls.at(-1)!.stopped).toBe(false)

    // Navigating away from #/drill (teardown) stops Ceval on all stored drills
    location.hash = '#/games'
    await vi.waitFor(() => expect(ctrl.screen).toBe('games'))
    expect(calls.every(c => c.stopped)).toBe(true)
    expect(ctrl.drills.every(d => !d.ceval.searching)).toBe(true)

    // After teardown, whileExplaining does not revive torn-down drills
    const callsAfterTeardown = calls.length
    await whileExplaining(async () => {})
    expect(calls).toHaveLength(callsAfterTeardown)

    // Starting a new run also destroys all stored drills cleanly
    await ctrl.startDrill()
    await vi.waitFor(() => expect(ctrl.screen).toBe('drill'))
    expect(ctrl.drills).toHaveLength(0)
  })

  it('rapid SessionReview switch does not wake off-screen drill Ceval after mount microtask drains', async () => {
    localStorage.setItem('lidrill.ceval', '1')
    const calls: { fen: string; stopped: boolean }[] = []
    vi.spyOn(getEngine(), 'stream').mockImplementation(fen => {
      const entry = { fen, stopped: false }
      calls.push(entry)
      return { stop: () => { entry.stopped = true } }
    })

    await db.puzzles.bulkPut([due, { ...due, id: 'p:2' }, { ...due, id: 'p:3' }])
    location.hash = ''
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.drill).toBeDefined())

    // Complete first two puzzles so ctrl.drills has [d0, d1] and live is d2 (playing)
    ctrl.drill!.viewSolution()
    await vi.waitFor(() => expect(ctrl.answered).toBe(true))
    await ctrl.next()
    ctrl.drill!.viewSolution()
    await vi.waitFor(() => expect(ctrl.answered).toBe(true))
    await ctrl.next()

    const [d0, d1] = ctrl.drills
    const el1 = document.createElement('div')
    const el0 = document.createElement('div')
    document.body.append(el1, el0)
    try {
      // Rapid d2 -> d1 (mount schedules loaded.then) -> d0 before microtasks drain
      ctrl.sessionBack()
      expect(ctrl.displayDrill).toBe(d1)
      d1.mount(el1)
      const d1Stream = calls.at(-1)!
      expect(d1Stream.stopped).toBe(false)

      ctrl.sessionBack()
      expect(ctrl.displayDrill).toBe(d0)
      d0.mount(el0)
      expect(d1Stream.stopped).toBe(true)
      const d0Stream = calls.at(-1)!
      expect(d0Stream.stopped).toBe(false)
      const callsBeforeFlush = calls.length

      // Flush microtasks from d1.mount() and d0.mount()
      await Promise.resolve()
      await Promise.resolve()

      expect(calls).toHaveLength(callsBeforeFlush)
      expect(d1.ceval.searching).toBe(false)
      expect(d1Stream.stopped).toBe(true)
      expect(d0.ceval.searching).toBe(true)
      expect(d0Stream.stopped).toBe(false)
    } finally {
      el1.remove()
      el0.remove()
    }
  })

  it('SessionReview back/forward and remount preserves live playing drill across mid-puzzle, revert, and pending reply', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const flushTimers = async () => {
      await vi.advanceTimersByTimeAsync(1000)
      await new Promise(r => setImmediate(r))
    }
    const hosts: HTMLDivElement[] = []
    const mountNew = (d: Drill) => {
      const el = document.createElement('div')
      document.body.append(el)
      hosts.push(el)
      d.mount(el)
    }
    try {
      await db.puzzles.bulkPut([due, { ...due, id: 'p:2' }, { ...due, id: 'p:3' }, { ...due, id: 'p:4' }])
      location.hash = ''
      const ctrl = new Ctrl(() => {})
      await vi.waitFor(() => expect(ctrl.drill).toBeDefined())

      // Complete first puzzle so sessionBack() can step to d0
      ctrl.drill!.viewSolution()
      await vi.waitFor(() => expect(ctrl.answered).toBe(true))
      await ctrl.next()

      // Scenario 1: mid-puzzle (step 2, cursor 2)
      const d1 = ctrl.drill!
      mountNew(d1)
      await flushTimers()
      expect(d1.move('c4', 'f7')).toBe(true)
      await flushTimers()
      expect([d1.step, d1.cursor, d1.atTip, d1.yourTurn]).toEqual([2, 2, true, true])

      ctrl.sessionBack()
      ctrl.sessionForward()
      mountNew(d1)
      await Promise.resolve()
      await Promise.resolve()
      expect([d1.state, d1.step, d1.cursor, d1.atTip, d1.yourTurn]).toEqual(['playing', 2, 2, true, true])
      expect(d1.move('c3', 'd5')).toBe(true)
      await flushTimers()
      await vi.waitFor(() => expect(ctrl.answered).toBe(true))
      await ctrl.next()

      // Scenario 2: suspended during miss() revert
      const d2 = ctrl.drill!
      mountNew(d2)
      await flushTimers()
      expect(d2.move('e1', 'd1')).toBe(true)
      expect(d2.move('c4', 'f7')).toBe(false)

      ctrl.sessionBack()
      ctrl.sessionForward()
      mountNew(d2)
      await Promise.resolve()
      await Promise.resolve()
      expect([d2.state, d2.yourTurn]).toEqual(['playing', true])
      expect(d2.move('c4', 'f7')).toBe(true)
      await flushTimers()
      expect(d2.move('c3', 'd5')).toBe(true)
      await flushTimers()
      await vi.waitFor(() => expect(ctrl.answered).toBe(true))
      await ctrl.next()

      // Scenario 3: suspended while opponent reply timer is pending (step 1)
      const d3 = ctrl.drill!
      mountNew(d3)
      await flushTimers()
      expect(d3.move('c4', 'f7')).toBe(true)
      expect([d3.step, d3.cursor, d3.yourTurn]).toEqual([1, 1, false])

      ctrl.sessionBack()
      ctrl.sessionForward()
      mountNew(d3)
      await flushTimers()
      expect([d3.state, d3.step, d3.cursor, d3.yourTurn]).toEqual(['playing', 2, 2, true])
      expect(d3.move('c3', 'd5')).toBe(true)
      await flushTimers()
      await vi.waitFor(() => expect(ctrl.answered).toBe(true))
    } finally {
      for (const el of hosts) el.remove()
      vi.useRealTimers()
    }
  })

  it('opens explore route, wires keyboard shortcuts, and destroys explorer on leave', async () => {
    await db.repertoire.clear()
    await db.openingCards.clear()
    location.hash = `#/explore/${encodeURIComponent('white:Italian Game')}`
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.explorer).toBeDefined())
    expect(ctrl.screen).toBe('explore')
    expect(ctrl.explorer!.opening.name).toBe('Italian Game')
    expect(ctrl.explorer!.path).toHaveLength(5)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', cancelable: true }))
    expect(ctrl.explorer!.path).toHaveLength(4)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }))
    expect(ctrl.explorer!.path).toHaveLength(5)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', cancelable: true }))
    expect(ctrl.explorer!.path).toHaveLength(0)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', cancelable: true }))
    expect(ctrl.explorer!.path).toHaveLength(5)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', cancelable: true }))
    expect(ctrl.explorer!.orientation).toBe('black')

    location.hash = '#/openings'
    await vi.waitFor(() => expect(ctrl.screen).toBe('openings'))
    expect(ctrl.explorer).toBeUndefined()
  })

  it('loads repertoireMap when opening a game for review', async () => {
    await db.repertoire.clear()
    await db.repertoire.put({ fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -', uci: 'e2e4', source: 'builtin' })
    await db.games.put({
      id: 'lichess:rev1',
      site: 'lichess',
      url: '',
      pgn: '',
      color: 'white',
      result: 'win',
      rating: 1500,
      speed: 'rapid',
      eco: 'C50',
      opening: 'Italian Game',
      playedAt: 1,
      moves: [{ san: 'd4', uci: 'd2d4' }],
      termination: '',
    })
    location.hash = '#/game/lichess%3Arev1'
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.gameView).toBeDefined())
    expect(ctrl.repertoireMap.get('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -')).toBe('e2e4')
  })

  it('appends a missed puzzle once as an ungraded secondLook at the end of the session without looping', async () => {
    const p1: Puzzle = { ...due, id: 'p:1', solution: ['c4f7'], solutionLen: 1, swingCp: 900 }
    const p2: Puzzle = { ...due, id: 'p:2', solution: ['c4f7'], solutionLen: 1, swingCp: 500 }
    await db.puzzles.bulkPut([p1, p2])
    location.hash = ''
    const ctrl = new Ctrl(() => {})
    await vi.waitFor(() => expect(ctrl.drill).toBeDefined())

    const firstId = ctrl.drill!.puzzle.id
    expect([ctrl.drill!.opts.record, ctrl.drill!.opts.secondLook]).toEqual([true, false])
    ctrl.drill!.viewSolution()
    await vi.waitFor(() => expect(ctrl.answered).toBe(true))
    expect(ctrl.queueLeft).toBe(2)

    await ctrl.next()
    expect(ctrl.drill!.puzzle.id).not.toBe(firstId)
    expect([ctrl.drill!.opts.record, ctrl.drill!.opts.secondLook]).toEqual([true, false])
    ctrl.drill!.go(ctrl.drill!.start)
    expect(solve(ctrl.drill!)).toBe(true)
    await vi.waitFor(() => expect(ctrl.answered).toBe(true))

    const reviewsBefore = await db.reviews.count()
    await ctrl.next()
    expect(ctrl.drill!.puzzle.id).toBe(firstId)
    expect([ctrl.drill!.opts.record, ctrl.drill!.opts.secondLook]).toEqual([false, true])

    // Missing the second look does not re-grade or loop
    ctrl.drill!.viewSolution()
    await vi.waitFor(() => expect(ctrl.answered).toBe(true))
    expect(await db.reviews.count()).toBe(reviewsBefore)
    expect(ctrl.queueLeft).toBe(0)

    await ctrl.next()
    expect(ctrl.sessionDone).toBe(true)
  })
})


