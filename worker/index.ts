import { issue, verify } from '../src/server/guard'
import type { Band } from '../src/db'
import { explainCacheKey, explainStoreKey } from '../src/server/explainCache'
import { EXPLAIN_VERSION } from '../src/server/explainVersion'
import { canonicalFen } from '../src/server/gamestate'
import { narrate, type Narration } from '../src/server/narrate'
import { openRouter } from '../src/server/openrouter'
import { workersAi, type WorkersAiBinding } from '../src/server/workersAi'
import { reconcileWithLine } from '../src/server/consistency'
import { BANDS, buildPacket, membershipOf, packetHash, packetProblems, stampTier, validPacket, validReport, type Packet } from '../src/server/packet'
import { buildPonderPriors, clampPonderElo, masterEloFor, type PolicyMap, type PonderPriors } from '../src/server/ponderPriors'
import type { Slot } from '../src/server/render'
import { sha256Hex } from '../src/server/sha256'
import { SYNC_KEY } from '../src/sync/key'

// lidrill is a static site; this Worker only answers /api/*. Everything else
// is served from the assets without running it (run_worker_first).

interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

// Minimal KV surface (no @cloudflare/workers-types dependency)
interface KVNamespace {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
}

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> }
  AI?: WorkersAiBinding
  AI_MODEL?: string
  OPENROUTER_API_KEY?: string
  POW_SECRET: string
  EXPLAIN_LIMIT: RateLimit
  PACKET_LIMIT: RateLimit
  SYNC_LIMIT: RateLimit
  MAIA_LIMIT: RateLimit
  POLICY_LIMIT: RateLimit
  EVALS_LIMIT: RateLimit
  PING_LIMIT: RateLimit
  PACKETS: KVNamespace
  // Server tier (docs/server-tier.md): the loopback FastAPI service, reached
  // through its cloudflared quick tunnel, guarded by the shared secret
  BACKEND_URL: string
  LIDRILL_KEY: string
}

// The explanation version lives in src/server/explainVersion.ts, shared with
// the client, so a bump never leaves the two sides disagreeing.

// Packets are a deterministic rebuild of a report plus config: a cache, not a
// record. 30 days is longer than any sync cycle.
const PACKET_TTL = 30 * 86400

const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/

const ORIGINS = [/^https:\/\/(www\.)?lidrill\.org$/, /^https:\/\/lidrill\.lidrill\.workers\.dev$/, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/]

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra } })

async function challenge(request: Request, env: Env): Promise<Response> {
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  return json(await issue(env.POW_SECRET, ip))
}

// What every guarded endpoint checks: method, Origin, size, and the
// challenge + proof of work bound to this IP and this exact body.
async function guarded(request: Request, env: Env): Promise<{ ip: string; body: string } | Response> {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405)
  const origin = request.headers.get('origin') ?? ''
  if (!ORIGINS.some(o => o.test(origin))) return json({ error: 'Not from lidrill' }, 403)
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  const body = await request.text()
  if (body.length > 200_000) return json({ error: 'Too large' }, 413)
  const problem = await verify(env.POW_SECRET, ip, request.headers.get('x-lidrill-proof'), body)
  if (problem) return json({ error: `Request not accepted (${problem}). Try again.` }, 401)
  return { ip, body }
}

// The browser's certified report, stored as a packet for every player with
// the same position: build, self-check, stamp the tier,
// and write to KV only after a get-miss - the first player to hit a unique
// position builds it for everyone.
async function packet(request: Request, env: Env): Promise<Response> {
  const g = await guarded(request, env)
  if (g instanceof Response) return g
  if (!(await env.PACKET_LIMIT.limit({ key: g.ip })).success) return json({ error: 'Too many uploads at once. Try again in a minute.' }, 429)
  let raw: unknown
  try {
    raw = JSON.parse(g.body)
  } catch {
    return json({ error: "That isn't a puzzle report." }, 400)
  }
  // The tier says which device ran the certification. Over the wire only the
  // browser's tier exists; 'server' is reserved for in-Worker build jobs.
  const tier = (raw as { tier?: unknown })?.tier
  if (tier !== undefined && tier !== 'client-lite') return json({ error: 'Unknown tier.' }, 400)
  const report = validReport(raw)
  if (!report) return json({ error: "That isn't a puzzle report." }, 400)
  const built = buildPacket(report)
  if (!built.ok) return json({ error: `That position can't be explained (${built.error}).` }, 422)
  // Collapse to the stored eval line before the self-check, the
  // store, and (on the explain path) the narrator ever see the packet
  const pkt = reconcileWithLine(stampTier(built.packet, 'client-lite'), report.lineCp)
  const problems = packetProblems(pkt)
  if (problems.length) return json({ error: `That position can't be explained (${problems[0]}).` }, 422)
  const hash = await packetHash({ fen: report.fen, solution: report.solution, band: report.band })
  pkt.meta.packetHash = hash
  if (await env.PACKETS.get(hash)) return json({ packetHash: hash, existing: true })
  await env.PACKETS.put(hash, JSON.stringify(pkt), { expirationTtl: PACKET_TTL })
  return json({ packetHash: hash }, 201)
}

// How an explanation was reached, for the x-lidrill-path header and the log:
// the narrator's own routes, or a stored answer that cost no model call
type Path = Narration['path'] | 'cache'

interface Answer {
  slots: Slot[]
  packet: Packet
  source: 'model' | 'floor'
  reason?: string
  models: string[]
  frame: string
  ponder?: PonderPriors
}

function answered(a: Answer, path: Path, calls: number, cost: number, cacheControl = 'no-store'): Response {
  return json({ ...a, calls, cost: Number(cost.toFixed(5)), version: EXPLAIN_VERSION }, 200, {
    'cache-control': cacheControl,
    'x-lidrill-path': path,
    'x-lidrill-calls': String(calls),
    'x-lidrill-cost': cost.toFixed(5),
  })
}

const logPath = (path: Path, calls: number, cost: number, detail: string) => console.log(`[explain] path=${path} calls=${calls} cost_usd=${cost.toFixed(5)} ${detail}`)

// A stored explanation that still reads as one: its packet passes the same
// check a stored packet does, so a corrupt entry is a miss
function storedAnswer(text: string | null): Answer | undefined {
  if (!text) return undefined
  try {
    const a = JSON.parse(text) as Answer
    return validPacket(a.packet) && Array.isArray(a.slots) && a.source === 'model' ? a : undefined
  } catch {
    return undefined
  }
}

const validUserElo = (v: unknown): v is number | undefined =>
  v === undefined || (typeof v === 'number' && Number.isFinite(v) && v >= 600 && v <= 2600)

function validPolicyMap(raw: unknown): PolicyMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const entries = Object.entries(raw as Record<string, unknown>)
  if (!entries.length) return undefined
  for (const [, list] of entries) {
    if (!Array.isArray(list)) return undefined
    for (const item of list) {
      if (!item || typeof item !== 'object') return undefined
      const { uci, p } = item as { uci?: unknown; p?: unknown }
      if (typeof uci !== 'string' || typeof p !== 'number' || !Number.isFinite(p)) return undefined
    }
  }
  return raw as PolicyMap
}

async function fetchPonderPriors(
  pkt: Packet,
  userElo: number,
  env: Env,
  ctx: { waitUntil(p: Promise<unknown>): void },
): Promise<PonderPriors | undefined> {
  try {
    const masterElo = masterEloFor(userElo)
    const levels = userElo < masterElo ? [userElo, masterElo] : [userElo]
    const fen = canonicalFen(pkt.position.fenBefore) ?? pkt.position.fenBefore
    const kvKey = `ponder/v1/${sha256Hex(`${fen}|${levels.join(',')}`)}`
    const cachedRaw = await env.PACKETS.get(kvKey).catch(() => null)
    if (cachedRaw) {
      try {
        const cached = validPolicyMap(JSON.parse(cachedRaw))
        if (cached) return buildPonderPriors(cached, pkt, userElo, masterElo)
      } catch {
        // ignore: corrupt KV entry falls through to backend fetch
      }
    }
    if (!env.BACKEND_URL || !env.LIDRILL_KEY) return undefined
    const res = await fetch(`${env.BACKEND_URL}/ponder/priors`, {
      method: 'POST',
      headers: { 'x-lidrill-key': env.LIDRILL_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ fen: pkt.position.fenBefore, levels }),
      signal: AbortSignal.timeout(2500),
    }).catch(() => undefined)
    if (!res?.ok) return undefined
    const data = (await res.json().catch(() => undefined)) as { policies?: unknown } | undefined
    const policies = validPolicyMap(data?.policies)
    if (!policies) return undefined
    ctx.waitUntil(env.PACKETS.put(kvKey, JSON.stringify(policies), { expirationTtl: PACKET_TTL }).catch(() => {}))
    return buildPonderPriors(policies, pkt, userElo, masterElo)
  } catch {
    return undefined
  }
}

// One narration over a packet that already passed its self-check: the
// narrator (or the floor), cost-accounted. A model-written answer is kept in
// two places. The packet store holds it for 30 days under the position, so
// nobody pays for the same explanation twice. The Cache API keeps every
// answer, floors too, for a day under the request body: it is free to read,
// it answers before the rate limit, and it stops a floor that cost two
// failed drafts from being retried on every tap. Its key carries the solve
// frame, so a different solving move never receives another player's framing.
async function narrateAndCache(
  pkt: Packet,
  solved: string | undefined,
  rawUserElo: number | undefined,
  cacheKey: Request,
  ctx: { waitUntil(p: Promise<unknown>): void },
  env: Env,
): Promise<Response> {
  const problems = packetProblems(pkt)
  const solve = { move: solved, membership: membershipOf(solved, pkt) }
  const userElo = clampPonderElo(rawUserElo, pkt.context.band)
  const detail = `frame=${solve.membership} band=${pkt.context.band} elo=${userElo}`
  const keep = (a: Answer) => ctx.waitUntil((caches as unknown as { default: Cache }).default.put(cacheKey, answered(a, 'cache', 0, 0, 'public, max-age=86400')))

  const storeKey = explainStoreKey({ fen: pkt.position.fenBefore, played: pkt.played?.uci, best: pkt.best.uci, band: pkt.context.band, tried: pkt.tried?.uci, solved, userElo })
  const stored = problems.length ? undefined : storedAnswer(await env.PACKETS.get(storeKey))
  if (stored) {
    keep(stored)
    logPath('cache', 0, 0, `${detail} layer=kv`)
    return answered(stored, 'cache', 0, 0)
  }

  const priors = await fetchPonderPriors(pkt, userElo, env, ctx)
  const caller = env.AI ? workersAi(env.AI, env.AI_MODEL) : env.OPENROUTER_API_KEY ? openRouter(env.OPENROUTER_API_KEY, 12_000, undefined, true) : undefined
  if (problems.length) {
    logPath('floor', 0, 0, `${detail} reason=${JSON.stringify(`packet self-check: ${problems[0]}`)}`)
    return json({ error: `That position can't be explained (${problems[0]}).` }, 422)
  }
  if (!caller) {
    logPath('floor', 0, 0, `${detail} reason="no explanation model configured"`)
    return json({ error: "Explanations aren't available right now." }, 503)
  }
  const n = await narrate(pkt, caller, solve, { ponder: priors })
  if (n.source !== 'model') {
    logPath(n.path, n.calls, n.cost, n.reason ? `${detail} reason=${JSON.stringify(n.reason)}` : detail)
    return json({ error: "Couldn't generate an explanation right now. Try again." }, 502)
  }
  const a: Answer = {
    slots: n.slots,
    packet: pkt,
    source: n.source,
    reason: n.reason,
    models: n.models,
    frame: solve.membership,
    ...(priors ? { ponder: priors } : {}),
  }
  keep(a)
  ctx.waitUntil(env.PACKETS.put(storeKey, JSON.stringify(a), { expirationTtl: PACKET_TTL }))
  logPath(n.path, n.calls, n.cost, n.reason ? `${detail} reason=${JSON.stringify(n.reason)}` : detail)
  return answered(a, n.path, n.calls, n.cost)
}

// The slim shape: the request carries only a packet
// reference; the packet - including its narrative context - was baked at
// POST /api/packet time. A miss sends the client back to the legacy
// certify-and-POST path, which is the migration safety net.
async function explainV2(raw: unknown, packetHashWanted: string, env: Env): Promise<{ packet: Packet; solved?: string; userElo?: number } | Response> {
  const q = raw as { band?: unknown; tried?: unknown; solved?: unknown; userElo?: unknown }
  if (!BANDS.includes(q.band as Band)) return json({ error: "That isn't a packet reference." }, 400)
  if (q.tried !== undefined && typeof q.tried !== 'string') return json({ error: "That isn't a packet reference." }, 400)
  if (q.solved !== undefined && (typeof q.solved !== 'string' || !UCI.test(q.solved))) return json({ error: "That isn't a packet reference." }, 400)
  if (!validUserElo(q.userElo)) return json({ error: "That isn't a packet reference." }, 400)
  const stored = await env.PACKETS.get(packetHashWanted)
  let pkt: Packet | undefined
  try {
    pkt = stored ? validPacket(JSON.parse(stored)) : undefined
  } catch {
    pkt = undefined
  }
  // A corrupt entry behaves like a miss: the client rebuilds and re-uploads
  if (!pkt) return json({ error: 'packet-miss' }, 404)
  if (pkt.context.band !== q.band) return json({ error: 'This explanation was built for another level.' }, 409)
  if (q.tried !== undefined && pkt.tried?.uci !== q.tried) return json({ error: 'packet-miss' }, 404)
  return { packet: pkt, solved: q.solved, userElo: q.userElo }
}

// The browser's Stockfish report -> packet -> narrator (or floor). The answer
// is cached by request body, so replaying a request costs nothing. Accepts
// the legacy report-in shape (v1) and the slim packet-reference shape (v2).
async function explain(request: Request, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
  const g = await guarded(request, env)
  if (g instanceof Response) return g

  // Version in the key: an EXPLAIN_VERSION bump must not serve the old shape;
  // the key also carries the solve frame via the request's solving move
  // a different move - a different frame - is a different entry
  const cacheKey = explainCacheKey(EXPLAIN_VERSION, g.body)
  const cache = (caches as unknown as { default: Cache }).default
  const hit = await cache.match(cacheKey)
  if (hit) {
    logPath('cache', 0, 0, 'layer=edge')
    return hit
  }

  if (!(await env.EXPLAIN_LIMIT.limit({ key: g.ip })).success) return json({ error: 'Too many explanations at once. Try again in a minute.' }, 429)
  let raw: unknown
  try {
    raw = JSON.parse(g.body)
  } catch {
    return json({ error: "That isn't a puzzle report." }, 400)
  }

  if (raw && typeof raw === 'object' && (raw as { v?: unknown }).v === 2) {
    const wanted = (raw as { packetHash?: unknown }).packetHash
    if (typeof wanted !== 'string' || !wanted.startsWith('sha256:')) return json({ error: "That isn't a packet reference." }, 400)
    const v2 = await explainV2(raw, wanted, env)
    if (v2 instanceof Response) return v2
    return narrateAndCache(v2.packet, v2.solved, v2.userElo, cacheKey, ctx, env)
  }

  if (raw && typeof raw === 'object' && 'best' in raw && (raw as { best: { san?: unknown } }).best?.san) return json({ error: 'lidrill was updated. Reload the page.' }, 409)
  const report = validReport(raw)
  if (!report) return json({ error: "That isn't a puzzle report." }, 400)
  // The solving move selects the explanation frame; absent, the
  // contrast (miss) frame serves, as before
  const solved = (raw as { solved?: unknown }).solved
  if (solved !== undefined && (typeof solved !== 'string' || !UCI.test(solved))) return json({ error: "That isn't a puzzle report." }, 400)
  const userElo = (raw as { userElo?: unknown }).userElo
  if (!validUserElo(userElo)) return json({ error: "That isn't a puzzle report." }, 400)
  const built = buildPacket(report)
  if (!built.ok) return json({ error: `That position can't be explained (${built.error}).` }, 422)
  const pkt = reconcileWithLine(stampTier(built.packet, 'client-lite'), report.lineCp)
  pkt.meta.packetHash = await packetHash({ fen: report.fen, solution: report.solution, band: report.band })
  if (report.tried === undefined && env.PACKETS && !packetProblems(pkt).length) {
    const hash = pkt.meta.packetHash
    ctx.waitUntil(
      env.PACKETS.get(hash)
        .then(existing => (existing ? undefined : env.PACKETS.put(hash, JSON.stringify(pkt), { expirationTtl: PACKET_TTL })))
        .catch(() => {}),
    )
  }

  // A packet that fails its own self-check never reaches the model
  return narrateAndCache(pkt, solved, userElo, cacheKey, ctx, env)
}

// --- Server tier: /api/sync/* and /api/ponder/* (/api/maia/*) are the two doors to
// the loopback backend. For sync the client sends its Lichess token; we
// validate it with Lichess (cached 15 min per token), and only the account
// username goes into the backend URL - the token never reaches the VM.

const ACCOUNT_TTL = 15 * 60

async function accountFor(token: string, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<{ username: string } | Response> {
  // Cloudflare extends Cache.put with expirationTtl; the DOM type doesn't know it
  const cache = (caches as unknown as { default: Cache & { put(key: Request, response: Response, options?: { expirationTtl?: number }): Promise<void> } }).default
  const key = new Request(`https://lidrill.org/api/sync-account/${await sha256Hex(token)}`)
  try {
    const hit = await cache.match(key)
    if (hit) return (await hit.json()) as { username: string }
  } catch {
    // a broken cache just means we ask Lichess again
  }
  const res = await fetch('https://lichess.org/api/account', { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) return json({ error: 'sign-in-expired' }, 401)
  const { username } = (await res.json()) as { username?: string }
  if (!username) return json({ error: 'sign-in-expired' }, 401)
  const account = { username }
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(account), { headers: { 'cache-control': 'no-store' } }), { expirationTtl: ACCOUNT_TTL }).catch(() => {}))
  return account
}

// Any /api/sync/<path> -> BACKEND_URL/u/<username>/<path>. The shared secret
// is VM-local (Worker secret -> tunnel -> loopback), never exposed to clients.
async function syncProxy(request: Request, url: URL, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '')
  if (!token) return json({ error: 'Sign in with Lichess or use a sync code to sync.' }, 401)
  // A sync key (src/sync/key.ts) is its own proof: there is no account to
  // ask about, and the rows go under a hash of it, which no Lichess
  // username is long enough to collide with
  const byKey = SYNC_KEY.test(token)
  const account = byKey ? { username: `k_${sha256Hex(token).slice(0, 40)}` } : await accountFor(token, ctx)
  if (account instanceof Response) return account
  // Keys cost nothing to make, so one address can't work through them
  // faster than one account could
  if (byKey && !(await env.SYNC_LIMIT.limit({ key: `ip:${request.headers.get('cf-connecting-ip') ?? 'unknown'}` })).success) return json({ error: 'Too many syncs at once. Try again in a minute.' }, 429)
  if (!(await env.SYNC_LIMIT.limit({ key: account.username })).success) return json({ error: 'Too many syncs at once. Try again in a minute.' }, 429)
  const path = url.pathname.slice('/api/sync'.length)
  const upstream = `${env.BACKEND_URL}/u/${encodeURIComponent(account.username)}${path}${url.search}`
  const method = request.method
  // fetch throws when the backend can't be reached at all
  const res = await fetch(upstream, {
    method,
    headers: { 'x-lidrill-key': env.LIDRILL_KEY, ...(method === 'POST' || method === 'PUT' || method === 'DELETE' ? { 'content-type': request.headers.get('content-type') ?? 'application/json' } : {}) },
    ...(method === 'POST' || method === 'PUT' ? { body: await request.text() } : {}),
  }).catch(() => undefined)
  if (!res) return json({ error: "Sync isn't available right now." }, 502)
  return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json' } })
}

// Ponder's move or its answer to a draw offer for a game in progress, or
// its probability for every move in a position. The model runs on the
// backend, on a CPU that costs nothing per call, so an Origin check and a
// per-visitor rate limit are enough here and a move doesn't wait on a proof
// of work.
async function ponder(request: Request, env: Env, route: 'move' | 'draw' | 'policy', refused: string, limit = env.MAIA_LIMIT): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405)
  if (!ORIGINS.some(o => o.test(request.headers.get('origin') ?? ''))) return json({ error: 'Not from lidrill' }, 403)
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  if (!(await limit.limit({ key: ip })).success) return json({ error: 'Too many moves at once. Try again in a minute.' }, 429)
  const body = await request.text()
  if (body.length > 10_000) return json({ error: 'Too large' }, 413)
  const headers = { 'x-lidrill-key': env.LIDRILL_KEY, 'content-type': 'application/json' }
  let res = await fetch(`${env.BACKEND_URL}/ponder/${route}`, { method: 'POST', headers, body }).catch(() => undefined)
  // Fallback to legacy /maia/* backend path during rolling VM deploys.
  if (res?.status === 404) {
    res = await fetch(`${env.BACKEND_URL}/maia/${route}`, { method: 'POST', headers, body }).catch(() => undefined)
  }
  if (res?.status === 400) return json({ error: refused }, 400)
  if (!res?.ok) return json({ error: "Ponder isn't available right now." }, 502)
  return json(await res.json())
}

// The shared store of engine evals (server/app.py): a browser asks for the
// games it is about to analyse and uploads the ones it had to search itself.
// Anyone on the site can add a game, so the backend never replaces an eval
// it already holds.
async function evals(request: Request, env: Env, route: 'get' | 'put'): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405)
  if (!ORIGINS.some(o => o.test(request.headers.get('origin') ?? ''))) return json({ error: 'Not from lidrill' }, 403)
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  if (!(await env.EVALS_LIMIT.limit({ key: ip })).success) return json({ error: 'Too many requests at once. Try again in a minute.' }, 429)
  const body = await request.text()
  if (body.length > 50_000) return json({ error: 'Too large' }, 413)
  const res = await fetch(`${env.BACKEND_URL}/evals/${route}`, { method: 'POST', headers: { 'x-lidrill-key': env.LIDRILL_KEY, 'content-type': 'application/json' }, body }).catch(() => undefined)
  if (res?.status === 400 || res?.status === 422) return json({ error: "That isn't a game." }, 400)
  if (!res?.ok) return json({ error: "Shared analysis isn't available right now." }, 502)
  return json(await res.json())
}

// A page saying it is open, and whether its visitor has touched a board yet
// (src/ping.ts). The backend counts visitors, so it needs to tell two apart,
// and it is given a hash of the address, the browser and the day, keyed with
// a Worker secret: the same visitor is one row today and an unrelated one
// tomorrow, and the address itself is never stored.
async function ping(request: Request, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405)
  if (!ORIGINS.some(o => o.test(request.headers.get('origin') ?? ''))) return json({ error: 'Not from lidrill' }, 403)
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  if (!(await env.PING_LIMIT.limit({ key: ip })).success) return json({ error: 'Too many requests at once.' }, 429)
  const body = (await request.json().catch(() => ({}))) as { active?: unknown }
  const day = new Date().toISOString().slice(0, 10)
  const visitor = sha256Hex(`${env.POW_SECRET}.${day}.${ip}.${request.headers.get('user-agent') ?? ''}`).slice(0, 32)
  // The page doesn't wait on the count, and a backend that is down loses a ping and nothing else
  ctx.waitUntil(
    fetch(`${env.BACKEND_URL}/stats/ping`, { method: 'POST', headers: { 'x-lidrill-key': env.LIDRILL_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ day, visitor, active: body.active === true }) }).catch(() => undefined),
  )
  return json({ ok: true })
}

// A player's report that an explanation is wrong or unclear (flagWhy in
// src/drill.ts), kept on the backend to be read. It carries the position
// and the text that was shown, and nothing about who sent it.
async function flag(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405)
  if (!ORIGINS.some(o => o.test(request.headers.get('origin') ?? ''))) return json({ error: 'Not from lidrill' }, 403)
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  if (!(await env.PING_LIMIT.limit({ key: `flag:${ip}` })).success) return json({ error: 'Too many requests at once.' }, 429)
  const body = await request.text()
  if (body.length > 6000) return json({ error: 'Too large' }, 413)
  const res = await fetch(`${env.BACKEND_URL}/stats/flag`, { method: 'POST', headers: { 'x-lidrill-key': env.LIDRILL_KEY, 'content-type': 'application/json' }, body }).catch(() => undefined)
  if (res?.status === 400 || res?.status === 422) return json({ error: "That isn't a report." }, 400)
  if (!res?.ok) return json({ error: "Reports aren't available right now." }, 502)
  return json({ ok: true })
}

export default {
  async fetch(request: Request, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/api/challenge') return challenge(request, env)
    if (url.pathname === '/api/packet') return packet(request, env)
    if (url.pathname === '/api/explain') return explain(request, env, ctx)
    if (url.pathname === '/api/ponder/move' || url.pathname === '/api/maia/move')
      return ponder(request, env, 'move', "Ponder can't move from that position.")
    if (url.pathname === '/api/ponder/draw' || url.pathname === '/api/maia/draw')
      return ponder(request, env, 'draw', "Ponder can't answer a draw offer in that position.")
    if (url.pathname === '/api/ponder/policy' || url.pathname === '/api/maia/policy')
      return ponder(request, env, 'policy', "Ponder can't move from that position.", env.POLICY_LIMIT)
    if (url.pathname === '/api/ping') return ping(request, env, ctx)
    if (url.pathname === '/api/flag') return flag(request, env)
    if (url.pathname === '/api/evals/get') return evals(request, env, 'get')
    if (url.pathname === '/api/evals/put') return evals(request, env, 'put')
    if (url.pathname.startsWith('/api/sync/')) return syncProxy(request, url, env, ctx)
    if (url.pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404)
    return env.ASSETS.fetch(request)
  },
}
