import { readFileSync } from 'node:fs'
import { attributesModule, classModule, eventListenersModule, init as initPatch, styleModule, type VNode } from 'snabbdom'
import { createEmptyCard } from 'ts-fsrs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CertifyOptions, Engine } from './analysis/engine'
import { db, type Puzzle } from './db'
import { Drill, runProgress, SessionReview, type Outcome } from './drill'
import { CERT_RUN_VERSION, EXPLAIN_VERSION } from './explain'
import { prefetchPuzzles, prefetchTried, whileExplaining } from './pipeline'
import { ORANGE } from './puzzles/whyShapes'
import { buildPacket, validReport, type EngineReport } from './server/packet'
import { formatPonderLine, type PonderPriors } from './server/ponderPriors'
import { plain } from './server/render'
import { puzzleSide } from './views/drill'

// Legal's mate: 6. Bxf7+ Ke7 7. Nd5#
const legal: Puzzle = {
  id: 'p:legal', gameId: '', ply: 11, fen: 'rn1qkbnr/ppp2pp1/3p3p/4N3/2B1P3/2N5/PPPP1PPP/R1BbK2R w KQkq - 0 6',
  played: 'e1d1', solution: ['c4f7', 'e8e7', 'c3d5'], solutionLen: 2, type: 'missed-win', tag: 'mate', swingCp: 900, card: createEmptyCard(),
}

let outcomes: Outcome[]
const drill = (p = legal) => {
  const d = new Drill(p, () => {}, { record: true, onFinish: o => outcomes.push(o) })
  return d
}
const lastReview = async () => (await db.reviews.orderBy('at').last())!
const flush = async () => {
  await vi.advanceTimersByTimeAsync(1000)
  await new Promise(r => setImmediate(r))
}

beforeEach(async () => {
  outcomes = []
  await db.reviews.clear()
  await db.certs.clear()
  await db.explanations.clear()
  await db.profile.clear()
  await db.puzzles.put(legal)
  // Only the drill's own timers; IndexedDB (fake-indexeddb) keeps real ones
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => vi.useRealTimers())

describe('puzzle flow', () => {
  it('a clean solve plays the reply and records a solve', async () => {
    const d = drill()
    await flush()
    expect(d.move('c4', 'f7')).toBe(true)
    expect(d.feedback).toBe('good')
    await flush() // opponent's Ke7
    expect(d.move('c3', 'd5')).toBe(true)
    await flush()
    await vi.waitFor(() => expect(outcomes).toEqual(['clean']))
    expect((await lastReview()).solved).toBe(true)
  })

  it('a wrong move is taken back, the player can retry, and the miss counts', async () => {
    const d = drill()
    await flush()
    d.move('e1', 'd1')
    expect(d.feedback).toBe('fail')
    expect(d.move('c4', 'f7')).toBe(false) // still showing the wrong move
    await flush()
    expect(d.move('c4', 'f7')).toBe(true)
    await flush()
    d.move('c3', 'd5')
    await flush()
    await vi.waitFor(() => expect(outcomes).toEqual(['missed']))
    expect(await db.reviews.count()).toBe(1)
    expect((await lastReview()).solved).toBe(false)
    expect(d.misses).toEqual(['Kxd1'])
    expect(d.firstTry).toBe('e1d1')
    expect(d.solvedMove).toBeUndefined()
  })

  it('accepts any mate, not only the listed move', async () => {
    // Back-rank: Ra8# is the listed move, Rb8# mates too
    const twoMates: Puzzle = { ...legal, id: 'p:two', fen: '6k1/5ppp/8/8/8/8/5PPP/RR4K1 w - - 0 1', solution: ['a1a8'], solutionLen: 1 }
    await db.puzzles.put(twoMates)
    const d = drill(twoMates)
    await flush()
    d.move('b1', 'b8')
    await flush()
    await vi.waitFor(() => expect(outcomes).toEqual(['clean']))
  })

  it('a hinted solve is hard, not a miss', async () => {
    const d = drill()
    await flush()
    d.hint()
    d.move('c4', 'f7')
    await flush()
    d.move('c3', 'd5')
    await flush()
    await vi.waitFor(() => expect(outcomes).toEqual(['hinted']))
    expect(await lastReview()).toMatchObject({ solved: true, hinted: true })
  })

  it('viewing the solution counts as a miss and shows the whole line', async () => {
    const d = drill()
    await flush()
    d.viewSolution()
    await flush()
    await vi.waitFor(() => expect(outcomes).toEqual(['shown']))
    expect(d.nodes.filter(n => n.solution).map(n => n.san)).toEqual(['Bxf7+', 'Ke7', 'Nd5#'])
    expect((await lastReview()).solved).toBe(false)
    // free play afterwards
    expect(d.state).toBe('view')
  })
})

describe('check highlight', () => {
  // A stand-in board that keeps the last value set for each key
  const fakeBoard = () => {
    const state: Record<string, unknown> = {}
    const cg = { set: (c: Record<string, unknown>) => Object.assign(state, c), setAutoShapes: () => {}, selectSquare: () => {}, destroy: () => {} }
    return { cg: cg as unknown as Parameters<Drill['useBoard']>[0], state }
  }

  it('names the king in check when a wrong move gives check', async () => {
    const d = drill()
    const { cg, state } = fakeBoard()
    d.useBoard(cg)
    await flush()
    d.move('c4', 'b5')
    expect(state.check).toBe('black')
    expect(state.turnColor).toBe('black')
  })

  it("a previewed checking move lights up the checked king, not the mover's", async () => {
    const d = drill()
    const { cg, state } = fakeBoard()
    d.useBoard(cg)
    await flush()
    d.viewSolution()
    await flush()
    const after = 'rn1qkbnr/ppp2Bp1/3p3p/4N3/4P3/2N5/PPPP1PPP/R1BbK2R b KQkq - 0 6'
    d.preview({ from: 'c4', to: 'f7', fen: legal.fen, after })
    expect(state.check).toBe(false)
    expect(state.turnColor).toBe('white')
    await vi.advanceTimersByTimeAsync(200)
    expect(state.check).toBe('black')
    expect(state.turnColor).toBe('black')
  })
})

describe('SessionReview', () => {
  it('stays put with nothing completed and while live', () => {
    const r = new SessionReview()
    expect(r.back()).toBeUndefined()
    expect(r.canBack).toBe(false)
    expect(r.canForward).toBe(false)
    r.onComplete()
    expect(r.canBack).toBe(true)
    expect(r.canForward).toBe(false)
    expect(r.forward()).toBeUndefined() // live already: forward is a no-op
    expect(r.viewing).toBeUndefined()
  })

  it('steps back one at a time through the completed puzzles, capped at the first', () => {
    const r = new SessionReview()
    for (let i = 0; i < 3; i++) r.onComplete()
    expect(r.back()).toBe(2)
    expect(r.viewing).toBe(2)
    expect(r.back()).toBe(1)
    expect(r.back()).toBe(0)
    expect(r.back()).toBe(0) // capped: never before the first puzzle
    expect(r.viewing).toBe(0)
  })

  it('returns to the live puzzle stepping forward past the last completed', () => {
    const r = new SessionReview()
    for (let i = 0; i < 2; i++) r.onComplete()
    r.back()
    r.back()
    expect(r.forward()).toBe(1)
    expect(r.forward()).toBeUndefined() // past the last: back to the live puzzle
    expect(r.viewing).toBeUndefined()
    expect(r.canForward).toBe(false)
  })

  it('keeps indexes stable as new puzzles complete mid-review', () => {
    const r = new SessionReview()
    r.onComplete()
    r.onComplete()
    expect(r.back()).toBe(1)
    r.onComplete() // the live one finished while a review is on screen
    expect(r.viewing).toBe(1)
    expect(r.back()).toBe(0)
    expect(r.forward()).toBe(1)
    expect(r.forward()).toBe(2)
    expect(r.forward()).toBeUndefined()
  })

  it('reset clears the history for a new session', () => {
    const r = new SessionReview()
    r.onComplete()
    r.back()
    r.reset()
    expect(r.viewing).toBeUndefined()
    expect(r.canBack).toBe(false)
  })
})

describe('a puzzle with its own explanation', () => {
  it('opens Why? on the puzzle position with the stored text, and closes it again', async () => {
    const d = new Drill(legal, () => {}, { record: false, note: 'Bxf7+ drives the king out.', arrows: [{ orig: 'c4', dest: 'f7', brush: 'green' }] })
    await flush()
    d.viewSolution()
    await flush()
    d.go(1)
    d.toggleWhy()
    expect([d.showWhy, d.cursor]).toEqual([true, d.start])
    expect(d.shapes).toEqual([{ orig: 'c4', dest: 'f7', brush: 'green' }])
    expect(d.why).toEqual({ slots: [{ slot: 'why', segments: [{ text: 'Bxf7+ drives the king out.' }] }] })
    d.toggleWhy()
    expect(d.showWhy).toBe(false)
    expect(d.why?.slots).toHaveLength(1)
  })

  it('reports a shown explanation once, with its position and text, and never the text of a sample', async () => {
    const sent: unknown[] = []
    const fetchFn = (async (_: string, init: RequestInit) => (sent.push(JSON.parse(init.body as string)), new Response('{}'))) as unknown as typeof fetch
    const sample = new Drill(legal, () => {}, { record: false, note: 'Bxf7+ drives the king out.' })
    await flush()
    sample.viewSolution()
    await flush()
    sample.toggleWhy()
    expect(sample.canFlagWhy).toBe(false)
    sample.flagWhy(fetchFn)

    const d = new Drill(legal, () => {}, { record: false })
    await flush()
    expect(d.canFlagWhy).toBe(false)
    d.why = { slots: [{ slot: 'whatHappened', segments: [{ text: 'You played ' }, { text: 'Ke2' }, { text: '.' }] }, { slot: 'why', segments: [{ text: 'It let the rook go.' }] }], floor: true }
    d.flagWhy(fetchFn)
    d.flagWhy(fetchFn)
    expect(d.whyFlagged).toBe(true)
    expect(sent).toEqual([expect.objectContaining({ fen: legal.fen, best: legal.solution[0], floor: true, text: 'You played Ke2.\nIt let the rook go.' })])
  })

  it('has no explanation to open while the puzzle is being played', async () => {
    const d = new Drill(legal, () => {}, { record: false, note: 'Bxf7+ drives the king out.' })
    await flush()
    d.toggleWhy()
    expect([d.showWhy, d.why]).toEqual([false, undefined])
  })
})

// The arrows of "Why?" on a position the offline gate keeps a certification
// report for: ...Rae8 left the queen on a5 to the queen on d2, and ...Qxd2+
// was the move. The report's runs are what the browser stores in db.certs.
describe('the arrows of Why?', () => {
  const report = (JSON.parse(readFileSync('src/server/fixtures/gate-reports.json', 'utf8')) as EngineReport[]).find(r => r.fen.startsWith('r4rk1/pp4pp/1np2p1n/q1bpp2b'))!
  const queen: Puzzle = { ...legal, id: 'p:queen', fen: report.fen, played: report.played!.uci, solution: report.solution, solutionLen: 1 }
  const certify = () => db.certs.put({ puzzleId: queen.id, version: CERT_RUN_VERSION, runs: { best: report.best, threat: report.threat ?? [], played: report.played!.runs }, createdAt: 0 })
  const red = { orig: 'a8', dest: 'e8', brush: 'red' }
  const orange = { orig: 'd2', dest: 'a5', brush: ORANGE }
  const green = { orig: 'a5', dest: 'd2', brush: 'green' }

  let requests: ReturnType<typeof vi.fn>
  beforeEach(() => {
    requests = vi.fn(() => Promise.reject(new Error('offline')))
    vi.stubGlobal('fetch', requests)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('are on the puzzle position of a missed puzzle from what is stored, with no request made', async () => {
    await certify()
    const d = new Drill(queen, () => {}, { record: false })
    await flush()
    d.move('a8', 'e8')
    await flush()
    expect(d.shapes).toEqual([])
    d.move('a5', 'd2')
    await flush()
    expect([d.outcome, d.shapes]).toEqual(['missed', []])
    d.go(d.start)
    expect(d.shapes).toEqual([red, orange, green])
    expect(requests).not.toHaveBeenCalled()
  })

  it('are up as soon as the solution is viewed, clear on a step into the line and return on the step back', async () => {
    await certify()
    const d = new Drill(queen, () => {}, { record: false })
    await flush()
    d.viewSolution()
    expect([d.cursor, d.shapes]).toEqual([d.start, [red, orange, green]])
    d.go(d.cursor + 1)
    expect(d.shapes).toEqual([])
    d.go(d.start)
    expect(d.shapes).toEqual([red, orange, green])
  })

  it('are the move played and the best move when no threat is stored', async () => {
    const d = new Drill(queen, () => {}, { record: false })
    await flush()
    d.viewSolution()
    expect(d.shapes).toEqual([red, green])
  })

  it('reach the board when Why? is opened, before a request starts, and stay when the answer fails', async () => {
    await certify()
    const drawn: unknown[] = []
    const cg = { set: () => {}, setAutoShapes: (s: unknown) => drawn.push(s), selectSquare: () => {}, destroy: () => {} }
    const d = new Drill(queen, () => {}, { record: false, certEngines: [] })
    d.useBoard(cg as unknown as Parameters<Drill['useBoard']>[0])
    await flush()
    d.move('a5', 'd2')
    await flush()
    expect([d.outcome, d.shapes]).toEqual(['clean', []])
    d.toggleWhy()
    expect(drawn.at(-1)).toEqual([red, orange, green])
    expect(requests).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(d.why?.error).toBeDefined())
    expect(d.why?.slots).toBeUndefined()
    expect(requests).toHaveBeenCalled()
    expect(d.shapes).toEqual([red, orange, green])
    d.toggleWhy()
    expect(drawn.at(-1)).toEqual([])
  })
})

describe('runProgress', () => {
  it('counts the puzzle on the board as one more until it is answered', () => {
    expect(runProgress(2, 4, false)).toEqual({ at: 3, total: 7 })
    expect(runProgress(3, 4, true)).toEqual({ at: 3, total: 7 })
  })

  it('ends on the last puzzle, not one past it', () => {
    expect(runProgress(7, 0, true)).toEqual({ at: 7, total: 7 })
  })

  it('points at an earlier puzzle while it is looked at again', () => {
    expect(runProgress(3, 4, false, 0)).toEqual({ at: 1, total: 8 })
  })
})

describe('Drill post-solve analysis tree and Ceval', () => {
  const mockEngine = () => {
    const calls: { fen: string; stopped: boolean; emit?: (lines: { eval: { cp: number }; pv: string[]; depth: number; multipv: number }[], depth: number) => void }[] = []
    const engine = {
      stream(fen: string, _opts: unknown, onUpdate: (lines: { eval: { cp: number }; pv: string[]; depth: number; multipv: number }[], depth: number) => void) {
        const entry = { fen, stopped: false, emit: onUpdate }
        calls.push(entry)
        return { stop: () => { entry.stopped = true } }
      },
    }
    return { engine: engine as unknown as NonNullable<ConstructorParameters<typeof Drill>[2]>['engine'], calls }
  }

  it('branches non-destructively in view mode and supports goPath and playLine', async () => {
    const d = drill()
    await flush()
    d.viewSolution()
    await flush()
    // Mainline at root is Bxf7+ Ke7 Nd5#
    expect(d.root.children[0].id).toBe('c4f7')
    // Play a side variation from startPath without truncating mainline
    d.go(d.start)
    expect(d.move('e1', 'd1')).toBe(true)
    expect(d.path).toEqual(['e1d1'])
    expect(d.root.children.map(c => c.id)).toEqual(['c4f7', 'e1d1'])

    // Jump back to start and play a multi-move PV line
    d.goPath(d.startPath)
    d.playLine(['e1d1', 'd6e5'])
    expect(d.path).toEqual(['e1d1', 'd6e5'])
    expect(d.root.children[0].id).toBe('c4f7')
  })

  it('starts Ceval only in view mode, respects Why?/preview arrow priority, and stops on destroy', async () => {
    localStorage.setItem('lidrill.ceval', '1')
    const { engine, calls } = mockEngine()
    const drawn: unknown[] = []
    const cg = { set: () => {}, setAutoShapes: (s: unknown) => drawn.push(s), selectSquare: () => {}, destroy: () => {} }
    const d = new Drill(legal, () => {}, { record: false, engine, arrows: [{ orig: 'c4', dest: 'f7', brush: 'green' }] })
    d.useBoard(cg as unknown as Parameters<Drill['useBoard']>[0])
    await flush()
    expect(calls).toHaveLength(0)

    d.viewSolution()
    await flush()
    expect(calls).toHaveLength(1)
    // Emit engine best move on start position
    calls[0].emit!([{ eval: { cp: 500 }, pv: ['c4f7'], depth: 12, multipv: 1 }], 12)
    // At startPath after shown solution, Why? arrows take priority over ceval paleBlue
    expect(d.shapes).toEqual([{ orig: 'c4', dest: 'f7', brush: 'green' }])

    // Stepping off startPath shows ceval paleBlue arrow
    d.go(1)
    expect(calls).toHaveLength(2)
    calls[1].emit!([{ eval: { cp: -500 }, pv: ['e8e7'], depth: 12, multipv: 1 }], 12)
    expect(d.shapes).toEqual([{ orig: 'e8', dest: 'e7', brush: 'paleBlue' }])

    // Previewing owns shapes exclusively even when ceval emits
    const beforePreviewCount = drawn.length
    d.preview({ to: 'f7', fen: legal.fen })
    expect(drawn.length).toBe(beforePreviewCount + 1)
    calls[1].emit!([{ eval: { cp: -520 }, pv: ['e8e7'], depth: 14, multipv: 1 }], 14)
    expect(drawn.length).toBe(beforePreviewCount + 1)

    d.destroy()
    expect(calls.every(c => c.stopped)).toBe(true)
  })

  it('does not paint stale shapes onto unowned shared cg when destroyed during in-flight explain()', async () => {
    let resolveFetch: ((res: Response) => void) | undefined
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(r => (resolveFetch = r))))
    try {
      const drawn: unknown[] = []
      const cg = { set: () => {}, setAutoShapes: (s: unknown) => drawn.push(s), selectSquare: () => {}, destroy: () => {} }
      const d = new Drill(legal, () => {}, { record: false, certEngines: [] })
      d.useBoard(cg as unknown as Parameters<Drill['useBoard']>[0], false)
      await flush()
      d.viewSolution()
      await flush()
      d.toggleWhy() // starts async explain()
      await vi.waitFor(() => expect(resolveFetch).toBeDefined())

      // Replay.continue() destroys the drill and clears the shared board's shapes
      d.destroy()
      const countAfterDestroy = drawn.length

      resolveFetch!(new Response('{}', { status: 500 }))
      await flush()
      expect(drawn.length).toBe(countAfterDestroy)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('pauseCeval and resumeCeval preserve onExplaining pause/resume and keep paused drills quiet', async () => {
    localStorage.setItem('lidrill.ceval', '1')
    const { engine, calls } = mockEngine()
    const d1 = new Drill(legal, () => {}, { record: false, engine })
    const d2 = new Drill(legal, () => {}, { record: false, engine })
    await flush()
    d1.viewSolution()
    d2.viewSolution()
    await flush()

    // Pause d1 (switched away in SessionReview); d2 stays active
    d1.pauseCeval()
    expect(calls[0].stopped).toBe(true)
    const callsBeforeExplain = calls.length

    // Explaining pauses active d2 and resumes only d2, NOT background paused d1
    await whileExplaining(async () => {
      expect(calls[1].stopped).toBe(true)
    })
    expect(calls.length).toBe(callsBeforeExplain + 1)

    // Switch back to d1 and verify onExplaining still pauses and resumes d1
    d2.pauseCeval()
    d1.resumeCeval()
    const resumedCall = calls.at(-1)!
    expect(resumedCall.stopped).toBe(false)
    let pausedDuringExplain = false
    await whileExplaining(async () => {
      pausedDuringExplain = resumedCall.stopped
    })
    expect(pausedDuringExplain).toBe(true)
    expect(calls.at(-1)!.stopped).toBe(false)

    d1.destroy()
    d2.destroy()
  })

  it('mount(el, false) and useBoard(cg, false, false) do not start Ceval', async () => {
    localStorage.setItem('lidrill.ceval', '1')
    const { engine, calls } = mockEngine()
    const d = new Drill(legal, () => {}, { record: false, engine })
    await flush()
    d.state = 'view'

    const host = document.createElement('div')
    document.body.appendChild(host)
    d.mount(host, false)
    await flush()
    expect(calls).toHaveLength(0)

    d.destroy()
    host.remove()
  })
})

describe('Drill suspend and remount while playing', () => {
  const fakeBoard = () => {
    const state: Record<string, unknown> = {}
    const cg = { set: (c: Record<string, unknown>) => Object.assign(state, c), setAutoShapes: () => {}, selectSquare: () => {}, destroy: () => {} }
    return { cg: cg as unknown as Parameters<Drill['useBoard']>[0], state }
  }

  it('preserves mid-puzzle progress (step 2, cursor 2) across suspend and remount', async () => {
    const d = drill()
    d.useBoard(fakeBoard().cg, true)
    await flush()
    expect(d.move('c4', 'f7')).toBe(true)
    await flush() // opponent plays Ke7
    expect([d.step, d.cursor, d.atTip, d.yourTurn]).toEqual([2, 2, true, true])

    d.suspend()
    d.useBoard(fakeBoard().cg, true)
    await Promise.resolve()
    await Promise.resolve()

    expect([d.state, d.step, d.cursor, d.atTip, d.yourTurn]).toEqual(['playing', 2, 2, true, true])
    expect(d.move('c3', 'd5')).toBe(true)
    await flush()
    await vi.waitFor(() => expect(outcomes).toEqual(['clean']))
  })

  it('clears reverting flag on suspend so a remounted drill accepts moves after a miss', async () => {
    const d = drill()
    d.useBoard(fakeBoard().cg, true)
    await flush()
    expect(d.move('e1', 'd1')).toBe(true)
    expect(d.feedback).toBe('fail')
    expect(d.move('c4', 'f7')).toBe(false)

    // Suspend before the 300ms revert timer fires
    d.suspend()
    const b2 = fakeBoard()
    d.useBoard(b2.cg, true)
    await Promise.resolve()
    await Promise.resolve()

    expect([d.state, d.cursor, d.yourTurn]).toEqual(['playing', 0, true])
    expect(d.move('c4', 'f7')).toBe(true)
    await flush()
    expect(d.move('c3', 'd5')).toBe(true)
    await flush()
    await vi.waitFor(() => expect(outcomes).toEqual(['missed']))
  })

  it('reschedules pending opponent reply when suspended at step 1 and remounted', async () => {
    const d = drill()
    d.useBoard(fakeBoard().cg, true)
    await flush()
    expect(d.move('c4', 'f7')).toBe(true)
    expect([d.step, d.cursor, d.yourTurn]).toEqual([1, 1, false])

    // Suspend before the 350ms opponent reply timer fires
    d.suspend()
    d.useBoard(fakeBoard().cg, true)
    await flush()

    expect([d.state, d.step, d.cursor, d.yourTurn]).toEqual(['playing', 2, 2, true])
    expect(d.move('c3', 'd5')).toBe(true)
    await flush()
    await vi.waitFor(() => expect(outcomes).toEqual(['clean']))
  })

  it('replays intro cleanly if suspended before the intro timer fires', async () => {
    const withIntro: Puzzle = {
      ...legal,
      id: 'p:intro',
      before: 'rn1qkbnr/ppp2pp1/3p3p/4N3/2B1P3/2N5/PPPP1PPP/R1B1K2R b KQkq - 0 5',
      lastMove: 'c8d1',
    }
    const d = new Drill(withIntro, () => {}, { record: false })
    d.useBoard(fakeBoard().cg, true)
    await Promise.resolve()
    await Promise.resolve()
    expect(d.cursor).toBe(0)

    // Suspend before 500ms intro timer fires
    d.suspend()
    d.useBoard(fakeBoard().cg, true)
    await flush()

    expect([d.cursor, d.start, d.yourTurn]).toEqual([1, 1, true])
  })

  it('plays the opponent reply only once if a move is made before loaded resolves', async () => {
    const d = drill()
    const host = document.createElement('div')
    document.body.appendChild(host)
    try {
      d.mount(host)
      // Move immediately before loadStored() resolves and useBoard().then() runs
      expect(d.move('c4', 'f7')).toBe(true)
      await new Promise(r => setImmediate(r))
      await vi.advanceTimersByTimeAsync(400)

      expect([d.state, d.step, d.cursor, d.yourTurn]).toEqual(['playing', 2, 2, true])
      expect(d.path).toEqual(['c4f7', 'e8e7'])
      expect(d.move('c3', 'd5')).toBe(true)
      await flush()
      await vi.waitFor(() => expect(outcomes).toEqual(['clean']))
      expect(d.state).toBe('view')
    } finally {
      d.destroy()
      host.remove()
    }
  })
})

describe('nextCard and seeRefutation', () => {
  it('stores nextCard after recording a completed puzzle', async () => {
    const d = drill()
    await flush()
    d.move('c4', 'f7')
    await flush()
    d.move('c3', 'd5')
    await flush()
    await vi.waitFor(() => expect(d.nextCard).toBeDefined())
    expect(d.nextCard!.reps).toBe(1)
    expect(d.reviewId).toBeDefined()
  })

  it('plays the game move and stored refutation reply from startPath without truncating mainline', async () => {
    await db.certs.put({
      puzzleId: legal.id,
      version: CERT_RUN_VERSION,
      runs: {
        played: [{ depth: 16, nodes: 1000, capped: false, lines: [{ eval: { type: 'cp', value: -500 }, pv: ['d6e5'] }] }],
      },
      createdAt: 0,
    })
    const d = new Drill(legal, () => {}, { record: false })
    await flush()
    d.viewSolution()
    await flush()
    expect(d.refutationLine).toEqual(['e1d1', 'd6e5'])

    d.seeRefutation()
    // Branch is immediately inserted without truncating mainline, and starts at startPath (playing p.played)
    expect(d.root.children.map(c => c.id)).toEqual(['c4f7', 'e1d1'])
    expect(d.path).toEqual(['e1d1'])
    await vi.waitFor(() => expect(d.path).toEqual(['e1d1', 'd6e5']), { timeout: 1500 })
  })

  it('falls back to playing just p.played when no stored refutation reply exists', async () => {
    const d = new Drill(legal, () => {}, { record: false })
    await flush()
    d.viewSolution()
    await flush()
    expect(d.refutationLine).toEqual(['e1d1'])

    d.seeRefutation()
    expect(d.path).toEqual(['e1d1'])
  })
})

describe('timed hint, fast Easy rating, and secondLook', () => {
  const fakeBoard = () => {
    const cg = { set: () => {}, setAutoShapes: () => {}, selectSquare: () => {}, destroy: () => {} }
    return cg as unknown as Parameters<Drill['useBoard']>[0]
  }
  const oneMove: Puzzle = {
    ...legal,
    id: 'p:one',
    fen: '6k1/5ppp/8/8/8/8/5PPP/RR4K1 w - - 0 1',
    solution: ['a1a8'],
    solutionLen: 1,
  }

  it('unlocks Hint after 5s before any miss and records outcome as hinted', async () => {
    const d = drill()
    d.useBoard(fakeBoard(), true)
    await flush()
    expect(d.hintReady).toBe(false)
    await vi.advanceTimersByTimeAsync(4500)
    expect(d.hintReady).toBe(true)
    d.hint()
    expect(d.move('c4', 'f7')).toBe(true)
    await flush()
    expect(d.move('c3', 'd5')).toBe(true)
    await flush()
    await vi.waitFor(() => expect(outcomes).toEqual(['hinted']))
    expect(await lastReview()).toMatchObject({ solved: true, hinted: true })
  })

  it('awards Rating.Easy (longer stability) for a fast clean solve on a short puzzle', async () => {
    const fastPuzzle: Puzzle = { ...oneMove, id: 'p:fast' }
    const slowPuzzle: Puzzle = { ...oneMove, id: 'p:slow' }
    await db.puzzles.bulkPut([fastPuzzle, slowPuzzle])

    let clock = 1_700_000_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      const fastDrill = drill(fastPuzzle)
      fastDrill.useBoard(fakeBoard(), true)
      await flush()
      clock += 2000 // 2s < 8s -> Easy
      expect(fastDrill.move('a1', 'a8')).toBe(true)
      await flush()
      await vi.waitFor(() => expect(fastDrill.nextCard).toBeDefined())

      const slowDrill = drill(slowPuzzle)
      slowDrill.useBoard(fakeBoard(), true)
      await flush()
      clock += 12000 // 12s >= 8s -> Good
      expect(slowDrill.move('a1', 'a8')).toBe(true)
      await flush()
      await vi.waitFor(() => expect(slowDrill.nextCard).toBeDefined())

      expect(fastDrill.nextCard!.stability).toBeGreaterThan(slowDrill.nextCard!.stability)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('keeps secondLook drills unrecorded when record is false', async () => {
    await db.puzzles.put(oneMove)
    const d = new Drill(oneMove, () => {}, { record: false, secondLook: true, onFinish: o => outcomes.push(o) })
    d.useBoard(fakeBoard(), true)
    await flush()
    expect(d.opts.secondLook).toBe(true)
    expect(d.move('a1', 'a8')).toBe(true)
    await flush()
    await vi.waitFor(() => expect(outcomes).toEqual(['clean']))
    expect(d.nextCard).toBeUndefined()
    expect(await db.reviews.count()).toBe(0)
  })
})

describe('Why? ponder line, motif pill, and view rendering', () => {
  const report = (JSON.parse(readFileSync('src/server/fixtures/gate-reports.json', 'utf8')) as EngineReport[]).find(r => r.fen.startsWith('r4rk1/pp4pp/1np2p1n/q1bpp2b'))!
  const queen: Puzzle = { ...legal, id: 'p:queen-ponder', fen: report.fen, played: report.played!.uci, solution: report.solution, solutionLen: 1 }
  const patch = initPatch([classModule, attributesModule, styleModule, eventListenersModule])

  function renderDom(vnode: VNode): HTMLElement {
    const host = document.createElement('div')
    document.body.appendChild(host)
    return patch(host, vnode).elm as HTMLElement
  }

  afterEach(() => vi.unstubAllGlobals())

  it('extracts plain motif, formats and links ponderLine, includes it in flagWhy, and renders pill + ponder line', async () => {
    await db.certs.put({
      puzzleId: queen.id,
      version: CERT_RUN_VERSION,
      runs: { best: report.best, threat: report.threat ?? [], played: report.played!.runs },
      createdAt: 0,
    })
    const built = buildPacket(validReport(JSON.parse(JSON.stringify(report)))!)
    if (!built.ok) throw new Error(built.error)
    const packet = built.packet
    const ponder: PonderPriors = {
      userElo: 1350,
      masterElo: 2000,
      bestP: 0.14,
      bestMasterP: 0.78,
      playedP: 0.42,
      topHuman: { uci: report.played!.uci, san: 'Rae8', p: 0.42 },
    }
    const expectedPonder = formatPonderLine(ponder, packet, { membership: 'miss' })
    expect(expectedPonder).toBeTruthy()

    vi.stubGlobal('fetch', async (url: string) => {
      if (url === '/api/challenge') return new Response(JSON.stringify({ nonce: 'abc', exp: Date.now() + 60000, bits: 4, sig: 's' }))
      return new Response(
        JSON.stringify({
          slots: [
            { slot: 'why', text: 'Playing {ref:best} wins the queen.', refs: ['best'] },
            { slot: 'pattern', text: 'Hanging piece', refs: [] },
            { slot: 'nextTime', text: '{ref:habit:blunder-check}', refs: ['habit:blunder-check'] },
          ],
          packet,
          ponder,
          source: 'model',
          version: EXPLAIN_VERSION,
        }),
      )
    })

    const d = new Drill(queen, () => {}, { record: false, certEngines: [] })
    await flush()
    d.viewSolution()
    await flush()
    d.toggleWhy()
    await vi.waitFor(() => expect(d.why?.slots).toBeDefined())

    expect(d.why?.motif).toBe('Hanging piece')
    expect(d.why?.ponderLine).toBeDefined()
    expect(plain(d.why!.ponderLine!)).toBe(expectedPonder)

    const flagged: { text?: string }[] = []
    d.flagWhy((async (_: string, init?: RequestInit) => {
      flagged.push(JSON.parse(String(init?.body)) as { text?: string })
      return new Response('{}')
    }) as unknown as typeof fetch)
    expect(flagged).toHaveLength(1)
    expect(flagged[0].text).toContain('Playing Qxd2+ wins the queen.')
    expect(flagged[0].text).toContain(expectedPonder!)

    const dom = renderDom(puzzleSide(d, []))
    try {
      const summary = dom.querySelector('p.text-sm.leading-relaxed.text-fg')
      expect(summary?.textContent).toBe('Playing Qxd2+ wins the queen.')
      const ponderEl = dom.querySelector('p.text-xs.leading-relaxed.tabular-nums.text-dim')
      expect(ponderEl?.textContent).toBe(expectedPonder)
      const pill = dom.querySelector('span.inline-flex.items-center.rounded-full')
      expect(pill?.textContent).toBe('Hanging piece')
      expect(dom.textContent).toContain('Next time: ')
    } finally {
      dom.remove()
    }
  })

  it('keeps legacy whatHappened and linked pattern slot rendering compatible', async () => {
    const d = new Drill(legal, () => {}, { record: false })
    await flush()
    d.viewSolution()
    await flush()
    d.showWhy = true
    d.why = {
      slots: [
        { slot: 'whatHappened', segments: [{ text: 'In the game, ' }, { text: 'Kxd1', link: { from: 'e1', to: 'd1' }, frame: 'game' }, { text: ' lost.' }] },
        { slot: 'why', segments: [{ text: 'Best was ' }, { text: 'Bxf7+', link: { from: 'c4', to: 'f7' } }, { text: '.' }] },
        { slot: 'pattern', segments: [{ text: 'Your idea: ' }, { text: 'fork', link: { to: 'f7' } }] },
      ],
      floor: true,
    }
    const dom = renderDom(puzzleSide(d, []))
    try {
      const summaryParas = [...dom.querySelectorAll('p.text-sm.leading-relaxed.text-fg')].map(n => n.textContent)
      expect(summaryParas).toEqual(['In the game, Kxd1 lost.', 'Best was Bxf7+.'])
      const linkedPattern = dom.querySelector('p.text-xs.text-dim')
      expect(linkedPattern?.textContent).toBe('Your idea: fork')
      expect(linkedPattern?.querySelector('span[role="button"]')?.textContent).toBe('fork')
      expect(dom.querySelector('span.inline-flex.items-center.rounded-full.font-medium')?.textContent).not.toBe('Your idea: fork')
    } finally {
      dom.remove()
    }
  })
})

describe('priority prefetch scheduler', () => {
  const makeCertEngine = (onCall?: (fen: string, o: CertifyOptions) => Promise<void> | void) =>
    ({
      certify: async (fen: string, o: CertifyOptions) => {
        await onCall?.(fen, o)
        if (o.signal?.aborted) return { lines: [], depth: 0, nodes: 0, capped: true }
        const entry = { pv: ['a8a2'], eval: { type: 'cp' as const, value: 0 } }
        return { lines: Array.from({ length: o.multipv }, () => entry), depth: 18, nodes: 500_000, capped: false, check: { depth: 16, ...entry } }
      },
    }) as unknown as Engine

  const p1: Puzzle = { ...legal, id: 'p:pref1', played: '' }
  const p2: Puzzle = { ...legal, id: 'p:pref2' }

  it('keeps same-puzzle prefetch running during whileExplaining, aborts different puzzle only when engine needed', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(r => {
      releaseFirst = r
    })
    const signals: AbortSignal[] = []
    let p1First = true
    const eng = makeCertEngine(async (_fen, o) => {
      if (o.signal) signals.push(o.signal)
      if (p1First) {
        p1First = false
        await firstGate
      }
    })

    prefetchPuzzles([p1], [eng])
    await vi.waitFor(() => expect(signals).toHaveLength(1))

    // Same puzzle does NOT abort in-flight search
    let abortedInsideSame = true
    await whileExplaining(
      async () => {
        abortedInsideSame = signals[0].aborted
        releaseFirst()
      },
      { puzzleId: p1.id, needsEngine: true },
    )
    expect(abortedInsideSame).toBe(false)
    await vi.waitFor(async () => expect(await db.certs.get(p1.id)).toBeDefined())

    // Pre-mark p1 cached so needsEngine: false does not interrupt p2
    signals.length = 0
    let releaseP2!: () => void
    const p2Gate = new Promise<void>(r => {
      releaseP2 = r
    })
    let holdP2 = true
    const eng2 = makeCertEngine(async (_fen, o) => {
      if (o.signal) signals.push(o.signal)
      if (holdP2) {
        holdP2 = false
        await p2Gate
      }
    })
    prefetchPuzzles([p2], [eng2])
    await vi.waitFor(() => expect(signals).toHaveLength(1))

    await whileExplaining(
      async () => {
        expect(signals[0].aborted).toBe(false)
      },
      { puzzleId: p1.id, needsEngine: false },
    )

    // Different puzzle with needsEngine: true DOES abort p2 immediately
    await whileExplaining(
      async () => {
        expect(signals[0].aborted).toBe(true)
        releaseP2()
      },
      { puzzleId: 'p:other', needsEngine: true },
    )
    await vi.waitFor(async () => expect(await db.certs.get(p2.id)).toBeDefined())
  })

  it('prefetchTried preempts next puzzle, preserves finished jobs, then resumes next puzzle', async () => {
    const calls: string[] = []
    let releaseSecondJob!: () => void
    const secondGate = new Promise<void>(r => {
      releaseSecondJob = r
    })
    const eng = makeCertEngine(async (fen, o) => {
      calls.push(`${o.multipv}:${fen}`)
      if (calls.length === 2) {
        // Signal readiness, then wait until aborted so preemption happens deterministically
        await new Promise<void>(resolve => {
          o.signal?.addEventListener('abort', () => resolve(), { once: true })
          void secondGate.then(resolve)
        })
      }
    })

    prefetchPuzzles([p2], [eng])
    await vi.waitFor(() => expect(calls).toHaveLength(2))

    // Wait until p2's first job is persisted before triggering prefetchTried on p1
    await vi.waitFor(async () => expect(Object.keys((await db.certs.get(p2.id))?.runs ?? {})).toEqual(['best']))

    prefetchTried(p1, 'd2d4', [eng])
    releaseSecondJob()

    await vi.waitFor(async () => {
      const c1 = await db.certs.get(p1.id)
      const c2 = await db.certs.get(p2.id)
      expect(c1?.runs['tried:d2d4']).toHaveLength(1)
      expect(Object.keys(c2?.runs ?? {}).sort()).toEqual(['best', 'played', 'threat'])
    })
    // 1 preserved best + 1 aborted threat + 1 tried + 2 resumed jobs = 5 certify calls
    expect(calls).toHaveLength(5)
  })

  it('Drill.miss triggers prefetchTried for first wrong move at step 0', async () => {
    const calls: CertifyOptions[] = []
    const certEngine = makeCertEngine((_fen, o) => {
      calls.push(o)
    })
    const d = new Drill(legal, () => {}, { record: false, certEngines: [certEngine] })
    await flush()

    expect(d.move('d2', 'd4')).toBe(true)
    expect(d.feedback).toBe('fail')
    expect(d.firstTry).toBe('d2d4')
    await vi.waitFor(async () => {
      const cert = await db.certs.get(legal.id)
      expect(cert?.runs['tried:d2d4']).toHaveLength(1)
    })
    expect(calls).toHaveLength(1)
    d.destroy()
  })
})
