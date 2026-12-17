import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { type GenerateOptions, LlmAdapter, type LlmFailure, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-pi-ai'
import * as limits from '../src/index.ts'
import { RequestWindow, type WindowTiming } from '../src/window.ts'

const ok: StreamChunk[] = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: 'oi' },
  { type: 'block-end', index: 0, block: { type: 'text', text: 'oi' } },
  { type: 'finish', reason: { kind: 'stop' } },
]

const fail = (failure: LlmFailure): StreamChunk[] => [{ type: 'finish', reason: { kind: 'error', failure } }]

/** Behaves like llm-pi-ai: asks `llm-pi-ai/api-key` for the key, then answers by key. */
class KeyedAdapter extends LlmAdapter {
  readonly seen: (string | undefined)[] = []
  constructor(private readonly ctx: Context, private readonly byKey: Record<string, StreamChunk[]>) {
    super()
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    const key = this.ctx.bail('llm-pi-ai/api-key', { provider: options.provider })
    this.seen.push(key)
    yield * (this.byKey[key ?? ''] ?? ok)
  }
}

function frozenTiming(): WindowTiming {
  return { now: () => 1_000_000, sleep: () => Promise.resolve() }
}

async function setup(config: limits.Config, byKey: Record<string, StreamChunk[]> = {}, env: Record<string, string> = {}) {
  Object.assign(process.env, env)
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  const adapter = new KeyedAdapter(ctx, byKey)
  ctx.llm.registerAdapter(['nvidia', 'other'], adapter)
  await ctx.plugin({ name: limits.name, inject: limits.inject, apply: (c: Context, cfg: limits.Config) => {
    limits.apply(c, cfg, { now: () => 1_000_000, window: rpm => new RequestWindow(rpm, frozenTiming()) })
  } }, config)
  return { ctx, adapter }
}

async function run(ctx: Context, extra: Partial<GenerateOptions> = {}): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const chunk of ctx.llm.stream({ provider: 'nvidia', model: 'm', messages: [], ...extra })) out.push(chunk)
  return out
}

describe('studio-llm-limits plugin', () => {
  it('passes routes without limits through untouched', async () => {
    const { ctx, adapter } = await setup({ routes: {} })
    expect((await run(ctx)).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect(adapter.seen).toEqual([undefined])
  })

  it('fails with RATE_LIMIT and a retry delay once the window is full beyond the wait bound', async () => {
    const { ctx } = await setup({ routes: { nvidia: { rpm: 2, maxWaitSeconds: 0 } } })
    await run(ctx)
    await run(ctx)
    expect((await run(ctx)).at(-1)).toMatchObject({
      reason: { kind: 'error', failure: { code: 'RATE_LIMIT', providerRetryAfterMs: 60_000 } },
    })
  })

  it('keeps reserved slots for the conversation when auxiliary requests fill the window', async () => {
    const { ctx } = await setup({ routes: { nvidia: { preset: 'nim', maxWaitSeconds: 0 } } })
    await run(ctx)
    for (let i = 1; i < 28; i++) expect((await run(ctx, { purpose: 'summary' as never })).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect((await run(ctx, { purpose: 'summary' as never })).at(-1)).toMatchObject({ reason: { failure: { code: 'RATE_LIMIT' } } })
    expect((await run(ctx)).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect(ctx.studioLlmLimits.status('nvidia')?.accounts[0]).toMatchObject({ used: 29, budget: 38, reserve: 10 })
  })

  it('refuses at once with QUOTA when the daily cap is reached', async () => {
    const { ctx } = await setup({ routes: { nvidia: { rpd: 1 } } })
    await run(ctx)
    expect((await run(ctx)).at(-1)).toMatchObject({ reason: { failure: { code: 'QUOTA' } } })
  })

  it('moves to the next key in the same request when a key is rate limited', async () => {
    const { ctx, adapter } = await setup(
      { routes: { nvidia: { preset: 'nim', keys: ['NIM_A', 'NIM_B'] } } },
      { 'nvapi-a': fail({ code: 'RATE_LIMIT', message: 'Too many requests', status: 429, providerRetryAfterMs: 30_000 }) },
      { NIM_A: 'nvapi-a', NIM_B: 'nvapi-b' },
    )
    const chunks = await run(ctx)
    expect(chunks.at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect(chunks.filter(c => c.type === 'finish')).toHaveLength(1)
    expect(adapter.seen).toEqual(['nvapi-a', 'nvapi-b'])
    expect(ctx.studioLlmLimits.status('nvidia')).toMatchObject({ currentKey: 1, asideKeys: [{ index: 0, remainingMs: 30_000 }] })
    // The working key stays current: the next request goes straight to it.
    await run(ctx)
    expect(adapter.seen).toEqual(['nvapi-a', 'nvapi-b', 'nvapi-b'])
  })

  it('returns a request failure without trying other keys', async () => {
    const { ctx, adapter } = await setup(
      { routes: { nvidia: { keys: ['NIM_A', 'NIM_B'] } } },
      { 'nvapi-a': fail({ code: 'INVALID_REQUEST', message: 'bad schema', status: 400 }) },
      { NIM_A: 'nvapi-a', NIM_B: 'nvapi-b' },
    )
    expect((await run(ctx)).at(-1)).toMatchObject({ reason: { failure: { code: 'INVALID_REQUEST' } } })
    expect(adapter.seen).toEqual(['nvapi-a'])
  })

  it('reports the last failure when every key is spent', async () => {
    const quota = fail({ code: 'QUOTA', message: 'insufficient credit' })
    const { ctx, adapter } = await setup(
      { routes: { nvidia: { keys: ['NIM_A', 'NIM_B'] } } },
      { 'nvapi-a': quota, 'nvapi-b': quota },
      { NIM_A: 'nvapi-a', NIM_B: 'nvapi-b' },
    )
    expect((await run(ctx)).at(-1)).toMatchObject({ reason: { failure: { code: 'QUOTA' } } })
    expect(adapter.seen).toEqual(['nvapi-a', 'nvapi-b'])
  })

  it('removes its listeners and service when the plugin unloads', async () => {
    Object.assign(process.env, { NIM_A: 'nvapi-a', NIM_B: 'nvapi-b' })
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new KeyedAdapter(ctx, {})
    ctx.llm.registerAdapter(['nvidia'], adapter)
    const fiber = ctx.plugin(limits, { routes: { nvidia: { rpm: 1, maxWaitSeconds: 0, keys: ['NIM_A', 'NIM_B'] } } })
    await fiber
    await run(ctx)
    expect(adapter.seen).toEqual(['nvapi-a'])
    await fiber.dispose()
    expect(ctx.get('studioLlmLimits')).toBeUndefined()
    for (let i = 0; i < 3; i++) expect((await run(ctx)).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect(adapter.seen).toEqual(['nvapi-a', undefined, undefined, undefined])
  })

  it('leaves the api-key choice alone for other routes', async () => {
    const { ctx, adapter } = await setup({ routes: { nvidia: { keys: ['NIM_A', 'NIM_B'] } } }, {}, { NIM_A: 'nvapi-a', NIM_B: 'nvapi-b' })
    await run(ctx, { provider: 'other' })
    expect(adapter.seen).toEqual([undefined])
  })
})
