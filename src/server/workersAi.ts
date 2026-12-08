import type { Caller } from './narrate'
import type { CallLog } from './openrouter'

// Cloudflare Workers AI caller (zero extra npm dependencies). Keeps the same
// Caller contract as openRouter so narrate() and all mechanical validators run
// unchanged on edge-hosted small models.
export interface WorkersAiBinding {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>
}

export const DEFAULT_WORKERS_AI_MODEL = '@cf/google/gemma-4-26b-a4b-it'

// $/1M input, $/1M output tokens from Cloudflare Workers AI pricing.
export const WORKERS_AI_RATES: Record<string, [number, number]> = {
  '@cf/google/gemma-4-26b-a4b-it': [0.10, 0.30],
  '@cf/ibm-granite/granite-4.0-h-micro': [0.017, 0.112],
  '@cf/zai-org/glm-4.7-flash': [0.0605, 0.40],
}

const jsonLine: CallLog = t => console.warn(`llm-call ${JSON.stringify(t)}`)

interface RawWorkersAiResult {
  model?: string
  response?: unknown
  choices?: { finish_reason?: string; message?: { content?: unknown } }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

function estimateCost(model: string, inTokens?: number, outTokens?: number): number {
  const rates = WORKERS_AI_RATES[model]
  if (!rates || (inTokens === undefined && outTokens === undefined)) return 0
  return ((inTokens ?? 0) * rates[0] + (outTokens ?? 0) * rates[1]) / 1e6
}

export function workersAi(
  ai: WorkersAiBinding,
  model = DEFAULT_WORKERS_AI_MODEL,
  timeoutMs = 12_000,
  log: CallLog = jsonLine,
): Caller {
  return async c => {
    const t0 = Date.now()
    const done = (outcome: string, extra: Record<string, unknown> = {}) => ({
      pass: c.pass,
      model,
      outcome,
      latencyMs: Date.now() - t0,
      ...extra,
    })

    const isGemma4 = model.includes('gemma-4')
    const inputs: Record<string, unknown> = {
      messages: [
        { role: 'system', content: c.system },
        { role: 'user', content: c.user },
      ],
      temperature: c.temperature,
      ...(isGemma4
        ? {
            max_completion_tokens: c.maxTokens,
            chat_template_kwargs: { enable_thinking: false },
            // Gemma 4 can collapse into repeated tokens under grammar-constrained json_schema;
            // SYSTEM_V3 states the JSON shape and validateCoachSummary checks it strictly.
            response_format: { type: 'json_object' },
          }
        : {
            max_tokens: c.maxTokens,
            response_format: { type: 'json_schema', json_schema: c.schema },
          }),
    }

    let raw: RawWorkersAiResult | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      raw = (await Promise.race([
        ai.run(model, inputs),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Workers AI timeout after ${timeoutMs}ms`)), timeoutMs)
        }),
      ])) as RawWorkersAiResult | undefined
    } catch (e) {
      const detail = String(e)
      log(done(detail.includes('Workers AI timeout') ? 'timeout' : 'run-throw', { detail }))
      return { cost: 0 }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }

    const inTokens = raw?.usage?.prompt_tokens
    const outTokens = raw?.usage?.completion_tokens
    const servedModel = typeof raw?.model === 'string' && raw.model ? raw.model : model
    const cost = estimateCost(servedModel, inTokens, outTokens) || estimateCost(model, inTokens, outTokens)
    const finish = raw?.choices?.[0]?.finish_reason
    const base = { finish, in: inTokens, out: outTokens }

    if (!raw || typeof raw !== 'object') {
      log(done('no-body', base))
      return { cost }
    }

    const payload = raw.choices?.[0]?.message?.content ?? raw.response
    if (payload === undefined || payload === null || payload === '') {
      log(done('empty-content', { ...base, finish: finish ?? 'no-choice' }))
      return { cost, model: servedModel }
    }

    let parsed: unknown
    if (typeof payload === 'object') {
      parsed = payload
    } else if (typeof payload === 'string') {
      const cleaned = payload
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim()
        .replace(/^```(?:json)?\s*|\s*```$/g, '')
        .trim()
      if (!cleaned) {
        log(done('empty-content', base))
        return { cost, model: servedModel }
      }
      try {
        parsed = JSON.parse(cleaned)
      } catch {
        parsed = undefined
      }
      if (parsed === undefined) {
        log(done('json-parse', { ...base, detail: cleaned.slice(0, 120) }))
        return { cost, model: servedModel }
      }
    } else {
      log(done('json-parse', { ...base, detail: String(payload).slice(0, 120) }))
      return { cost, model: servedModel }
    }

    log(done('ok', base))
    return { json: parsed, cost, model: servedModel }
  }
}
