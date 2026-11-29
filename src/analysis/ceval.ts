import type { DrawShape } from '@lichess-org/chessground/draw'
import { Chess } from 'chessops/chess'
import { makeFen, parseFen } from 'chessops/fen'
import { makeSan } from 'chessops/san'
import { parseUci } from 'chessops/util'
import type { Eval } from '../db'
import { isExplaining, onExplaining } from '../pipeline'
import { ends } from '../puzzles/whyShapes'
import { nullMoveFen } from '../server/packet'
import { MATED } from './analyze'
import type { Engine, StreamHandle } from './engine'

export interface PvLine {
  eval: Eval // White's POV
  pv: string[] // UCI moves
  sans: string[] // SAN moves (up to 8 plies)
  depth: number
}

const STORAGE_KEY = 'lidrill.ceval'
const TARGET_DEPTH = 20
const THREAT_DEPTH = 18
const MAX_PV_PLIES = 8

function readEnabled(): boolean {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    return stored !== '0' && stored !== 'false'
  } catch {
    return true
  }
}

function writeEnabled(on: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, on ? 'true' : 'false')
  } catch {
    // storage may be unavailable in private browsing or restricted contexts
  }
}

function parsePosition(fen: string): Chess | undefined {
  const setup = parseFen(fen)
  if (setup.isErr) return undefined
  const pos = Chess.fromSetup(setup.value)
  return pos.isOk ? pos.value : undefined
}

function fenKey(fen: string): string {
  return fen.split(' ').slice(0, 4).join(' ')
}

function toWhitePov(e: Eval, turn: 'white' | 'black'): Eval {
  if (turn === 'white') return e
  return {
    cp: e.cp === undefined ? undefined : e.cp === 0 ? 0 : -e.cp,
    mate: e.mate === undefined ? undefined : e.mate === 0 ? 0 : -e.mate,
  }
}

function pvToSans(pos: Chess, pv: string[]): string[] {
  const copy = pos.clone()
  const sans: string[] = []
  for (const uci of pv.slice(0, MAX_PV_PLIES)) {
    const m = parseUci(uci)
    if (!m || !copy.isLegal(m)) break
    sans.push(makeSan(copy, m))
    copy.play(m)
  }
  return sans
}

export class Ceval {
  enabled: boolean
  threat = false
  lines: PvLine[] = []
  depth = 0
  searching = false
  threatMove?: string

  private engine?: Engine
  private onUpdate: () => void
  private fen?: string
  private handle?: StreamHandle
  private paused = false
  private explaining = false
  private unsubExplaining?: () => void

  constructor(engine: Engine | undefined, onUpdate: () => void) {
    this.engine = engine
    this.onUpdate = onUpdate
    this.enabled = readEnabled()
    this.explaining = isExplaining()
    this.ensureExplainingSub()
  }

  private get isPaused(): boolean {
    return this.paused || this.explaining
  }

  private ensureExplainingSub(): void {
    if (!this.engine || this.unsubExplaining) return
    this.explaining = isExplaining()
    this.unsubExplaining = onExplaining(active => {
      if (active) {
        if (this.explaining) return
        this.explaining = true
        this.stopStream()
      } else {
        if (!this.explaining) return
        this.explaining = false
        if (!this.paused) this.restartIfActive()
      }
    })
  }

  private restartIfActive(): void {
    if (!this.engine || !this.enabled || !this.fen || this.isPaused) return
    if (this.threat) {
      const nullFen = nullMoveFen(this.fen)
      if (nullFen) this.startThreatSearch(nullFen)
      return
    }
    const pos = parsePosition(this.fen)
    if (pos && !pos.isEnd()) this.startPositionSearch(this.fen, pos)
  }

  private stopStream(): void {
    this.handle?.stop()
    this.handle = undefined
    this.searching = false
  }

  private startPositionSearch(fen: string, pos: Chess): void {
    if (!this.engine) return
    this.searching = true
    this.handle = this.engine.stream(
      fen,
      { depth: TARGET_DEPTH, multipv: 3 },
      (results, depth) => {
        this.depth = depth
        this.lines = results.map(r => ({
          eval: toWhitePov(r.eval, pos.turn),
          pv: r.pv,
          sans: pvToSans(pos, r.pv),
          depth: r.depth,
        }))
        if (depth >= TARGET_DEPTH) this.searching = false
        this.onUpdate()
      },
      () => {
        if (!this.searching) return
        this.searching = false
        this.onUpdate()
      },
    )
  }

  private startThreatSearch(nullFen: string): void {
    if (!this.engine) return
    this.searching = true
    this.handle = this.engine.stream(
      nullFen,
      { depth: THREAT_DEPTH, multipv: 1 },
      (results, depth) => {
        this.threatMove = results[0]?.pv[0]
        if (depth >= THREAT_DEPTH) this.searching = false
        this.onUpdate()
      },
      () => {
        if (!this.searching) return
        this.searching = false
        this.onUpdate()
      },
    )
  }

  setPosition(fen: string): void {
    this.stopStream()
    this.fen = undefined
    this.threat = false
    this.threatMove = undefined
    this.lines = []
    this.depth = 0
    this.searching = false
    if (!this.engine) return
    this.ensureExplainingSub()

    const pos = parsePosition(fen)
    if (!pos) return
    const canonicalFen = makeFen(pos.toSetup())
    this.fen = canonicalFen

    if (pos.isEnd()) {
      const ev: Eval = pos.isCheckmate() ? { cp: pos.turn === 'white' ? -MATED : MATED } : { cp: 0 }
      this.lines = [{ eval: ev, pv: [], sans: [], depth: 0 }]
      this.onUpdate()
      return
    }

    if (this.enabled && !this.isPaused) this.startPositionSearch(canonicalFen, pos)
  }

  setEnabled(on: boolean): void {
    this.enabled = on
    writeEnabled(on)
    if (!on) {
      this.stopStream()
      this.threat = false
      this.threatMove = undefined
      this.lines = []
      this.depth = 0
      this.onUpdate()
      return
    }
    if (this.fen) this.setPosition(this.fen)
    else this.onUpdate()
  }

  toggleEnabled(): void {
    this.setEnabled(!this.enabled)
  }

  toggleThreat(): void {
    if (!this.engine || !this.enabled || !this.fen) return
    if (this.threat) {
      this.threat = false
      this.threatMove = undefined
      this.stopStream()
      if (!this.isPaused) {
        const pos = parsePosition(this.fen)
        if (pos && !pos.isEnd()) this.startPositionSearch(this.fen, pos)
      }
      this.onUpdate()
      return
    }

    const pos = parsePosition(this.fen)
    if (!pos || pos.isCheck() || pos.isEnd()) return
    const nullFen = nullMoveFen(this.fen)
    if (!nullFen) return

    this.threat = true
    this.threatMove = undefined
    this.stopStream()
    if (!this.isPaused) this.startThreatSearch(nullFen)
    this.onUpdate()
  }

  pause(): void {
    if (this.paused) return
    this.paused = true
    this.stopStream()
  }

  resume(): void {
    if (!this.paused) return
    this.paused = false
    this.restartIfActive()
  }

  stop(): void {
    this.stopStream()
    this.fen = undefined
    this.unsubExplaining?.()
    this.unsubExplaining = undefined
  }

  shapes(pos: Chess): DrawShape[] {
    if (!this.engine || !this.enabled || !this.fen) return []
    const posFen = makeFen(pos.toSetup())
    if (fenKey(posFen) !== fenKey(this.fen)) return []
    const out: DrawShape[] = []
    const best = this.lines[0]?.pv[0]
    if (best) {
      const e = ends(pos, best)
      if (e) out.push({ ...e, brush: 'paleBlue' })
    }
    if (this.threat && this.threatMove) {
      const nullFen = nullMoveFen(posFen)
      const passed = nullFen ? parsePosition(nullFen) : undefined
      const e = passed ? ends(passed, this.threatMove) : undefined
      if (e) out.push({ ...e, brush: 'red' })
    }
    return out
  }
}
