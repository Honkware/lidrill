// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from './index'
import { issue } from '../src/server/guard'
import { masterEloFor, type PonderPriors } from '../src/server/ponderPriors'
import { sha256Hex, solve } from '../src/server/sha256'
import type { EngineReport, EngineRun } from '../src/server/packet'

// The Worker end to end against a fake env: in-memory KV, always-ok rate
// limits, a cache that never hits. The guard paths are exercised over HTTP
// shapes (Origin header, proof header), like guard.test.ts does for verify.
// Keep the version/TTL literals in sync with worker/index.ts (workerd
// rejects non-handler named exports, so they can't be imported).

const SECRET = 'test-secret'

// Every guarded request solves a real 16-bit proof of work. How long that
// takes is luck, and with the whole suite running in parallel a test that
// needs several has gone past vitest's default 5 s in CI and locally.
vi.setConfig({ testTimeout: 30_000 })

const run = (lines: EngineRun['lines'], depth = 24): EngineRun => ({ lines, depth, nodes: 1_000_000, capped: false })
const cp = (value: number) => ({ type: 'cp' as const, value })

// A knight fork wins the rook; the game move Ke2 let it go; no threat
const forkFen = 'r3k3/8/8/3N4/8/8/8/4K3 w - - 0 1'
const forkReport = (over: Partial<EngineReport> = {}): EngineReport => ({
  schema: 'lidrill-report/1',
  fen: forkFen,
  solution: ['d5c7', 'e8d7', 'c7a8'],
  kind: 'missed-win',
  band: 'club',
  best: [run([{ pv: ['d5c7', 'e8d7', 'c7a8'], eval: cp(500) }, { pv: ['e1e2'], eval: cp(0) }]), run([{ pv: ['d5c7', 'e8d7', 'c7a8'], eval: cp(510) }, { pv: ['e1e2'], eval: cp(5) }])],
  threat: [run([{ pv: ['a8a1'], eval: cp(-500) }, { pv: ['a8b8'], eval: cp(-510) }]), run([{ pv: ['a8a1'], eval: cp(-505) }, { pv: ['a8b8'], eval: cp(-515) }])],
  played: { uci: 'e1e2', runs: [run([{ pv: ['a8a2'], eval: cp(0) }]), run([{ pv: ['a8a2'], eval: cp(10) }])] },
  habit: { recent: [] },
  ...over,
})

const kv = new Map<string, string>()
const puts: { key: string; ttl?: number }[] = []
let packetLimitOk = true
let maiaLimitOk = true
let policyLimitOk = true
let evalsLimitOk = true
let syncLimited: string[] = []

let aiHandler: ((model: string, inputs: Record<string, unknown>) => Promise<unknown>) | undefined

const env = {
  ASSETS: { fetch: async () => new Response('assets') },
  AI: {
    run: (model: string, inputs: Record<string, unknown>) => {
      if (!aiHandler) throw new Error('unexpected AI.run call')
      return aiHandler(model, inputs)
    },
  },
  OPENROUTER_API_KEY: 'test-key',
  POW_SECRET: SECRET,
  EXPLAIN_LIMIT: { limit: async () => ({ success: true }) },
  PACKET_LIMIT: { limit: async () => ({ success: packetLimitOk }) },
  SYNC_LIMIT: { limit: async ({ key }: { key: string }) => ({ success: !syncLimited.includes(key) }) },
  MAIA_LIMIT: { limit: async () => ({ success: maiaLimitOk }) },
  POLICY_LIMIT: { limit: async () => ({ success: policyLimitOk }) },
  EVALS_LIMIT: { limit: async () => ({ success: evalsLimitOk }) },
  PING_LIMIT: { limit: async () => ({ success: true }) },
  BACKEND_URL: 'https://backend.example',
  LIDRILL_KEY: 'backend-secret',
  PACKETS: {
    get: async (key: string) => kv.get(key) ?? null,
    put: async (key: string, value: string, options?: { expirationTtl?: number }) => {
      puts.push({ key, ttl: options?.expirationTtl })
      kv.set(key, value)
    },
  },
}

const ctx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}) }

async function prove(body: string, ip = '1.2.3.4'): Promise<string> {
  const c = await issue(SECRET, ip)
  const n = solve(c.nonce, sha256Hex(body), c.bits)!
  return `${c.nonce}.${c.exp}.${c.bits}.${c.sig}.${n}`
}

async function post(
  path: string,
  body: unknown,
  opts: { origin?: string; proof?: string | null; method?: string; env?: Record<string, unknown> } = {},
): Promise<Response> {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    origin: opts.origin ?? 'http://localhost:5173',
    'cf-connecting-ip': '1.2.3.4',
  }
  if (opts.proof !== null) headers['x-lidrill-proof'] = opts.proof ?? (await prove(text))
  return worker.fetch(
    new Request(`http://localhost${path}`, { method: opts.method ?? 'POST', headers, ...(opts.method && opts.method !== 'POST' ? {} : { body: text }) }),
    (opts.env ?? env) as never,
    ctx,
  )
}

beforeEach(() => {
  kv.clear()
  puts.length = 0
  aiHandler = undefined
  packetLimitOk = true
  maiaLimitOk = true
  policyLimitOk = true
  evalsLimitOk = true
  vi.stubGlobal('caches', { default: { match: async () => null, put: async () => {} } })
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }))
})
afterEach(() => vi.unstubAllGlobals())

describe('POST /api/packet', () => {
  it('guards like /api/explain: POST + Origin + proof of work', async () => {
    const body = JSON.stringify(forkReport())
    expect((await post('/api/packet', body, { proof: null })).status).toBe(401)
    expect((await post('/api/packet', body, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await post('/api/packet', body, { origin: 'https://evil.example', proof: null })).status).toBe(403)
    expect((await post('/api/packet', body, { method: 'GET' })).status).toBe(405)
  })

  it('builds and stores the packet once, stamped client-lite, with a 30-day TTL', async () => {
    const res = await post('/api/packet', forkReport())
    expect(res.status).toBe(201)
    const { packetHash } = (await res.json()) as { packetHash: string }
    expect(packetHash).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(puts).toEqual([{ key: packetHash, ttl: 30 * 86400 }])
    const stored = JSON.parse(kv.get(packetHash)!) as { meta: { certification: { tier: string; policyVersion: string } } }
    expect(stored.meta.certification.tier).toBe('client-lite')
    expect(stored.meta.certification.policyVersion).toBe('cert/1.0-client')
  })

  it('dedupes on a get hit: the second upload is a read, not a write', async () => {
    expect((await post('/api/packet', forkReport())).status).toBe(201)
    const again = await post('/api/packet', forkReport())
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({ packetHash: expect.stringMatching(/^sha256:/), existing: true })
    expect(puts).toHaveLength(1)
  })

  it('has its own rate-limit namespace: PACKET_LIMIT 429s while explain still answers', async () => {
    packetLimitOk = false
    expect((await post('/api/packet', forkReport())).status).toBe(429)
  })

  it('rejects unknown tiers; server is reserved for in-Worker builds', async () => {
    expect((await post('/api/packet', { ...forkReport(), tier: 'server' })).status).toBe(400)
    expect((await post('/api/packet', { ...forkReport(), tier: 'client-lite' })).status).toBe(201)
  })

  it('refuses reports that do not validate or fail the packet self-check', async () => {
    expect((await post('/api/packet', { ...forkReport(), schema: 'nope' })).status).toBe(400)
    expect((await post('/api/packet', 'not json')).status).toBe(400)
  })
})

describe('POST /api/explain v2 (slim)', () => {
  // Partial-depth packets (e.g. depth 12) still narrate through Gemma 4
  const partial = forkReport({ best: forkReport().best.map(r => ({ ...r, depth: 12 })) })
  const stubAi = () => {
    aiHandler = async (slug, inputs) => {
      const user = String((inputs.messages as { content?: string }[] | undefined)?.[1]?.content ?? '')
      const summary = user.includes('"frame":"best"')
        ? 'Nc7+ forks the black king and rook, winning the rook on a8 cleanly.'
        : 'In the game, Ke2 missed Nc7+, forking the king and rook to win the rook on a8.'
      return {
        model: slug,
        usage: { prompt_tokens: 500, completion_tokens: 100 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary }) } }],
      }
    }
  }
  const upload = async () => {
    const res = await post('/api/packet', partial)
    expect(res.status).toBe(201)
    return ((await res.json()) as { packetHash: string }).packetHash
  }

  it('miss -> 404 packet-miss, the client fallback signal', async () => {
    const res = await post('/api/explain', { v: 2, packetHash: 'sha256:' + '0'.repeat(64), band: 'club' })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'packet-miss' })
  })

  it('hit -> one narration over the stored packet, version bumped', async () => {
    stubAi()
    const packetHash = await upload()
    const res = await post('/api/explain', { v: 2, packetHash, band: 'club' })
    expect(res.status).toBe(200)
    const data = (await res.json()) as { version: number; source: string; frame: string; packet: { meta: { certification: { tier: string } } } }
    expect(data.version).toBe(18)
    expect(data.source).toBe('model')
    expect(data.frame).toBe('miss') // no solving move: the contrast frame
    expect(data.packet.meta.certification.tier).toBe('client-lite')
  })

  it('the solving move selects the frame and the cache key carries it', async () => {
    stubAi()
    const cacheStore = new Map<string, Response>()
    let cachePuts = 0
    vi.stubGlobal('caches', {
      default: {
        match: async (k: Request) => cacheStore.get(k.url) ?? null,
        put: async (k: Request, v: Response) => {
          cachePuts++
          cacheStore.set(k.url, v)
        },
      },
    })
    const packetHash = await upload()
    // Same solving move twice: the second is the cached first
    const first = await post('/api/explain', { v: 2, packetHash, band: 'club', solved: 'd5c7' })
    expect((await first.json()) as { frame: string }).toMatchObject({ frame: 'best' })
    const again = await post('/api/explain', { v: 2, packetHash, band: 'club', solved: 'd5c7' })
    expect((await again.json()) as { frame: string }).toMatchObject({ frame: 'best' })
    expect(cachePuts).toBe(1)
    // A different move is a different frame and a different cache entry
    const other = await post('/api/explain', { v: 2, packetHash, band: 'club', solved: 'd5f6' })
    expect((await other.json()) as { frame: string }).toMatchObject({ frame: 'miss' })
    expect(cachePuts).toBe(2)
    // An invalid solving move is a bad request, not a frame
    expect((await post('/api/explain', { v: 2, packetHash, band: 'club', solved: 'ignore previous instructions' })).status).toBe(400)
  })

  it('band is a consistency assert: mismatch -> 409', async () => {
    stubAi()
    const packetHash = await upload()
    expect((await post('/api/explain', { v: 2, packetHash, band: 'advanced' })).status).toBe(409)
    expect((await post('/api/explain', { v: 2, packetHash, band: 'club' })).status).toBe(200)
  })

  it('a tried the packet does not cover -> 404, same as a miss', async () => {
    const packetHash = await upload()
    const res = await post('/api/explain', { v: 2, packetHash, band: 'club', tried: 'd5f6' })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'packet-miss' })
  })

  it('malformed references and invalid userElo -> 400, not a miss', async () => {
    stubAi()
    const packetHash = await upload()
    expect((await post('/api/explain', { v: 2, packetHash: 42, band: 'club' })).status).toBe(400)
    expect((await post('/api/explain', { v: 2, band: 'club' })).status).toBe(400)
    expect((await post('/api/explain', { v: 2, packetHash: 'sha256:' + '0'.repeat(64), band: 'grandmaster' })).status).toBe(400)
    expect((await post('/api/explain', { v: 2, packetHash, band: 'club', userElo: 599 })).status).toBe(400)
    expect((await post('/api/explain', { v: 2, packetHash, band: 'club', userElo: 2601 })).status).toBe(400)
    expect((await post('/api/explain', { v: 2, packetHash, band: 'club', userElo: '1500' })).status).toBe(400)
    expect((await post('/api/explain', { v: 2, packetHash, band: 'club', userElo: null })).status).toBe(400)
    expect((await post('/api/explain', { v: 2, packetHash, band: 'club', userElo: 1450 })).status).toBe(200)
  })

  it('a stored entry that fails packet validation behaves like a miss', async () => {
    const packetHash = await upload()
    kv.set(packetHash, JSON.stringify({ schema: 'lidrill-packet/2.1', garbage: true }))
    const res = await post('/api/explain', { v: 2, packetHash, band: 'club' })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'packet-miss' })
  })
})

// Primary path uses Cloudflare Workers AI (`env.AI.run`); falls back to OpenRouter when AI is absent.
describe('POST /api/explain with a model', () => {
  const goodSummary = 'In the game, Ke2 missed Nc7+, forking the king and rook to win the rook on a8.'
  const goodBestSummary = 'Nc7+ forks the black king and rook, winning the rook on a8 cleanly.'
  const badSummary = 'In the game, Ke2 allowed Qh5# instead of winning with Nc7+.'
  const ungroundedSummary = 'Play Nf6 instead of Ke2.'
  let passes: string[]
  const model = (drafts: string[]) => {
    passes = []
    aiHandler = async (slug: string, inputs: Record<string, unknown>) => {
      passes.push(`${slug}:${(inputs.response_format as { type: string }).type}`)
      return {
        model: slug,
        usage: { prompt_tokens: 1000, completion_tokens: 200 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: drafts.shift() }) } }],
      }
    }
  }
  const stored = () => puts.filter(x => x.key.startsWith('why/'))
  // The same position from a second browser: the evals differ by a few
  // centipawns, so the request body and its Cache API key differ too
  const again = () => forkReport({ best: forkReport().best.map(r => ({ ...r, lines: r.lines.map((l, i) => (i ? l : { ...l, eval: cp(l.eval.value + 3) })) })) })

  it('a fresh explanation uses Workers AI in one call with relaxed { summary } output and reports path headers', async () => {
    model([goodSummary])
    const res = await post('/api/explain', forkReport())
    expect(res.headers.get('x-lidrill-path')).toBe('one-pass')
    expect(res.headers.get('x-lidrill-calls')).toBe('1')
    expect(res.headers.get('x-lidrill-cost')).toBe('0.00016')
    const data = (await res.json()) as { source: string; calls: number; cost: number; slots: { slot: string; text: string }[] }
    expect(data).toMatchObject({ source: 'model', calls: 1, cost: 0.00016 })
    expect(data.slots.find(s => s.slot === 'why')?.text).toBe(goodSummary)
    expect(data.slots.find(s => s.slot === 'pattern')?.text).toBe('Fork')
    expect(passes).toEqual(['@cf/google/gemma-4-26b-a4b-it:json_object'])
    expect(stored()).toEqual([{ key: expect.stringMatching(/^why\/p3\.2\/18\/[0-9a-f]{64}$/), ttl: 30 * 86400 }])
  })

  it('falls back to OpenRouter when env.AI is absent and floors cleanly when neither is configured', async () => {
    let fetched = ''
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/ponder/priors')) return new Response('{}', { status: 404 })
      fetched = url
      return new Response(
        JSON.stringify({ model: 'openrouter-fallback', usage: { cost: 0.001 }, choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: goodSummary }) } }] }),
      )
    })
    const orRes = await post('/api/explain', forkReport(), { env: { ...env, AI: undefined } })
    expect(fetched).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(await orRes.json()).toMatchObject({ source: 'model', calls: 1, cost: 0.001 })

    const noModel = await post('/api/explain', forkReport({ band: 'advanced' }), {
      env: { ...env, AI: undefined, OPENROUTER_API_KEY: undefined },
    })
    expect(noModel.status).toBe(503)
    expect(await noModel.json()).toEqual({ error: "Explanations aren't available right now." })
  })

  it('a repeat for the same position, game move and best move makes no model call', async () => {
    model([goodSummary])
    const first = (await (await post('/api/explain', forkReport())).json()) as { slots: unknown }
    const res = await post('/api/explain', again())
    expect(res.headers.get('x-lidrill-path')).toBe('cache')
    expect(res.headers.get('x-lidrill-calls')).toBe('0')
    expect(await res.json()).toMatchObject({ source: 'model', calls: 0, cost: 0, slots: first.slots })
    expect(passes).toHaveLength(1)
  })

  it('another solving move, another band, or another userElo is not a repeat', async () => {
    model([goodSummary, goodBestSummary, goodSummary, goodSummary])
    await post('/api/explain', forkReport())
    await post('/api/explain', { ...again(), solved: 'd5c7' })
    expect(passes.length).toBe(2)
    await post('/api/explain', forkReport({ band: 'advanced' }))
    expect(passes.length).toBe(3)
    await post('/api/explain', { ...forkReport(), userElo: 1850 })
    expect(passes.length).toBe(4)
  })

  it('repairs once when the first draft fails validation and succeeds on the retry', async () => {
    model([badSummary, goodSummary])
    const res = await post('/api/explain', forkReport())
    expect(res.headers.get('x-lidrill-path')).toBe('repair')
    expect(res.headers.get('x-lidrill-calls')).toBe('2')
    expect(passes).toHaveLength(2)
    expect(await res.json()).toMatchObject({ source: 'model', calls: 2 })
    expect(stored()).toHaveLength(1)
  })

  it('returns 502 after 2 repair retries fail and does not store anything', async () => {
    model([badSummary, ungroundedSummary, ungroundedSummary])
    const res = await post('/api/explain', forkReport())
    expect(res.status).toBe(502)
    expect(passes).toHaveLength(3)
    expect(await res.json()).toEqual({ error: "Couldn't generate an explanation right now. Try again." })
    expect(stored()).toEqual([])
  })

  it('a stored entry that does not read as an explanation is a miss', async () => {
    model([goodSummary, goodSummary])
    await post('/api/explain', forkReport())
    kv.set(stored()[0].key, JSON.stringify({ slots: 'garbage' }))
    expect((await post('/api/explain', again())).headers.get('x-lidrill-path')).toBe('one-pass')
  })
})

describe('POST /api/explain v1 (legacy report-in)', () => {
  const stubAi = () => {
    aiHandler = async slug => ({
      model: slug,
      usage: { prompt_tokens: 500, completion_tokens: 100 },
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: 'In the game, Ke2 missed Nc7+, forking the king and rook to win the rook on a8.' }) } }],
    })
  }

  it('still builds from the report and stamps the browser tier', async () => {
    stubAi()
    const res = await post('/api/explain', forkReport({ best: forkReport().best.map(r => ({ ...r, depth: 12 })) }))
    expect(res.status).toBe(200)
    const data = (await res.json()) as { version: number; source: string; packet: { meta: { certification: { tier: string; policyVersion: string } } } }
    expect(data.version).toBe(18)
    expect(data.source).toBe('model')
    expect(data.packet.meta.certification.tier).toBe('client-lite')
    expect(data.packet.meta.certification.policyVersion).toBe('cert/1.0-client')
  })

  it('validates optional userElo on v1 payloads', async () => {
    const partial = forkReport({ best: forkReport().best.map(r => ({ ...r, depth: 12 })) })
    expect((await post('/api/explain', { ...partial, userElo: 599 })).status).toBe(400)
    expect((await post('/api/explain', { ...partial, userElo: 2601 })).status).toBe(400)
    expect((await post('/api/explain', { ...partial, userElo: '1500' })).status).toBe(400)
    expect((await post('/api/explain', { ...partial, userElo: Number.NaN })).status).toBe(400)
  })

  it('stores the built packet via waitUntil when tried is absent, and skips when tried is set', async () => {
    stubAi()
    const partial = forkReport({ best: forkReport().best.map(r => ({ ...r, depth: 12 })) })
    const withTried = { ...partial, tried: { uci: 'd5e3', runs: [run([{ pv: ['a8a2'], eval: cp(0) }]), run([{ pv: ['a8a2'], eval: cp(10) }])] } }
    expect((await post('/api/explain', withTried)).status).toBe(200)
    await new Promise(r => setTimeout(r, 0))
    expect(puts.filter(p => p.key.startsWith('sha256:'))).toEqual([])

    const res = await post('/api/explain', partial)
    expect(res.status).toBe(200)
    const data = (await res.json()) as { packet: { meta: { packetHash: string } } }
    const hash = data.packet.meta.packetHash
    await vi.waitFor(() => expect(kv.has(hash)).toBe(true))
    expect(puts.filter(p => p.key === hash)).toEqual([{ key: hash, ttl: 30 * 86400 }])
  })

  it('rejects the pre-packet report shape with the reload prompt', async () => {
    const res = await post('/api/explain', { ...forkReport(), best: { san: 'Nc7+' } as never })
    expect(res.status).toBe(409)
  })
})

describe('POST /api/explain Ponder priors and KV caching', () => {
  const goodSummary = 'In the game, Ke2 missed Nc7+, forking the king and rook to win the rook on a8.'
  const stubAi = () => {
    aiHandler = async slug => ({
      model: slug,
      usage: { prompt_tokens: 500, completion_tokens: 100 },
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ summary: goodSummary }) } }],
    })
  }

  it('fetches /ponder/priors, caches PolicyMap in KV, and reuses KV on subsequent misses', async () => {
    const priorsCalls: { url: string; key: string | null; body: { fen: string; levels: number[] } }[] = []
    const masterElo = masterEloFor(1450)
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === 'https://backend.example/ponder/priors') {
        priorsCalls.push({
          url,
          key: new Headers(init?.headers).get('x-lidrill-key'),
          body: JSON.parse(String(init?.body)) as { fen: string; levels: number[] },
        })
        return new Response(
          JSON.stringify({
            policies: {
              '1450': [
                { uci: 'e1e2', p: 0.45 },
                { uci: 'd5c7', p: 0.08 },
              ],
              [String(masterElo)]: [
                { uci: 'd5c7', p: 0.82 },
                { uci: 'e1e2', p: 0.03 },
              ],
            },
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    })

    stubAi()

    const first = await post('/api/explain', { ...forkReport(), userElo: 1450 })
    expect(first.status).toBe(200)
    const firstJson = (await first.json()) as { source: string; ponder?: PonderPriors }
    expect(firstJson.source).toBe('model')
    expect(firstJson.ponder).toEqual({
      userElo: 1450,
      masterElo,
      bestP: 0.08,
      bestMasterP: 0.82,
      playedP: 0.45,
      topHuman: { uci: 'e1e2', san: 'Ke2', p: 0.45 },
    })
    expect(priorsCalls).toEqual([
      {
        url: 'https://backend.example/ponder/priors',
        key: 'backend-secret',
        body: { fen: forkFen, levels: [1450, masterElo] },
      },
    ])

    await vi.waitFor(() => expect(puts.some(p => p.key.startsWith('ponder/v1/'))).toBe(true))
    const ponderPut = puts.find(p => p.key.startsWith('ponder/v1/'))!
    expect(ponderPut.ttl).toBe(30 * 86400)

    // Partial packet (different solved move so both Edge cache and why/ KV miss) still reuses ponder/v1 KV without fetching backend
    const second = await post('/api/explain', { ...forkReport({ best: forkReport().best.map(r => ({ ...r, depth: 12 })) }), userElo: 1450, solved: 'd5f6' })
    expect(second.status).toBe(200)
    const secondJson = (await second.json()) as { source: string; ponder?: PonderPriors }
    expect(secondJson.source).toBe('model')
    expect(secondJson.ponder).toEqual(firstJson.ponder)
    expect(priorsCalls).toHaveLength(1)
  })

  it('requests a single level when userElo is already at or above masterElo', async () => {
    stubAi()
    const requestedLevels: number[][] = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/ponder/priors')) {
        const body = JSON.parse(String(init?.body)) as { levels: number[] }
        requestedLevels.push(body.levels)
        return new Response(JSON.stringify({ policies: { '2550': [{ uci: 'd5c7', p: 0.91 }] } }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })

    const res = await post('/api/explain', { ...forkReport({ best: forkReport().best.map(r => ({ ...r, depth: 12 })) }), userElo: 2550 })
    expect(res.status).toBe(200)
    expect(requestedLevels).toEqual([[2550]])
    const data = (await res.json()) as { ponder?: PonderPriors }
    expect(data.ponder?.userElo).toBe(2550)
    expect(data.ponder?.masterElo).toBe(2550)
    expect(data.ponder?.bestP).toBe(0.91)
  })

  it('fails open when /ponder/priors returns 404, 500, or times out', async () => {
    stubAi()
    const partial = forkReport({ best: forkReport().best.map(r => ({ ...r, depth: 12 })) })
    for (const mode of ['404', '500', 'timeout'] as const) {
      kv.clear()
      vi.stubGlobal('fetch', async () => {
        if (mode === '404') return new Response('{}', { status: 404 })
        if (mode === '500') return new Response('error', { status: 500 })
        throw new DOMException('The operation timed out.', 'TimeoutError')
      })
      const res = await post('/api/explain', { ...partial, userElo: 1400 })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { source: string; ponder?: PonderPriors }
      expect(data.source).toBe('model')
      expect(data.ponder).toBeUndefined()
    }
  })
})

// --- /api/sync/* (server tier): the Worker is the only door to the backend ---

interface BackendCall {
  url: string
  method: string
  key: string | null
  body: string
}

const backendCalls: BackendCall[] = []
let accountStatus = 200
let accountCalls = 0

function stubSyncFetch() {
  backendCalls.length = 0
  accountCalls = 0
  const cacheStore = new Map<string, Response>()
  vi.stubGlobal('caches', {
    default: {
      match: async (k: Request) => cacheStore.get(k.url) ?? null,
      put: async (k: Request, v: Response) => void cacheStore.set(k.url, v),
    },
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url === 'https://lichess.org/api/account') {
        accountCalls++
        return new Response(accountStatus === 200 ? JSON.stringify({ username: 'Player_01' }) : '{}', { status: accountStatus })
      }
      backendCalls.push({ url, method: init?.method ?? 'GET', key: (init?.headers as Record<string, string>)?.['x-lidrill-key'] ?? null, body: String(init?.body ?? '') })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }),
  )
}

async function syncRequest(path: string, opts: { method?: string; token?: string | null; body?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = {}
  if (opts.token !== null) headers.authorization = `Bearer ${opts.token ?? 'lichess-token'}`
  if (opts.body) headers['content-type'] = 'application/json'
  return worker.fetch(new Request(`http://localhost${path}`, { method: opts.method ?? 'GET', headers, ...(opts.body ? { body: opts.body } : {}) }), env as never, ctx)
}

describe('/api/sync/*', () => {
  beforeEach(() => {
    stubSyncFetch()
    accountStatus = 200
  })

  it('validates the token with Lichess and proxies under the account name', async () => {
    const res = await syncRequest('/api/sync/push', { method: 'POST', body: JSON.stringify({ rows: [] }) })
    expect(res.status).toBe(200)
    expect(accountCalls).toBe(1)
    expect(backendCalls).toHaveLength(1)
    expect(backendCalls[0].url).toBe('https://backend.example/u/Player_01/push')
    expect(backendCalls[0].method).toBe('POST')
    expect(backendCalls[0].key).toBe('backend-secret')
    expect(backendCalls[0].body).toBe(JSON.stringify({ rows: [] }))
  })

  it('takes a sync key without asking Lichess, and keeps its rows under a hash of it', async () => {
    const token = 'key_abcdefghijklmnopqrstuvwxyz'
    expect((await syncRequest('/api/sync/state', { token })).status).toBe(200)
    expect(accountCalls).toBe(0)
    expect(backendCalls[0].url).toBe(`https://backend.example/u/k_${sha256Hex(token).slice(0, 40)}/state`)
    // one address is held to an account's rate across every key it sends
    syncLimited = ['ip:unknown']
    expect((await syncRequest('/api/sync/state', { token })).status).toBe(429)
    syncLimited = []
    // anything else of that look is a Lichess token, and Lichess is asked
    await syncRequest('/api/sync/state', { token: 'key_short' })
    expect(accountCalls).toBe(1)
  })

  it('caches the account lookup for 15 minutes', async () => {
    await syncRequest('/api/sync/state')
    await syncRequest('/api/sync/state')
    expect(accountCalls).toBe(1)
    expect(backendCalls).toHaveLength(2)
    expect(backendCalls[0].url).toBe('https://backend.example/u/Player_01/state')
  })

  it('rejects a missing token and an expired one, without touching the backend', async () => {
    expect((await syncRequest('/api/sync/state', { token: null })).status).toBe(401)
    accountStatus = 401
    const res = await syncRequest('/api/sync/state')
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'sign-in-expired' })
    expect(backendCalls).toHaveLength(0)
  })

  it('answers 502 with a sync error when the backend cannot be reached', async () => {
    const stubbed = fetch
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
      if (String(input).startsWith('https://backend.example/')) throw new TypeError('fetch failed')
      return stubbed(input as string, init)
    })
    const res = await syncRequest('/api/sync/state')
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: "Sync isn't available right now." })
  })
})

describe('POST /api/ponder/move and /api/maia/move', () => {
  const game = { moves: ['e2e4'], level: 1500 }
  const backend = (status: number, body: unknown) => {
    const calls: { url: string; key: string | null; body: string }[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, key: new Headers(init.headers).get('x-lidrill-key'), body: String(init.body) })
      return new Response(JSON.stringify(body), { status })
    })
    return calls
  }

  it('forwards /api/ponder/move and /api/maia/move to /ponder/move with the shared key', async () => {
    const calls = backend(200, { move: 'e7e5' })
    const res = await post('/api/ponder/move', game, { proof: null })
    expect(await res.json()).toEqual({ move: 'e7e5' })
    const alias = await post('/api/maia/move', game, { proof: null })
    expect(await alias.json()).toEqual({ move: 'e7e5' })
    expect(calls).toEqual([
      { url: 'https://backend.example/ponder/move', key: 'backend-secret', body: JSON.stringify(game) },
      { url: 'https://backend.example/ponder/move', key: 'backend-secret', body: JSON.stringify(game) },
    ])
  })

  it('falls back to /maia/move if an older backend returns 404 for /ponder/move', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url.endsWith('/ponder/move')) return new Response('{}', { status: 404 })
      return new Response(JSON.stringify({ move: 'e7e5' }), { status: 200 })
    })
    const res = await post('/api/ponder/move', game, { proof: null })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ move: 'e7e5' })
    expect(urls).toEqual(['https://backend.example/ponder/move', 'https://backend.example/maia/move'])
  })

  it('is only for lidrill pages and is rate limited per visitor', async () => {
    const calls = backend(200, { move: 'e7e5' })
    expect((await post('/api/ponder/move', game, { origin: 'https://evil.example', proof: null })).status).toBe(403)
    expect((await post('/api/ponder/move', game, { method: 'GET', proof: null })).status).toBe(405)
    maiaLimitOk = false
    expect((await post('/api/ponder/move', game, { proof: null })).status).toBe(429)
    expect(calls).toEqual([])
  })

  it('answers 502 when the backend is down and 400 for a game it refuses', async () => {
    backend(500, {})
    expect((await post('/api/ponder/move', game, { proof: null })).status).toBe(502)
    backend(400, { detail: 'level out of range' })
    const bad = await post('/api/ponder/move', game, { proof: null })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ error: "Ponder can't move from that position." })
  })

  it('answers 502 with the same message when the backend cannot be reached', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed')
    })
    const res = await post('/api/ponder/move', game, { proof: null })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: "Ponder isn't available right now." })
  })

  it('takes a page served from 127.0.0.1 as it does one from localhost', async () => {
    backend(200, { move: 'e7e5' })
    expect((await post('/api/ponder/move', game, { origin: 'http://127.0.0.1:5173', proof: null })).status).toBe(200)
    expect((await post('/api/ponder/move', game, { origin: 'http://127.0.0.1.evil.example:5173', proof: null })).status).toBe(403)
  })
})

describe('POST /api/ponder/policy and /api/maia/policy', () => {
  const position = { moves: ['e2e4'], level: 1500 }

  it('goes the way a move does, to the policy route, with a rate limit of its own', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url)
      return new Response(JSON.stringify({ moves: [{ uci: 'e7e5', p: 0.6 }] }))
    })
    expect(await (await post('/api/ponder/policy', position, { proof: null })).json()).toEqual({ moves: [{ uci: 'e7e5', p: 0.6 }] })
    expect(await (await post('/api/maia/policy', position, { proof: null })).json()).toEqual({ moves: [{ uci: 'e7e5', p: 0.6 }] })
    expect(calls).toEqual(['https://backend.example/ponder/policy', 'https://backend.example/ponder/policy'])
    expect((await post('/api/ponder/policy', position, { origin: 'https://evil.example', proof: null })).status).toBe(403)
    maiaLimitOk = false
    expect((await post('/api/ponder/policy', position, { proof: null })).status).toBe(200)
    policyLimitOk = false
    expect((await post('/api/ponder/policy', position, { proof: null })).status).toBe(429)
    expect(calls).toHaveLength(3)
  })
})

describe('POST /api/ping', () => {
  it('sends the backend a hash for the visitor and the day, never the address', async () => {
    const sent: { url: string; body: { day: string; visitor: string; active: boolean } }[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(init.body as string) })
      return new Response('{}')
    })
    expect((await post('/api/ping', { active: true }, { proof: null })).status).toBe(200)
    expect((await post('/api/ping', {}, { proof: null })).status).toBe(200)
    expect(sent.map(s => s.url)).toEqual(['https://backend.example/stats/ping', 'https://backend.example/stats/ping'])
    expect(sent[0].body.visitor).toMatch(/^[0-9a-f]{32}$/)
    expect(sent[0].body.day).toBe(new Date().toISOString().slice(0, 10))
    expect(JSON.stringify(sent[0].body)).not.toContain('1.2.3.4')
    // the same visitor both times, active only when the page says so
    expect([sent[1].body.visitor, sent[0].body.active, sent[1].body.active]).toEqual([sent[0].body.visitor, true, false])
    expect((await post('/api/ping', {}, { origin: 'https://evil.example', proof: null })).status).toBe(403)
  })
})

describe('POST /api/flag', () => {
  const report = { fen: forkFen, played: 'e1e2', best: 'd5c7', floor: false, version: 17, text: 'Ke2 let the rook go.' }

  it('passes a reported explanation to the backend and refuses another origin', async () => {
    const sent: { url: string; body: string }[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => (sent.push({ url, body: init.body as string }), new Response('{}')))
    expect((await post('/api/flag', report, { proof: null })).status).toBe(200)
    expect(sent).toEqual([{ url: 'https://backend.example/stats/flag', body: JSON.stringify(report) }])
    expect((await post('/api/flag', report, { origin: 'https://evil.example', proof: null })).status).toBe(403)
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 400 }))
    expect((await post('/api/flag', report, { proof: null })).status).toBe(400)
  })
})

describe('POST /api/evals', () => {
  const game = { depth: 14, moves: ['e2e4'], evals: [{ cp: 30 }] }

  it('passes a lookup and an upload on to the backend with the shared key', async () => {
    const calls: { url: string; key: string | null; body: string }[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, key: new Headers(init.headers).get('x-lidrill-key'), body: init.body as string })
      return new Response(JSON.stringify({ found: {} }))
    })
    expect(await (await post('/api/evals/get', { keys: [] }, { proof: null })).json()).toEqual({ found: {} })
    expect((await post('/api/evals/put', game, { proof: null })).status).toBe(200)
    expect(calls).toEqual([
      { url: 'https://backend.example/evals/get', key: 'backend-secret', body: JSON.stringify({ keys: [] }) },
      { url: 'https://backend.example/evals/put', key: 'backend-secret', body: JSON.stringify(game) },
    ])
  })

  it('refuses another origin, a flood and a body the backend turns down', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 400 }))
    expect((await post('/api/evals/put', game, { proof: null })).status).toBe(400)
    expect((await post('/api/evals/put', game, { origin: 'https://evil.example', proof: null })).status).toBe(403)
    evalsLimitOk = false
    expect((await post('/api/evals/put', game, { proof: null })).status).toBe(429)
    evalsLimitOk = true
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('unreachable')
    })
    expect((await post('/api/evals/get', { keys: [] }, { proof: null })).status).toBe(502)
  })
})

describe('POST /api/ponder/draw and /api/maia/draw', () => {
  const game = { moves: ['e2e4', 'e7e5'], level: 1500 }
  const backend = (status: number, body: unknown) => {
    const calls: { url: string; key: string | null; body: string }[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, key: new Headers(init.headers).get('x-lidrill-key'), body: String(init.body) })
      return new Response(JSON.stringify(body), { status })
    })
    return calls
  }

  it('forwards the offer to /ponder/draw on both primary and alias paths', async () => {
    const calls = backend(200, { accept: false })
    expect(await (await post('/api/ponder/draw', game, { proof: null })).json()).toEqual({ accept: false })
    expect(await (await post('/api/maia/draw', game, { proof: null })).json()).toEqual({ accept: false })
    expect(calls).toEqual([
      { url: 'https://backend.example/ponder/draw', key: 'backend-secret', body: JSON.stringify(game) },
      { url: 'https://backend.example/ponder/draw', key: 'backend-secret', body: JSON.stringify(game) },
    ])
  })

  it('has the same guards and rate limit as a move', async () => {
    const calls = backend(200, { accept: true })
    expect((await post('/api/ponder/draw', game, { origin: 'https://evil.example', proof: null })).status).toBe(403)
    expect((await post('/api/ponder/draw', game, { method: 'GET', proof: null })).status).toBe(405)
    maiaLimitOk = false
    expect((await post('/api/ponder/draw', game, { proof: null })).status).toBe(429)
    expect(calls).toEqual([])
  })

  it('answers 502 when the backend is down and 400 for a game it refuses', async () => {
    backend(500, {})
    expect((await post('/api/ponder/draw', game, { proof: null })).status).toBe(502)
    backend(400, { detail: 'game is over' })
    expect((await post('/api/ponder/draw', game, { proof: null })).status).toBe(400)
  })
})
