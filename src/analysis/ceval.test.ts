import { Chess } from 'chessops/chess'
import { INITIAL_FEN, parseFen } from 'chessops/fen'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isExplaining, onExplaining, whileExplaining } from '../pipeline'
import { MATED } from './analyze'
import { Ceval } from './ceval'
import { Engine, type UciEngine } from './engine'

function mockUci() {
  const sent: string[] = []
  let onLineCb: (line: string) => void = () => {}
  let onErrorCb: () => void = () => {}
  const uci: UciEngine = {
    send: cmd => sent.push(cmd),
    onLine: cb => {
      onLineCb = cb
    },
    onError: cb => {
      onErrorCb = cb
    },
  }
  return {
    uci,
    sent,
    emit: (line: string) => onLineCb(line),
    crash: () => onErrorCb(),
  }
}

const flush = () => new Promise<void>(r => setTimeout(r, 0))
const posOf = (fen: string) => Chess.fromSetup(parseFen(fen).unwrap()).unwrap()

const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'
const CASTLE_FEN = 'r3k2r/pppq1ppp/2npbn2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQK2R w KQkq - 4 6'
const PROMO_FEN = '8/4P2k/8/8/8/8/8/4K3 w - - 0 1'
const IN_CHECK_FEN = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3'
const WHITE_MATED_FEN = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3' // fool's mate
const BLACK_MATED_FEN = 'r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4' // scholar's mate
const STALEMATE_FEN = '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1'
const QUIET_CHECK_FEN = '4k3/8/8/8/8/8/4r3/4K3 w - - 0 1'

describe('Ceval', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('persists enabled state in localStorage under lidrill.ceval with default true', () => {
    const a = new Ceval(undefined, () => {})
    expect(a.enabled).toBe(true)

    a.toggleEnabled()
    expect(a.enabled).toBe(false)
    expect(localStorage.getItem('lidrill.ceval')).toBe('false')

    const b = new Ceval(undefined, () => {})
    expect(b.enabled).toBe(false)

    b.setEnabled(true)
    expect(b.enabled).toBe(true)
    expect(localStorage.getItem('lidrill.ceval')).toBe('true')
    a.stop()
    b.stop()
  })

  it('is a no-op when engine is undefined', () => {
    const updates = vi.fn()
    const ceval = new Ceval(undefined, updates)
    ceval.setPosition(INITIAL_FEN)
    ceval.toggleThreat()

    expect(ceval.searching).toBe(false)
    expect(ceval.lines).toEqual([])
    expect(ceval.threat).toBe(false)
    expect(ceval.shapes(posOf(INITIAL_FEN))).toEqual([])
    expect(updates).not.toHaveBeenCalled()
    ceval.stop()
  })

  it('converts UCI side-to-move scores to White POV for both cp and mate', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const updates = vi.fn()
    const ceval = new Ceval(engine, updates)

    // White to move: scores stay positive
    ceval.setPosition(INITIAL_FEN)
    await flush()
    m.emit('info depth 14 multipv 1 score cp 45 pv e2e4 e7e5')
    m.emit('info depth 14 multipv 2 score mate 3 pv d2d4 d7d5')
    expect(ceval.lines[0].eval).toEqual({ cp: 45 })
    expect(ceval.lines[1].eval).toEqual({ mate: 3 })
    m.emit('bestmove e2e4')

    // Black to move: UCI positive score means Black is better -> negative in White POV
    ceval.setPosition(AFTER_E4)
    await flush()
    m.emit('info depth 15 multipv 1 score cp 60 pv c7c5 g1f3')
    m.emit('info depth 15 multipv 2 score mate -2 pv e7e5 g1f3')
    expect(ceval.lines[0].eval).toEqual({ cp: -60 })
    expect(ceval.lines[1].eval).toEqual({ mate: 2 })
    m.emit('bestmove c7c5')

    ceval.stop()
  })

  it('converts PV moves to SAN including castling, promotion, and 8-ply truncation', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const ceval = new Ceval(engine, () => {})

    // Long PV from starting position truncated to 8 plies
    ceval.setPosition(INITIAL_FEN)
    await flush()
    m.emit('info depth 12 multipv 1 score cp 25 pv e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7')
    expect(ceval.lines[0].sans).toEqual(['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6'])
    m.emit('bestmove e2e4')

    // Castling SAN + paleBlue arrow normalized via ends()
    ceval.setPosition(CASTLE_FEN)
    await flush()
    m.emit('info depth 12 multipv 1 score cp 10 pv e1g1 e8g8')
    expect(ceval.lines[0].sans).toEqual(['O-O', 'O-O'])
    expect(ceval.shapes(posOf(CASTLE_FEN))).toEqual([{ orig: 'e1', dest: 'g1', brush: 'paleBlue' }])
    m.emit('bestmove e1g1')

    // Promotion SAN
    ceval.setPosition(PROMO_FEN)
    await flush()
    m.emit('info depth 12 multipv 1 score mate 4 pv e7e8q h7g7')
    expect(ceval.lines[0].sans).toEqual(['e8=Q', 'Kg7'])
    m.emit('bestmove e7e8q')

    ceval.stop()
  })

  it('handles checkmate and stalemate immediately without calling the engine', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const updates = vi.fn()
    const ceval = new Ceval(engine, updates)

    const before = m.sent.length
    ceval.setPosition(WHITE_MATED_FEN)
    expect(ceval.lines).toEqual([{ eval: { cp: -MATED }, pv: [], sans: [], depth: 0 }])
    expect(ceval.searching).toBe(false)

    ceval.setPosition(BLACK_MATED_FEN)
    expect(ceval.lines).toEqual([{ eval: { cp: MATED }, pv: [], sans: [], depth: 0 }])

    ceval.setPosition(STALEMATE_FEN)
    expect(ceval.lines).toEqual([{ eval: { cp: 0 }, pv: [], sans: [], depth: 0 }])

    await flush()
    expect(m.sent.length).toBe(before)
    expect(updates).toHaveBeenCalledTimes(3)
    ceval.stop()
  })

  it('runs threat mode on nullMoveFen, draws red arrow, blocks in check, and resets on setPosition', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const ceval = new Ceval(engine, () => {})

    // Position where White is not in check
    ceval.setPosition(CASTLE_FEN)
    await flush()
    m.emit('info depth 14 multipv 1 score cp 20 pv e1g1')

    // Toggle threat on: aborts normal search and runs multipv 1 on nullMoveFen
    ceval.toggleThreat()
    expect(ceval.threat).toBe(true)
    m.emit('bestmove e1g1')
    await flush()

    expect(m.sent).toContain('setoption name MultiPV value 1')
    const threatPosCmd = m.sent.filter(c => c.startsWith('position fen ')).at(-1)!
    expect(threatPosCmd).toContain(' b KQkq - ')

    m.emit('info depth 14 multipv 1 score cp 150 pv c5f2')
    expect(ceval.threatMove).toBe('c5f2')
    expect(ceval.shapes(posOf(CASTLE_FEN))).toEqual([
      { orig: 'e1', dest: 'g1', brush: 'paleBlue' },
      { orig: 'c5', dest: 'f2', brush: 'red' },
    ])

    // Toggling threat off restarts normal search
    ceval.toggleThreat()
    expect(ceval.threat).toBe(false)
    expect(ceval.threatMove).toBeUndefined()
    m.emit('bestmove c5f2')
    await flush()
    expect(m.sent.filter(c => c === 'setoption name MultiPV value 3').length).toBeGreaterThanOrEqual(2)
    m.emit('bestmove e1g1')

    // Moving to a new position resets threat
    ceval.toggleThreat()
    expect(ceval.threat).toBe(true)
    ceval.setPosition(QUIET_CHECK_FEN)
    expect(ceval.threat).toBe(false)
    expect(ceval.threatMove).toBeUndefined()
    m.emit('bestmove (none)')
    await flush()

    // In-check position refuses threat mode
    ceval.toggleThreat()
    expect(ceval.threat).toBe(false)
    m.emit('bestmove e1f1')

    // Checkmate position also refuses threat mode
    ceval.setPosition(IN_CHECK_FEN)
    ceval.toggleThreat()
    expect(ceval.threat).toBe(false)

    ceval.stop()
  })

  it('pauses during whileExplaining and resumes afterwards, and unsubscribes on stop()', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const ceval = new Ceval(engine, () => {})

    ceval.setPosition(INITIAL_FEN)
    await flush()
    expect(ceval.searching).toBe(true)

    let release!: () => void
    const explainingDone = whileExplaining(
      () =>
        new Promise<void>(r => {
          release = r
        }),
    )

    // Paused immediately when whileExplaining starts
    expect(ceval.searching).toBe(false)
    expect(m.sent).toContain('stop')
    m.emit('bestmove e2e4')
    await flush()

    const goCountWhilePaused = m.sent.filter(c => c.startsWith('go ')).length
    release()
    await explainingDone
    await flush()

    // Resumed after whileExplaining finishes
    expect(ceval.searching).toBe(true)
    expect(m.sent.filter(c => c.startsWith('go ')).length).toBe(goCountWhilePaused + 1)

    // After stop(), future whileExplaining calls must not resume this Ceval
    ceval.stop()
    m.emit('bestmove e2e4')
    await flush()
    const goCountAfterStop = m.sent.filter(c => c.startsWith('go ')).length

    await whileExplaining(async () => {})
    await flush()
    expect(m.sent.filter(c => c.startsWith('go ')).length).toBe(goCountAfterStop)
  })

  it('returns no shapes when disabled', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const ceval = new Ceval(engine, () => {})

    ceval.setPosition(INITIAL_FEN)
    await flush()
    m.emit('info depth 10 multipv 1 score cp 20 pv e2e4')
    expect(ceval.shapes(posOf(INITIAL_FEN))).toHaveLength(1)

    ceval.setEnabled(false)
    expect(ceval.shapes(posOf(INITIAL_FEN))).toEqual([])
    m.emit('bestmove e2e4')
    ceval.stop()
  })

  it('returns no shapes when pos does not match the evaluated position', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const ceval = new Ceval(engine, () => {})
    const afterD4D5 = 'rnbqkbnr/ppp1pppp/8/3p4/3P4/8/PPP1PPPP/RNBQKBNR w KQkq - 0 2'

    ceval.setPosition(INITIAL_FEN)
    await flush()
    m.emit('info depth 12 multipv 1 score cp 30 pv e2e4 e7e5')
    m.emit('bestmove e2e4')

    expect(ceval.shapes(posOf(INITIAL_FEN))).toEqual([{ orig: 'e2', dest: 'e4', brush: 'paleBlue' }])
    // e2e4 is still legal in afterD4D5, but shapes() must not draw stale arrows
    expect(ceval.shapes(posOf(afterD4D5))).toEqual([])

    ceval.stop()
  })

  it('clears searching and notifies onUpdate on early bestmove or worker crash', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const updates = vi.fn()
    const ceval = new Ceval(engine, updates)

    ceval.setPosition(INITIAL_FEN)
    await flush()
    expect(ceval.searching).toBe(true)

    // Forced mate finishes well before TARGET_DEPTH (20)
    m.emit('info depth 2 multipv 1 score mate 1 pv e2e4')
    expect(ceval.searching).toBe(true)
    const beforeDone = updates.mock.calls.length
    m.emit('bestmove e2e4')
    expect(ceval.searching).toBe(false)
    expect(updates).toHaveBeenCalledTimes(beforeDone + 1)

    // Worker crash mid-search also clears searching
    ceval.setPosition(AFTER_E4)
    await flush()
    expect(ceval.searching).toBe(true)
    const beforeCrash = updates.mock.calls.length
    m.crash()
    expect(ceval.searching).toBe(false)
    expect(updates).toHaveBeenCalledTimes(beforeCrash + 1)

    ceval.stop()
  })

  it('normalizes -0 to 0 when flipping cp: 0 for Black to move', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const ceval = new Ceval(engine, () => {})

    ceval.setPosition(AFTER_E4)
    await flush()
    m.emit('info depth 12 multipv 1 score cp 0 pv e7e5 g1f3')
    m.emit('bestmove e7e5')

    expect(Object.is(ceval.lines[0].eval.cp, 0)).toBe(true)
    ceval.stop()
  })

  it('does not subscribe to onExplaining when engine is undefined', async () => {
    const pauseSpy = vi.spyOn(Ceval.prototype, 'pause')
    const resumeSpy = vi.spyOn(Ceval.prototype, 'resume')
    try {
      const ceval = new Ceval(undefined, () => {})
      await whileExplaining(async () => {})
      expect(pauseSpy).not.toHaveBeenCalled()
      expect(resumeSpy).not.toHaveBeenCalled()
      ceval.stop()
    } finally {
      pauseSpy.mockRestore()
      resumeSpy.mockRestore()
    }
  })

  it('keeps whileExplaining counter balanced if an onExplaining listener throws', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const unsub = onExplaining(active => {
      if (active) throw new Error('listener boom')
    })
    try {
      const result = await whileExplaining(async () => {
        expect(isExplaining()).toBe(true)
        return 'ok'
      })
      expect(result).toBe('ok')
      expect(isExplaining()).toBe(false)
    } finally {
      unsub()
      warnSpy.mockRestore()
    }
  })

  it('draws best-move and threat arrows when setPosition receives a pseudo-legal en passant square', async () => {
    const m = mockUci()
    const engine = new Engine(m.uci)
    const ceval = new Ceval(engine, () => {})
    const fenWithPseudoEp = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1'
    const pos = posOf(fenWithPseudoEp)

    ceval.setPosition(fenWithPseudoEp)
    await flush()
    m.emit('info depth 14 multipv 1 score cp 20 pv c7c5 g1f3')

    expect(ceval.shapes(pos)).toEqual([{ orig: 'c7', dest: 'c5', brush: 'paleBlue' }])

    ceval.toggleThreat()
    expect(ceval.threat).toBe(true)
    m.emit('bestmove c7c5')
    await flush()

    m.emit('info depth 14 multipv 1 score cp 120 pv d2d4')
    expect(ceval.shapes(pos)).toEqual([
      { orig: 'c7', dest: 'c5', brush: 'paleBlue' },
      { orig: 'd2', dest: 'd4', brush: 'red' },
    ])
    m.emit('bestmove d2d4')

    // Invalid FEN clears stored fen so stale state is not retained
    ceval.setPosition('not a valid fen')
    expect(ceval.shapes(pos)).toEqual([])

    ceval.stop()
  })
})
