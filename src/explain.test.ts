import { createEmptyCard } from 'ts-fsrs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CertifyOptions, Engine } from './analysis/engine'
import { db, type Game, type Puzzle } from './db'
import { certifyReport, contextFor, explain, EXPLAIN_VERSION, isCurrent, kindOf, precertify, precertifyTried, rowId, uploadPacket } from './explain'
import { buildPacket, CERT, REPORT_SCHEMA, validReport, type EngineReport } from './server/packet'
import { clampPonderElo, type PonderPriors } from './server/ponderPriors'
import { templateFloor } from './server/floor'

const fen = 'r3k3/8/8/3N4/8/8/8/4K3 w - - 0 1'
const puzzle: Puzzle = { id: 'g:9', gameId: 'g', ply: 9, fen, played: 'e1e2', solution: ['d5c7', 'e8d7', 'c7a8'], solutionLen: 2, type: 'missed-win', tag: 'mate', swingCp: 500, card: createEmptyCard() }

// The report fakeEngine certifies, as a literal (for building stub responses)
const reportOf = (): EngineReport => ({
  schema: REPORT_SCHEMA,
  fen,
  solution: ['d5c7', 'e8d7', 'c7a8'],
  kind: 'missed-win',
  band: 'club',
  best: [
    { lines: [{ pv: ['d5c7', 'e8d7', 'c7a8'], eval: { type: 'cp', value: 500 } }, { pv: ['e1e2'], eval: { type: 'cp', value: 0 } }], depth: 24, nodes: 900_000, capped: false, check: { depth: 22, pv: ['d5c7', 'e8d7', 'c7a8'], eval: { type: 'cp', value: 500 } } },
    { lines: [{ pv: ['d5c7', 'e8d7', 'c7a8'], eval: { type: 'cp', value: 510 } }, { pv: ['e1e2'], eval: { type: 'cp', value: 5 } }], depth: 24, nodes: 900_000, capped: false },
  ],
  threat: [
    { lines: [{ pv: ['a8a1'], eval: { type: 'cp', value: -500 } }, { pv: ['a8b8'], eval: { type: 'cp', value: -510 } }], depth: 24, nodes: 900_000, capped: false },
    { lines: [{ pv: ['a8a1'], eval: { type: 'cp', value: -505 } }, { pv: ['a8b8'], eval: { type: 'cp', value: -515 } }], depth: 24, nodes: 900_000, capped: false },
  ],
  played: { uci: 'e1e2', runs: [
    { lines: [{ pv: ['a8a2'], eval: { type: 'cp', value: 0 } }], depth: 24, nodes: 900_000, capped: false },
    { lines: [{ pv: ['a8a2'], eval: { type: 'cp', value: 10 } }], depth: 24, nodes: 900_000, capped: false },
  ] },
  habit: { recent: [] },
})

const packetFor = () => {
  const built = buildPacket(validReport(JSON.parse(JSON.stringify(reportOf())))!)
  if (!built.ok) throw new Error(built.error)
  return built.packet
}

// A stand-in Stockfish: the fork at the start, quiet elsewhere
const fakeEngine = (calls: [string, CertifyOptions][] = []) =>
  ({
    certify: async (f: string, o: CertifyOptions) => {
      calls.push([f, o])
      const lines =
        f === fen
          ? [{ pv: ['d5c7', 'e8d7', 'c7a8'], eval: { type: 'cp' as const, value: 500 } }, { pv: ['e1e2'], eval: { type: 'cp' as const, value: 0 } }]
          : f.includes(' b ') && f.startsWith('r3k3/8/8/3N4')
            ? [{ pv: ['a8a1'], eval: { type: 'cp' as const, value: -500 } }, { pv: ['a8b8'], eval: { type: 'cp' as const, value: -505 } }]
            : [{ pv: ['a8a2'], eval: { type: 'cp' as const, value: 0 } }]
      return { lines: lines.slice(0, o.multipv), depth: 24, nodes: 900_000, capped: false, check: { depth: 22, ...lines[0] } }
    },
  }) as unknown as Engine

beforeEach(async () => {
  await db.certs.clear()
  await db.explanations.clear()
  await db.profile.clear()
  await db.games.clear()
  await db.journal.clear()
})
afterEach(() => vi.unstubAllGlobals())

describe('certification report', () => {
  it('runs each position once, within the time budget, and caches the runs for next time', async () => {
    const calls: [string, CertifyOptions][] = []
    const report = await certifyReport(puzzle, [fakeEngine(calls)], { band: 'club' }, undefined, [])
    expect(calls).toHaveLength(3) // answer, threat, game move
    expect(calls.every(([, o]) => o.depth === CERT.depth && o.movetime! > 0 && o.clearHash)).toBe(true)
    expect(calls.map(([, o]) => o.multipv)).toEqual([2, 3, 1])
    calls.length = 0
    await certifyReport(puzzle, [fakeEngine(calls)], { band: 'club' }, 'd5f6', [])
    expect(calls.map(([f]) => f)).toHaveLength(1) // only the wrong try is new
    const ok = validReport(JSON.parse(JSON.stringify(report)))
    expect(ok).toBeTruthy()
    const built = buildPacket(ok!)
    expect(built.ok && built.packet.meta.certification.status).toBe('certified')
  })

  it('coalesces certifyReport onto an in-flight precertify without duplicating engine searches', async () => {
    const calls: string[] = []
    let releaseBest!: () => void
    const bestGate = new Promise<void>(r => {
      releaseBest = r
    })
    const slowEngine = {
      certify: async (f: string, o: CertifyOptions) => {
        calls.push(f)
        if (f === fen) await bestGate
        return fakeEngine().certify(f, o)
      },
    } as unknown as Engine

    const pre = precertify(puzzle, [slowEngine])
    await vi.waitFor(() => expect(calls).toEqual([fen]))

    const steps: [number, number][] = []
    const repPromise = certifyReport(puzzle, [slowEngine], { band: 'club' }, undefined, [], (done, total) => steps.push([done, total]))
    releaseBest()

    const [rep] = await Promise.all([repPromise, pre])
    expect(calls).toHaveLength(3)
    expect(steps[0]).toEqual([0, 3])
    expect(steps.at(-1)).toEqual([3, 3])
    expect(rep.best).toHaveLength(1)
    expect(rep.threat).toHaveLength(1)
    expect(rep.played?.runs).toHaveLength(1)
  })

  it('keeps finished jobs in db.certs when aborted mid-puzzle and skips them on retry', async () => {
    const controller = new AbortController()
    const calls: string[] = []
    const gatedEngine = {
      certify: async (f: string, o: CertifyOptions) => {
        calls.push(f)
        if (calls.length === 2) {
          controller.abort()
          return { lines: [], depth: 0, nodes: 0, capped: true }
        }
        return fakeEngine().certify(f, o)
      },
    } as unknown as Engine

    await precertify(puzzle, [gatedEngine], controller.signal)
    const partial = await db.certs.get(puzzle.id)
    expect(Object.keys(partial?.runs ?? {})).toEqual(['best'])

    const retryCalls: string[] = []
    const rep = await certifyReport(puzzle, [fakeEngine(retryCalls as unknown as [string, CertifyOptions][])], { band: 'club' }, undefined, [])
    expect(retryCalls).toHaveLength(2)
    expect(rep.best).toHaveLength(1)
    expect(rep.threat).toHaveLength(1)
    expect(rep.played?.runs).toHaveLength(1)
  })

  it('precertifyTried caches wrong first tries so certifyReport needs zero new searches', async () => {
    const calls: [string, CertifyOptions][] = []
    await precertify(puzzle, [fakeEngine(calls)])
    await precertifyTried(puzzle, 'd5f6', [fakeEngine(calls)])
    expect(calls).toHaveLength(4)

    calls.length = 0
    const progress = vi.fn()
    const rep = await certifyReport(puzzle, [fakeEngine(calls)], { band: 'club' }, 'd5f6', [], progress)
    expect(calls).toHaveLength(0)
    expect(progress).not.toHaveBeenCalled()
    expect(rep.tried?.uci).toBe('d5f6')
    expect(rep.tried?.runs).toHaveLength(1)
  })

  it('adds the wrong try, unless it is the game move or an answer', async () => {
    expect((await certifyReport(puzzle, [fakeEngine()], { band: 'club' }, 'd5f6', [])).tried?.uci).toBe('d5f6')
    expect((await certifyReport(puzzle, [fakeEngine()], { band: 'club' }, 'e1e2', [])).tried).toBeUndefined()
  })

  it('maps puzzles to their kind', () => {
    expect(kindOf(puzzle)).toBe('missed-win')
    expect(kindOf({ ...puzzle, alternatives: ['a', 'b'] })).toBe('hold')
    expect(kindOf({ ...puzzle, source: 'lichess' })).toBe('lichess')
    expect(kindOf({ ...puzzle, type: 'hang' })).toBe('hang')
  })
})

describe('explain', () => {
  it('certifies, proves the request, stores ref form with the packet, and serves the cache after', async () => {
    const sent: { url: string; headers?: Record<string, string>; body?: string }[] = []
    vi.stubGlobal('fetch', async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      sent.push({ url, ...init })
      if (url === '/api/challenge') return new Response(JSON.stringify({ nonce: 'abc', exp: Date.now() + 60000, bits: 4, sig: 's' }))
      if (url === '/api/packet') return new Response(JSON.stringify({ packetHash: 'sha256:uploaded' }), { status: 201 })
      const body = JSON.parse(init!.body!)
      if (body.v === 2) return new Response(JSON.stringify({ error: 'packet-miss' }), { status: 404 })
      const report = validReport(body)!
      const built = buildPacket(report)
      if (!built.ok) throw new Error(built.error)
      return new Response(JSON.stringify({ slots: templateFloor(built.packet), packet: built.packet, source: 'model', version: EXPLAIN_VERSION }))
    })
    const e = await explain(puzzle, [fakeEngine()], { band: 'club' })
    expect(e.floor).toBe(false)
    expect(sent[1].headers!['x-lidrill-proof']).toMatch(/^abc\.\d+\.4\.s\.\d+$/)
    const row = await db.explanations.get(rowId(puzzle.id))
    expect(row?.slots.map(s => s.slot)).toEqual(['why', 'pattern', 'nextTime'])
    expect(isCurrent(row, 'club')).toBe(true)
    expect(isCurrent(row, 'advanced')).toBe(false) // another band asks again
    expect(isCurrent({ ...row!, floor: true }, 'club')).toBe(false) // stale floor rows re-fetch
    sent.length = 0
    await explain(puzzle, [fakeEngine()], { band: 'club' })
    expect(sent).toEqual([])
  })

  it('asks for a new challenge and sends again once when the proof is refused', async () => {
    const urls: string[] = []
    let refusals = 1
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url === '/api/challenge') return new Response(JSON.stringify({ nonce: `n${urls.length}`, exp: Date.now() + 60000, bits: 4, sig: 's' }))
      return refusals-- > 0 ? new Response('{}', { status: 401 }) : new Response('{}', { status: 201 })
    })
    expect(await uploadPacket(reportOf())).toBe(true)
    expect(urls).toEqual(['/api/challenge', '/api/packet', '/api/challenge', '/api/packet'])
    // refused twice: it stops there
    urls.length = 0
    refusals = 2
    expect(await uploadPacket(reportOf())).toBe(false)
    expect(urls).toHaveLength(4)
  })

  it('slim v2 first: a packet hit needs no engine and persists certTier', async () => {
    const engineCalls: [string, CertifyOptions][] = []
    const slimBodies: unknown[] = []
    const packet = packetFor()
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      if (url === '/api/challenge') return new Response(JSON.stringify({ nonce: 'abc', exp: Date.now() + 60000, bits: 4, sig: 's' }))
      const body = JSON.parse(init!.body!)
      if (body.v === 2) {
        slimBodies.push(body)
        return new Response(JSON.stringify({ slots: templateFloor(packet), packet, source: 'model', version: EXPLAIN_VERSION }))
      }
      throw new Error('legacy path should not run on a hit')
    })
    const e = await explain(puzzle, [fakeEngine(engineCalls)], { band: 'club' })
    expect(e.floor).toBe(false)
    expect(engineCalls).toEqual([]) // the engine never ran
    expect(slimBodies).toEqual([{ v: 2, packetHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/), band: 'club' }])
    const row = await db.explanations.get(rowId(puzzle.id))
    expect(row?.certTier).toBe('client-lite')
    expect(row?.version).toBe(EXPLAIN_VERSION)
    expect(isCurrent(row, 'club')).toBe(true)
  })

  it('packet-miss falls back to certify-and-POST without a redundant /api/packet upload', async () => {
    const engineCalls: [string, CertifyOptions][] = []
    const uploads: string[] = []
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      if (url === '/api/challenge') return new Response(JSON.stringify({ nonce: 'abc', exp: Date.now() + 60000, bits: 4, sig: 's' }))
      if (url === '/api/packet') {
        uploads.push(init!.body!)
        return new Response(JSON.stringify({ packetHash: 'sha256:uploaded' }), { status: 201 })
      }
      const body = JSON.parse(init!.body!)
      if (body.v === 2) return new Response(JSON.stringify({ error: 'packet-miss' }), { status: 404 })
      const report = validReport(body)!
      const built = buildPacket(report)
      if (!built.ok) throw new Error(built.error)
      return new Response(JSON.stringify({ slots: templateFloor(built.packet), packet: built.packet, source: 'model', version: EXPLAIN_VERSION }))
    })
    const e = await explain(puzzle, [fakeEngine(engineCalls)], { band: 'club' })
    expect(e.floor).toBe(false)
    expect(engineCalls.length).toBeGreaterThan(0) // the fallback ran the engine
    expect(uploads).toEqual([])
    expect((await db.explanations.get(rowId(puzzle.id)))?.certTier).toBe('client-lite')
  })

  it('any slim failure (network error) fails closed to the same fallback', async () => {
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      if (url === '/api/challenge') return new Response(JSON.stringify({ nonce: 'abc', exp: Date.now() + 60000, bits: 4, sig: 's' }))
      const body = JSON.parse(init!.body!)
      if (body.v === 2) throw new Error('network down')
      const report = validReport(body)!
      const built = buildPacket(report)
      if (!built.ok) throw new Error(built.error)
      return new Response(JSON.stringify({ slots: templateFloor(built.packet), packet: built.packet, source: 'model', version: EXPLAIN_VERSION }))
    })
    const e = await explain(puzzle, [fakeEngine()], { band: 'club' })
    expect(e.floor).toBe(false)
    expect((await db.explanations.get(rowId(puzzle.id)))?.certTier).toBe('client-lite')
  })

  it('fires onPacket immediately before /api/explain resolves so board arrows paint without flashing template text', async () => {
    let releaseExplain!: () => void
    const explainGate = new Promise<void>(r => {
      releaseExplain = r
    })
    const packets: string[] = []
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      if (url === '/api/challenge') return new Response(JSON.stringify({ nonce: 'abc', exp: Date.now() + 60000, bits: 4, sig: 's' }))
      const body = JSON.parse(init!.body!)
      if (body.v === 2) return new Response(JSON.stringify({ error: 'packet-miss' }), { status: 404 })
      await explainGate
      const report = validReport(body)!
      const built = buildPacket(report)
      if (!built.ok) throw new Error(built.error)
      return new Response(JSON.stringify({ slots: templateFloor(built.packet), packet: built.packet, source: 'model', version: EXPLAIN_VERSION }))
    })

    const pending = explain(puzzle, [fakeEngine()], { band: 'club' }, undefined, undefined, undefined, pkt => {
      packets.push(pkt.best.san)
    })
    await vi.waitFor(() => expect(packets).toEqual(['Nc7+']))

    releaseExplain()
    const final = await pending
    expect(final.floor).toBe(false)
  })

  it('throws a clean error when /api/explain fails instead of silently returning template prose', async () => {
    const packets: string[] = []
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      if (url === '/api/challenge') return new Response(JSON.stringify({ nonce: 'abc', exp: Date.now() + 60000, bits: 4, sig: 's' }))
      const body = JSON.parse(init!.body!)
      if (body.v === 2) return new Response(JSON.stringify({ error: 'packet-miss' }), { status: 404 })
      return new Response(JSON.stringify({ error: 'server busy' }), { status: 503 })
    })

    await expect(explain(puzzle, [fakeEngine()], { band: 'club' }, undefined, undefined, undefined, pkt => packets.push(pkt.best.san))).rejects.toThrow('server busy')
    expect(packets).toEqual(['Nc7+'])
  })

  it('skips explainSlim when tried is set or certs are already cached, and never calls /api/packet', async () => {
    const requests: { url: string; v?: number }[] = []
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      const body = init?.body ? (JSON.parse(init.body) as { v?: number }) : undefined
      requests.push({ url, v: body?.v })
      if (url === '/api/challenge') return new Response(JSON.stringify({ nonce: 'abc', exp: Date.now() + 60000, bits: 4, sig: 's' }))
      const report = validReport(body)!
      const built = buildPacket(report)
      if (!built.ok) throw new Error(built.error)
      return new Response(JSON.stringify({ slots: templateFloor(built.packet), packet: built.packet, source: 'model', version: EXPLAIN_VERSION }))
    })

    // With tried set: no v2 slim request, no /api/packet upload
    await explain(puzzle, [fakeEngine()], { band: 'club' }, 'd5f6')
    expect(requests.some(r => r.v === 2)).toBe(false)
    expect(requests.some(r => r.url === '/api/packet')).toBe(false)
    expect(requests.filter(r => r.url === '/api/explain')).toHaveLength(1)

    // Now db.certs has a current entry for puzzle.id: calling without tried also skips slim
    requests.length = 0
    await explain(puzzle, [fakeEngine()], { band: 'club' })
    expect(requests.some(r => r.v === 2)).toBe(false)
    expect(requests.filter(r => r.url === '/api/explain')).toHaveLength(1)
  })

  it('still calls /api/explain when Stockfish stops at partial depth 12', async () => {
    const fetched: string[] = []
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      fetched.push(url)
      if (url === '/api/challenge') return new Response(JSON.stringify({ nonce: 'abc', exp: Date.now() + 60000, bits: 4, sig: 's' }))
      const body = JSON.parse(init!.body!)
      const built = buildPacket(validReport(body)!)
      if (!built.ok) throw new Error(built.error)
      return new Response(JSON.stringify({ slots: templateFloor(built.packet), packet: built.packet, source: 'model', version: EXPLAIN_VERSION }))
    })
    const shallowEngine = {
      certify: async (f: string, o: CertifyOptions) => {
        const res = await fakeEngine().certify(f, o)
        return { ...res, depth: 12 }
      },
    } as unknown as Engine
    const res = await explain(puzzle, [shallowEngine], { band: 'club' }, 'd5f6')
    expect(res.floor).toBe(false)
    expect(fetched).toContain('/api/explain')
  })

  it('contextFor derives userElo from game rating, profile rapid -> classical -> blitz fallback, and band default', async () => {
    await db.profile.put({
      id: 'me',
      band: 'club',
      bandHistory: [],
      swingThresholdCp: 150,
      marginCp: 100,
      ratings: {
        rapid: { rating: 1550, games: 20 },
        classical: { rating: 1640, games: 10 },
        blitz: { rating: 1380, games: 50 },
      },
    })
    expect((await contextFor(puzzle)).userElo).toBe(1550)

    const game: Game = {
      id: 'g',
      site: 'lichess',
      url: 'https://lichess.org/g',
      pgn: '',
      color: 'white',
      result: 'loss',
      rating: 1425,
      speed: 'rapid',
      eco: 'C50',
      opening: 'Italian Game',
      playedAt: 1000,
      moves: [],
      termination: 'normal',
    }
    expect((await contextFor(puzzle, game)).userElo).toBe(1450)

    await db.profile.update('me', { ratings: { classical: { rating: 1640, games: 10 }, blitz: { rating: 1380, games: 50 } } })
    expect((await contextFor(puzzle, { ...game, rating: 0 })).userElo).toBe(1650)

    await db.profile.update('me', { ratings: { blitz: { rating: 1380, games: 50 } } })
    expect((await contextFor(puzzle)).userElo).toBe(1400)

    await db.profile.update('me', { ratings: {} })
    expect((await contextFor(puzzle)).userElo).toBe(clampPonderElo(undefined, 'club'))
  })

  it('forwards userElo in slim v2 and stores ponder + userElo', async () => {
    const packet = packetFor()
    const ponder: PonderPriors = { userElo: 1500, masterElo: 2400, bestP: 0.19, bestMasterP: 0.84, playedP: 0.36 }
    const slimBodies: unknown[] = []
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      if (url === '/api/challenge') return new Response(JSON.stringify({ nonce: 'abc', exp: Date.now() + 60000, bits: 4, sig: 's' }))
      const body = JSON.parse(init!.body!)
      slimBodies.push(body)
      return new Response(JSON.stringify({ slots: templateFloor(packet), packet, ponder, source: 'model', version: EXPLAIN_VERSION }))
    })
    const res = await explain(puzzle, [fakeEngine()], { band: 'club', userElo: 1500 })
    expect(slimBodies).toEqual([{ v: 2, packetHash: expect.stringMatching(/^sha256:/), band: 'club', userElo: 1500 }])
    expect(res.ponder).toEqual(ponder)
    expect(res.floor).toBe(false)
    const row = await db.explanations.get(rowId(puzzle.id))
    expect(row?.ponder).toEqual(ponder)
    expect(row?.userElo).toBe(1500)
    expect(isCurrent(row, 'club', 1500)).toBe(true)
    expect(isCurrent(row, 'club', 1650)).toBe(false)
  })

  it('forwards userElo on v1 POST, emits onPacket immediately, and re-fetches when userElo changes', async () => {
    const sentElos: number[] = []
    const packets: string[] = []
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      if (url === '/api/challenge') return new Response(JSON.stringify({ nonce: 'abc', exp: Date.now() + 60000, bits: 4, sig: 's' }))
      const body = JSON.parse(init!.body!) as EngineReport & { v?: number; userElo?: number }
      if (body.v === 2) return new Response(JSON.stringify({ error: 'packet-miss' }), { status: 404 })
      sentElos.push(body.userElo!)
      const built = buildPacket(validReport(body)!)
      if (!built.ok) throw new Error(built.error)
      const ponder: PonderPriors = { userElo: body.userElo!, masterElo: 2400, bestP: 0.12, bestMasterP: 0.81, playedP: 0.44 }
      return new Response(JSON.stringify({ slots: templateFloor(built.packet, undefined, ponder), packet: built.packet, ponder, source: 'model', version: EXPLAIN_VERSION }))
    })

    const first = await explain(puzzle, [fakeEngine()], { band: 'club', userElo: 1450 }, undefined, undefined, undefined, pkt =>
      packets.push(pkt.best.san),
    )
    expect(packets).toEqual(['Nc7+'])
    expect(sentElos).toEqual([1450])
    expect(first.ponder?.userElo).toBe(1450)

    // Same userElo serves from IndexedDB with ponder intact and zero network calls
    const cached = await explain(puzzle, [fakeEngine()], { band: 'club', userElo: 1450 })
    expect(sentElos).toEqual([1450])
    expect(cached.ponder).toEqual(first.ponder)

    // Changed userElo invalidates local row and asks /api/explain again
    const updated = await explain(puzzle, [fakeEngine()], { band: 'club', userElo: 1700 })
    expect(sentElos).toEqual([1450, 1700])
    expect(updated.ponder?.userElo).toBe(1700)
    expect((await db.explanations.get(rowId(puzzle.id)))?.userElo).toBe(1700)
  })
})
