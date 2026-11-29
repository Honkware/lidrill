import { describe, expect, it, vi } from 'vitest'
import { Engine, type SearchResult, type UciEngine } from './engine'

function mockUci() {
  const sent: string[] = []
  let onLineCb: (line: string) => void = () => {}
  let onErrorCb: () => void = () => {}
  let terminated = false
  const uci: UciEngine = {
    send: cmd => sent.push(cmd),
    onLine: cb => {
      onLineCb = cb
    },
    onError: cb => {
      onErrorCb = cb
    },
    terminate: () => {
      terminated = true
    },
  }
  return {
    uci,
    sent,
    emit: (line: string) => onLineCb(line),
    crash: () => onErrorCb(),
    isTerminated: () => terminated,
  }
}

const flush = () => new Promise<void>(r => setTimeout(r, 0))
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'
const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'
const AFTER_D4 = 'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1'

describe('Engine.stream', () => {
  it('streams MultiPV updates and tracks depth progression', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const updates: { lines: SearchResult[]; depth: number }[] = []

    engine.stream(START, { depth: 18, multipv: 3 }, (lines, depth) => {
      updates.push({ lines, depth })
    })
    await flush()

    expect(m.sent.slice(-3)).toEqual([
      'setoption name MultiPV value 3',
      `position fen ${START}`,
      'go depth 18',
    ])

    m.emit('info depth 10 seldepth 14 multipv 1 score cp 35 pv e2e4 e7e5')
    m.emit('info depth 10 seldepth 13 multipv 2 score cp 28 pv d2d4 d7d5')
    m.emit('info depth 10 seldepth 12 multipv 3 score cp 20 pv g1f3 d7d5')
    m.emit('info depth 12 seldepth 16 multipv 1 score cp 40 pv e2e4 c7c5')
    m.emit('bestmove e2e4')

    expect(updates).toHaveLength(4)
    expect(updates[2].depth).toBe(10)
    expect(updates[2].lines.map(l => l.pv[0])).toEqual(['e2e4', 'd2d4', 'g1f3'])
    expect(updates[3].depth).toBe(12)
    expect(updates[3].lines[0].eval).toEqual({ cp: 40 })
  })

  it('ignores lowerbound and upperbound UCI info lines', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const updates: SearchResult[][] = []

    engine.stream(START, { depth: 16, multipv: 2 }, lines => updates.push(lines))
    await flush()

    m.emit('info depth 10 multipv 1 score cp 50 lowerbound nodes 1000 pv e2e4 e7e5')
    m.emit('info depth 10 multipv 1 score cp 10 upperbound pv d2d4 d7d5')
    m.emit('info depth 10 multipv 1 score cp 30 nodes 2000 pv e2e4 e7e5 upperbound')
    m.emit('info depth 10 multipv 1 score cp 32 nodes 2100 pv e2e4 e7e5')
    m.emit('bestmove e2e4')

    expect(updates).toHaveLength(1)
    expect(updates[0][0].eval).toEqual({ cp: 32 })
  })

  it('stops an active stream and suppresses stale callbacks', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const updates: number[] = []
    const onDone = vi.fn()

    const handle = engine.stream(START, { depth: 20, multipv: 3 }, (_, depth) => updates.push(depth), onDone)
    await flush()

    m.emit('info depth 8 multipv 1 score cp 20 pv e2e4 e7e5')
    handle.stop()
    handle.stop() // duplicate stop should not spam UCI

    expect(m.sent.filter(c => c === 'stop')).toHaveLength(1)

    // Info lines arriving after stop() and before bestmove must be ignored
    m.emit('info depth 9 multipv 1 score cp 25 pv e2e4 e7e5')
    m.emit('bestmove e2e4')

    expect(updates).toEqual([8])
    expect(onDone).not.toHaveBeenCalled()
  })

  it('supersedes active and queued streams on rapid consecutive calls', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const fromA: number[] = []
    const fromB: number[] = []
    const fromC: number[] = []

    engine.stream(START, { depth: 20, multipv: 2 }, (_, d) => fromA.push(d))
    await flush()

    // Stream A is now active; start B and C rapidly before A answers bestmove
    engine.stream(AFTER_E4, { depth: 20, multipv: 2 }, (_, d) => fromB.push(d))
    engine.stream(AFTER_D4, { depth: 20, multipv: 2 }, (_, d) => fromC.push(d))

    expect(m.sent.filter(c => c === 'stop')).toHaveLength(1)

    // Stale info from A is discarded; bestmove from A advances queue directly to C (skipping B)
    m.emit('info depth 11 multipv 1 score cp 20 pv e2e4')
    m.emit('bestmove e2e4')
    await flush()

    expect(m.sent).not.toContain(`position fen ${AFTER_E4}`)
    expect(m.sent).toContain(`position fen ${AFTER_D4}`)

    m.emit('info depth 12 multipv 1 score cp -15 pv d7d5')
    m.emit('bestmove d7d5')

    expect(fromA).toEqual([])
    expect(fromB).toEqual([])
    expect(fromC).toEqual([12])
  })

  it('supports nodes-only and depth+nodes go options', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)

    engine.stream(START, { nodes: 50000, multipv: 1 }, () => {})
    await flush()
    expect(m.sent.at(-1)).toBe('go nodes 50000')
    m.emit('bestmove e2e4')
    await flush()

    engine.stream(AFTER_E4, { depth: 12, nodes: 25000, multipv: 1 }, () => {})
    await flush()
    expect(m.sent.at(-1)).toBe('go depth 12 nodes 25000')
    m.emit('bestmove e7e5')
  })

  it('recovers queue cleanly when worker crashes mid-stream', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const onDone = vi.fn()

    engine.stream(START, { depth: 20, multipv: 3 }, () => {}, onDone)
    await flush()

    m.crash()
    expect(onDone).toHaveBeenCalledTimes(1)
    await flush()

    const next = engine.search(AFTER_E4, 10)
    await flush()
    expect(m.sent).toContain(`position fen ${AFTER_E4}`)
    m.emit('info depth 10 multipv 1 score cp -10 pv e7e5')
    m.emit('bestmove e7e5')
    const res = await next
    expect(res).toEqual({ eval: { cp: -10 }, pv: ['e7e5'], depth: 10, multipv: 1 })
  })

  it('invokes onDone when a stream finishes naturally via early bestmove', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const onDone = vi.fn()

    engine.stream(START, { depth: 20, multipv: 3 }, () => {}, onDone)
    await flush()

    m.emit('info depth 2 multipv 1 score mate 1 pv e2e4')
    expect(onDone).not.toHaveBeenCalled()
    m.emit('bestmove e2e4')
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  it('waits for worker restart backoff before dispatching queued streams and stops cleanly after max restarts', async () => {
    vi.useFakeTimers()
    try {
      const workers: ReturnType<typeof mockUci>[] = []
      const engine = new Engine(() => {
        const w = mockUci()
        workers.push(w)
        return w.uci
      })

      const done1 = vi.fn()
      engine.stream(START, { depth: 20, multipv: 1 }, () => {}, done1)
      await vi.advanceTimersByTimeAsync(0)
      expect(workers).toHaveLength(1)

      // Crash worker #1, then immediately queue a stream during the 500ms restart backoff
      workers[0].crash()
      expect(done1).toHaveBeenCalledTimes(1)
      expect(workers[0].isTerminated()).toBe(true)

      const sentBeforeBackoff = workers[0].sent.length
      const updates2: number[] = []
      const done2 = vi.fn()
      engine.stream(AFTER_E4, { depth: 20, multipv: 1 }, (_, d) => updates2.push(d), done2)
      await vi.advanceTimersByTimeAsync(100)

      // Terminated worker #1 must never receive the queued stream
      expect(workers[0].sent).toHaveLength(sentBeforeBackoff)
      expect(workers).toHaveLength(1)

      // After 500ms backoff, worker #2 starts and runs the queued stream
      await vi.advanceTimersByTimeAsync(400)
      expect(workers).toHaveLength(2)
      expect(workers[1].sent).toContain(`position fen ${AFTER_E4}`)

      workers[1].emit('info depth 12 multipv 1 score cp -20 pv e7e5')
      workers[1].emit('bestmove e7e5')
      expect(updates2).toEqual([12])
      expect(done2).toHaveBeenCalledTimes(1)

      // Exhaust remaining restarts (restarts 2 and 3, then 4th crash hits max)
      workers[1].crash()
      await vi.advanceTimersByTimeAsync(1000)
      expect(workers).toHaveLength(3)

      workers[2].crash()
      await vi.advanceTimersByTimeAsync(2000)
      expect(workers).toHaveLength(4)

      workers[3].crash()
      await vi.advanceTimersByTimeAsync(5000)
      expect(workers).toHaveLength(4)

      // Subsequent stream must resolve cleanly and invoke onDone instead of hanging
      const doneAfterExhausted = vi.fn()
      engine.stream(AFTER_D4, { depth: 10, multipv: 1 }, () => {}, doneAfterExhausted)
      await vi.advanceTimersByTimeAsync(0)
      expect(doneAfterExhausted).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects depth regression and waits for multipv 1 before emitting updates', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const updates: { lines: SearchResult[]; depth: number }[] = []

    engine.stream(START, { depth: 20, multipv: 3 }, (lines, depth) => {
      updates.push({ lines, depth })
    })
    await flush()

    // multipv 2 arriving before multipv 1 must not be exposed as lines[0]
    m.emit('info depth 10 multipv 2 score cp 15 pv d2d4 d7d5')
    expect(updates).toHaveLength(0)

    m.emit('info depth 10 multipv 1 score cp 35 pv e2e4 e7e5')
    expect(updates).toHaveLength(1)
    expect(updates[0].depth).toBe(10)
    expect(updates[0].lines.map(l => l.pv[0])).toEqual(['e2e4', 'd2d4'])

    // Advance multipv 1 to depth 12, then send stale depth 11 info (must be ignored)
    m.emit('info depth 12 multipv 1 score cp 50 pv e2e4 c7c5')
    m.emit('info depth 11 multipv 1 score cp 20 pv c2c4 e7e5')
    m.emit('info depth 9 multipv 2 score cp 10 pv g1f3 d7d5')
    m.emit('bestmove e2e4')

    expect(updates).toHaveLength(2)
    expect(updates[1].depth).toBe(12)
    expect(updates[1].lines[0].eval).toEqual({ cp: 50 })
    expect(updates[1].lines[1].pv[0]).toBe('d2d4')
  })

  it('includes multipv: 1 in search() fallback when no info line arrives', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)

    const p = engine.search(START, 10)
    await flush()
    m.emit('bestmove (none)')

    const res = await p
    expect(res).toEqual({ eval: { cp: 0 }, pv: [], depth: 0, multipv: 1 })
  })
})
