import { Chess } from 'chessops/chess'
import { parseFen } from 'chessops/fen'
import { makeSan } from 'chessops/san'
import { parseSquare, parseUci } from 'chessops/util'
import type { Band } from '../db'
import type { Packet } from './packet'
import type { FrameContext } from './slots'

export interface PonderPriors {
  userElo: number
  masterElo: number
  bestP: number
  bestMasterP: number
  playedP?: number
  triedP?: number
  topHuman?: { uci: string; san: string; p: number }
}

export type PolicyEntry = { uci: string; p: number }
export type PolicyMap = Record<string, PolicyEntry[]>

export const MASTER_ELO = 2400
export const MAX_MASTER_ELO = 2600
export const BAND_DEFAULT_ELO: Record<Band, number> = {
  beginner: 900,
  club: 1400,
  advanced: 2000,
}

const CASTLE_TO_STANDARD: Record<string, string> = {
  e1h1: 'e1g1',
  e1a1: 'e1c1',
  e8h8: 'e8g8',
  e8a8: 'e8c8',
}

export function clampPonderElo(rating: number | undefined, band: Band): number {
  if (rating === undefined || !Number.isFinite(rating) || rating <= 0) return BAND_DEFAULT_ELO[band]
  const rounded = Math.round(rating / 50) * 50
  return Math.min(MAX_MASTER_ELO, Math.max(600, rounded))
}

export function masterEloFor(userElo: number): number {
  if (userElo < 2300) return MASTER_ELO
  if (userElo < 2500) return MAX_MASTER_ELO
  return userElo
}

// Ponder ONNX emits king-to-rook castling (e1h1); normalize to standard e1g1 when the mover is a king.
export function normalizeCastleUci(fen: string, uci: string): string {
  const clean = uci.trim().toLowerCase()
  const mapped = CASTLE_TO_STANDARD[clean]
  if (!mapped) return clean
  const setup = parseFen(fen)
  if (setup.isErr) return clean
  const pos = Chess.fromSetup(setup.value)
  if (pos.isErr) return clean
  const from = parseSquare(clean.slice(0, 2))
  if (from === undefined) return clean
  return pos.value.board.get(from)?.role === 'king' ? mapped : clean
}

export function buildPonderPriors(
  policies: PolicyMap,
  pkt: Packet,
  userElo: number,
  masterElo = masterEloFor(userElo),
): PonderPriors | undefined {
  const userEntries = policies[String(userElo)]
  if (!userEntries || userEntries.length === 0) return undefined

  const fen = pkt.position.fenBefore
  const setup = parseFen(fen)
  const posResult = setup.isOk ? Chess.fromSetup(setup.value) : undefined
  const board = posResult?.isOk ? posResult.value : undefined

  const toMap = (entries: PolicyEntry[]): Map<string, number> => {
    const out = new Map<string, number>()
    for (const entry of entries) {
      if (!entry || typeof entry.uci !== 'string' || !Number.isFinite(entry.p)) continue
      const key = normalizeCastleUci(fen, entry.uci)
      out.set(key, (out.get(key) ?? 0) + Math.max(0, entry.p))
    }
    return out
  }

  const userMap = toMap(userEntries)
  const masterEntries = policies[String(masterElo)]
  const masterMap = masterEntries && masterEntries.length > 0 ? toMap(masterEntries) : userMap

  const bestUci = normalizeCastleUci(fen, pkt.best.uci)
  const bestP = userMap.get(bestUci) ?? 0
  const bestMasterP = masterMap.get(bestUci) ?? 0
  const playedP = pkt.played ? (userMap.get(normalizeCastleUci(fen, pkt.played.uci)) ?? 0) : undefined
  const triedP = pkt.tried ? (userMap.get(normalizeCastleUci(fen, pkt.tried.uci)) ?? 0) : undefined

  let topHuman: PonderPriors['topHuman']
  if (board) {
    const ranked = userEntries
      .filter(e => e && typeof e.uci === 'string' && Number.isFinite(e.p) && e.p >= 0)
      .sort((a, b) => b.p - a.p)
    const top = ranked[0]
    if (top) {
      const normUci = normalizeCastleUci(fen, top.uci)
      const move = parseUci(normUci)
      if (move && board.isLegal(move)) {
        topHuman = {
          uci: normUci,
          san: makeSan(board, move),
          p: userMap.get(normUci) ?? top.p,
        }
      }
    }
  }

  return {
    userElo,
    masterElo,
    bestP,
    bestMasterP,
    ...(playedP !== undefined ? { playedP } : {}),
    ...(triedP !== undefined ? { triedP } : {}),
    ...(topHuman ? { topHuman } : {}),
  }
}

export function formatPonderLine(ponder: PonderPriors, pkt: Packet, frame: FrameContext): string | undefined {
  const pct = (p: number) => (p < 0.005 ? '<1%' : `${Math.round(p * 100)}%`)
  const parts: string[] = []

  if (frame.membership === 'miss') {
    if (pkt.tried && ponder.triedP !== undefined) {
      parts.push(`${pct(ponder.triedP)} at ${ponder.userElo} play ${pkt.tried.san}`)
    } else if (pkt.played && ponder.playedP !== undefined) {
      parts.push(`${pct(ponder.playedP)} at ${ponder.userElo} play ${pkt.played.san}`)
    } else if (
      ponder.topHuman &&
      normalizeCastleUci(pkt.position.fenBefore, ponder.topHuman.uci) !== normalizeCastleUci(pkt.position.fenBefore, pkt.best.uci) &&
      ponder.topHuman.p >= 0.1
    ) {
      parts.push(`Most at ${ponder.userElo} (${pct(ponder.topHuman.p)}) play ${ponder.topHuman.san}`)
    }
  }

  if (ponder.userElo < ponder.masterElo) {
    if (frame.membership === 'miss') {
      parts.push(`${pct(ponder.bestP)} find ${pkt.best.san} vs ${pct(ponder.bestMasterP)} at ${ponder.masterElo}`)
    } else {
      parts.push(`Found by ${pct(ponder.bestP)} at ${ponder.userElo} (${pct(ponder.bestMasterP)} at ${ponder.masterElo})`)
    }
  } else {
    parts.push(`${pct(ponder.bestP)} at ${ponder.userElo} find ${pkt.best.san}`)
  }

  return parts.length ? parts.join(' \u00b7 ') : undefined
}
