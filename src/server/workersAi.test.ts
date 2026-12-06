import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LlmCall } from './narrate'
import { DEFAULT_WORKERS_AI_MODEL, workersAi, type WorkersAiBinding } from './workersAi'

const call: LlmCall = {
  pass: 'draft',
  model: 'ignored-openrouter-slug',
  temperature: 0.3,
  maxTokens: 700,
  system: 'system rules',
  user: 'facts packet',
  schema: { type: 'object', properties: { slots: { type: 'array' } }, required: ['slots'] },
}

afterEach(() => vi.useRealTimers())

describe('workersAi caller', () => {
  it('sends thinking-disabled json_object config for Gemma 4 and computes token cost', async () => {
    let seenModel = ''
    let seenInputs: Record<string, unknown> = {}
    const ai: WorkersAiBinding = {
      async run(model, inputs) {
        seenModel = model
        seenInputs = inputs
        return {
          model: DEFAULT_WORKERS_AI_MODEL,
          choices: [{ finish_reason: 'stop', message: { content: '{"slots":[{"slot":"whatHappened","text":"ok","refs":[]}]}' } }],
          usage: { prompt_tokens: 1000, completion_tokens: 200 },
        }
      },
    }
    const events: string[] = []
    const res = await workersAi(ai, undefined, 12_000, t => events.push(t.outcome))(call)
    expect(seenModel).toBe(DEFAULT_WORKERS_AI_MODEL)
    expect(seenInputs).toMatchObject({
      temperature: 0.3,
      max_completion_tokens: 700,
      chat_template_kwargs: { enable_thinking: false },
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'system rules' },
        { role: 'user', content: 'facts packet' },
      ],
    })
    expect(res.json).toEqual({ slots: [{ slot: 'whatHappened', text: 'ok', refs: [] }] })
    expect(res.model).toBe(DEFAULT_WORKERS_AI_MODEL)
    expect(res.cost).toBeCloseTo(1000 * 0.1e-6 + 200 * 0.3e-6, 10)
    expect(events).toEqual(['ok'])
  })

  it('sends raw Workers AI json_schema and handles native object or fenced string responses', async () => {
    let seenInputs: Record<string, unknown> = {}
    const granite = '@cf/ibm-granite/granite-4.0-h-micro'
    const aiObj: WorkersAiBinding = {
      async run(_model, inputs) {
        seenInputs = inputs
        return { response: { slots: [] }, usage: { prompt_tokens: 500, completion_tokens: 100 } }
      },
    }
    const r1 = await workersAi(aiObj, granite, 12_000, () => {})(call)
    expect(seenInputs).toMatchObject({
      max_tokens: 700,
      response_format: { type: 'json_schema', json_schema: call.schema },
    })
    expect(seenInputs).not.toHaveProperty('chat_template_kwargs')
    expect(r1).toEqual({ json: { slots: [] }, cost: (500 * 0.017 + 100 * 0.112) / 1e6, model: granite })

    const aiStr: WorkersAiBinding = {
      async run() {
        return { response: '<think>scratch</think>\n```json\n{"slots":[{"slot":"why","text":"x","refs":[]}]}\n```' }
      },
    }
    const r2 = await workersAi(aiStr, granite, 12_000, () => {})(call)
    expect(r2).toEqual({ json: { slots: [{ slot: 'why', text: 'x', refs: [] }] }, cost: 0, model: granite })
  })

  it('fails closed on bad JSON, empty output, thrown errors, and timeouts', async () => {
    const outcomes: string[] = []
    const log = (t: { outcome: string }) => outcomes.push(t.outcome)

    const badJson: WorkersAiBinding = { async run() { return { response: 'not json at all', usage: { prompt_tokens: 10, completion_tokens: 5 } } } }
    expect(await workersAi(badJson, DEFAULT_WORKERS_AI_MODEL, 12_000, log)(call)).toEqual({
      cost: (10 * 0.1 + 5 * 0.3) / 1e6,
      model: DEFAULT_WORKERS_AI_MODEL,
    })

    const empty: WorkersAiBinding = { async run() { return { response: '' } } }
    expect(await workersAi(empty, DEFAULT_WORKERS_AI_MODEL, 12_000, log)(call)).toEqual({ cost: 0, model: DEFAULT_WORKERS_AI_MODEL })

    const boom: WorkersAiBinding = { async run() { throw new Error('workers ai down') } }
    expect(await workersAi(boom, DEFAULT_WORKERS_AI_MODEL, 12_000, log)(call)).toEqual({ cost: 0 })

    vi.useFakeTimers()
    const hung: WorkersAiBinding = { async run() { return new Promise(() => {}) } }
    const pending = workersAi(hung, DEFAULT_WORKERS_AI_MODEL, 50, log)(call)
    await vi.advanceTimersByTimeAsync(60)
    expect(await pending).toEqual({ cost: 0 })

    expect(outcomes).toEqual(['json-parse', 'empty-content', 'run-throw', 'timeout'])
  })
})
