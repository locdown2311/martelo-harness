/**
 * Llama Studio provider limits for the DeepSeek Harness.
 *
 * - **Per-minute window** per account, with slots reserved for conversation
 *   requests: auxiliary requests (any request with a `purpose`) stop earlier.
 *   A request waits for a slot instead of reaching the provider's 429; a wait
 *   beyond `maxWaitSeconds` fails with `RATE_LIMIT` and the provider's
 *   retry policy (`dsh-llm-retry`) schedules the next attempt.
 * - **Daily cap** per account, refused at once with `QUOTA`.
 * - **Key rotation** for routes with several keys: the current key stays while
 *   it works; a key that runs out is set aside and the next key is tried in the
 *   same request, before anything reaches the agent loop.
 *
 * Ported from Llama Studio `nim.rs`, `limits.rs` and the rotation in `remote.rs`.
 * @module @deepseek-ai/dsh-studio-llm-limits
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { GenerateOptions, LlmFailure, StreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-pi-ai'
import type {} from '@deepseek-ai/dsh-credentials'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { DailyCounter, untilMidnightUtcMs } from './daily.ts'
import { asideFor, KeyRotation } from './rotation.ts'
import { RequestWindow, type WindowStatus } from './window.ts'

export { budgetOf, RequestWindow, reserveOf, WINDOW_MS } from './window.ts'
export type { WindowStatus } from './window.ts'
export { DailyCounter, untilMidnightUtcMs, utcDate } from './daily.ts'
export type { DailyState } from './daily.ts'
export { asideFor, KeyRotation } from './rotation.ts'

export const name = 'studio-llm-limits'
export const inject = ['llm']

/** NVIDIA NIM free tier: 40 requests per minute per account. */
export const NIM_RPM = 40

/** Limits of one provider route. */
export interface RouteLimits {
  /** Requests per minute per account; zero disables the window. The `nim` preset defaults to 40. */
  rpm?: number
  /** Requests per UTC day per account; zero disables the cap. */
  rpd?: number
  /** Longest wait for a per-minute slot before failing with `RATE_LIMIT`. */
  maxWaitSeconds?: number
  /** Account shared by several routes (same endpoint and key); defaults to the route name. */
  account?: string
  /** Credential references of the keys to rotate; two or more enable rotation. */
  keys?: string[]
  /** Fills defaults for a known provider. */
  preset?: 'nim'
}

/** Plugin configuration. */
export interface Config {
  /** Limits by provider route name, as selected by `GenerateOptions.provider`. */
  routes: Record<string, RouteLimits>
}

/** Runtime schema for {@link Config}. */
export const Config: z<Config> = z.object({
  routes: z.dict(z.object({
    rpm: z.natural().description('Requests per minute per account; 0 = no per-minute limit.'),
    rpd: z.natural().description('Requests per UTC day per account; 0 = no daily cap.'),
    maxWaitSeconds: z.natural().default(75).description('Longest wait for a per-minute slot.'),
    account: z.string().description('Account shared by several routes; defaults to the route name.'),
    keys: z.array(z.string()).description('Credential references of the keys to rotate.'),
    preset: z.const('nim').description('Known provider defaults.'),
  })).default({}),
})

/** Resolved limits of one route. */
interface Route {
  readonly rpm: number
  readonly rpd: number
  readonly maxWaitMs: number
  readonly account: string
  readonly keys: readonly string[]
}

function resolveRoute(provider: string, limits: RouteLimits): Route {
  const nim = limits.preset === 'nim'
  return {
    rpm: limits.rpm ?? (nim ? NIM_RPM : 0),
    rpd: limits.rpd ?? 0,
    maxWaitMs: (limits.maxWaitSeconds ?? 75) * 1000,
    account: limits.account ?? provider,
    keys: [...new Set((limits.keys ?? []).map(key => key.trim()).filter(key => key.length > 0))],
  }
}

/** Status of one account, for meters. */
export interface AccountStatus extends WindowStatus {
  readonly account: string
  readonly dailyUsed: number
  readonly dailyCap: number
}

/** Status of one route, for meters. */
export interface RouteStatus {
  readonly provider: string
  readonly accounts: readonly AccountStatus[]
  /** Index of the key tried first, with rotation. */
  readonly currentKey?: number
  /** Keys set aside: index, milliseconds left, reason. */
  readonly asideKeys?: readonly { readonly index: number; readonly remainingMs: number; readonly why: string }[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    studioLlmLimits: StudioLlmLimits
  }
}

/** Read-only view for settings pages and meters. */
export interface StudioLlmLimits {
  /**
   * Current window, daily count and rotation state of one configured route.
   * @param provider - route name.
   * @returns the status, or `undefined` for a route without limits.
   */
  status(provider: string): RouteStatus | undefined
}

/** Key chosen for the request whose stream is being pulled. */
interface KeyChoice {
  readonly provider: string
  readonly key: string
}

/**
 * Whether a request is auxiliary: any declared purpose (summary, title, judge) leaves the conversation reserve free.
 * Typed over `string` purposes because this package declares none of its own.
 */
function isAuxiliary(options: GenerateOptions<string>): boolean {
  return options.purpose !== undefined
}

function failureFinish(failure: LlmFailure): StreamChunk {
  return { type: 'finish', reason: { kind: 'error', failure } }
}

function errorOf(chunk: StreamChunk): LlmFailure | undefined {
  return chunk.type === 'finish' && chunk.reason.kind === 'error' ? chunk.reason.failure : undefined
}

/** Chunks that commit the response: once one is yielded, a failure can no longer move to another key. */
function commits(chunk: StreamChunk): boolean {
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta':
    case 'tool-call-delta':
    case 'block-end':
    case 'finish':
      return true
    case 'block-start':
    case 'usage':
      return false
    default:
      return true
  }
}

/** Clock, replaceable in tests. */
export interface LimitsInternals {
  now?: () => number
  window?: (rpm: number) => RequestWindow
}

/**
 * Mount the limits on the `llm/stream` waterfall.
 * @param ctx - plugin context.
 * @param config - routes and their limits.
 * @param internals - test hooks.
 */
export function apply(ctx: Context, config: Config, internals: LimitsInternals = {}): void {
  const now = internals.now ?? Date.now
  const makeWindow = internals.window ?? ((rpm: number) => new RequestWindow(rpm))
  const routes = new Map(Object.entries(config.routes).map(([provider, limits]) => [provider, resolveRoute(provider, limits)]))
  const daily = new DailyCounter(now)
  const windows = new Map<string, RequestWindow>()
  const rotations = new Map<string, KeyRotation>()
  const choice = new AsyncLocalStorage<KeyChoice>()
  /** Nested requests this plugin dispatched for a further key; they already hold their slot. */
  const passThrough = new WeakSet<GenerateOptions>()

  const accountOf = (route: Route, keyIndex: number | undefined): string =>
    keyIndex === undefined ? route.account : `${route.account}#${keyIndex}`

  const windowOf = (route: Route, account: string): RequestWindow => {
    let window = windows.get(account)
    if (window === undefined) {
      window = makeWindow(route.rpm)
      windows.set(account, window)
    }
    return window
  }

  const rotationOf = (provider: string): KeyRotation => {
    let rotation = rotations.get(provider)
    if (rotation === undefined) {
      rotation = new KeyRotation(now)
      rotations.set(provider, rotation)
    }
    return rotation
  }

  /** Daily cap and per-minute slot for one account; `undefined` means admitted. */
  const admit = async (
    route: Route,
    account: string,
    side: boolean,
    wait: boolean,
    signal: AbortSignal | undefined,
  ): Promise<LlmFailure | undefined> => {
    if (route.rpd > 0 && daily.used(account) >= route.rpd) {
      return { code: 'QUOTA', message: `Daily limit of ${route.rpd} requests reached for ${account}`, providerRetryAfterMs: untilMidnightUtcMs(now()) }
    }
    if (route.rpm > 0) {
      const window = windowOf(route, account)
      if (wait) {
        const result = await window.acquire(side, { maxWaitMs: route.maxWaitMs, ...signal === undefined ? {} : { signal } })
        if (!result.ok) {
          return { code: 'RATE_LIMIT', message: `Request window of ${account} is full`, providerRetryAfterMs: Math.max(result.waitMs, 1000) }
        }
      } else {
        const waitMs = window.tryTake(side)
        if (waitMs > 0) return { code: 'RATE_LIMIT', message: `Request window of ${account} is full`, providerRetryAfterMs: waitMs }
      }
    }
    if (route.rpd > 0) daily.count(account)
    return undefined
  }

  /** A provider 429 despite the window: the whole account pauses for Retry-After. */
  const observeFailure = (route: Route, account: string, failure: LlmFailure | undefined): void => {
    if (failure === undefined || route.rpm === 0) return
    if (failure.code === 'RATE_LIMIT' || failure.status === 429) {
      windowOf(route, account).block(failure.providerRetryAfterMs ?? 15_000)
    }
  }

  const resolveKey = async (ref: string): Promise<string | undefined> => {
    const credentials = ctx.get('credentials')
    if (credentials === undefined) return process.env[ref]
    return (await credentials.resolve(credentialRef(ref)))?.value
  }

  /** Pull one chunk with the chosen key visible to `llm-pi-ai/api-key`. */
  const pull = (
    iterator: AsyncIterator<StreamChunk>,
    key: KeyChoice | undefined,
  ): Promise<IteratorResult<StreamChunk>> => key === undefined ? iterator.next() : choice.run(key, () => iterator.next())

  ctx.on('llm-pi-ai/api-key', (request) => {
    const chosen = choice.getStore()
    return chosen !== undefined && chosen.provider === request.provider ? chosen.key : undefined
  })

  async function * single(route: Route, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
    const account = accountOf(route, undefined)
    const refused = await admit(route, account, isAuxiliary(options), true, options.signal)
    if (refused !== undefined) {
      yield failureFinish(refused)
      return
    }
    for await (const chunk of next()) {
      observeFailure(route, account, errorOf(chunk))
      yield chunk
    }
  }

  async function * rotating(route: Route, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
    const side = isAuxiliary(options)
    const rotation = rotationOf(options.provider)
    const count = route.keys.length
    const order = rotation.order(count, index => windowOf(route, accountOf(route, index)).freeNow())
    let lastFailure: LlmFailure | undefined
    let firstDispatch = true
    for (const [position, index] of order.entries()) {
      const last = position === order.length - 1
      const account = accountOf(route, index)
      const refused = await admit(route, account, side, last, options.signal)
      if (refused !== undefined) {
        lastFailure = refused
        rotation.setAside(index, count, refused.providerRetryAfterMs ?? 60_000, refused.message)
        continue
      }
      const ref = route.keys[index]
      if (ref === undefined) continue
      const value = await resolveKey(ref)
      if (value === undefined || value.trim().length === 0) {
        lastFailure = { code: 'MISSING_CREDENTIAL', message: `Key ${index + 1} of ${options.provider} (${ref}) is not set` }
        rotation.setAside(index, count, 3_600_000, lastFailure.message)
        continue
      }
      const key: KeyChoice = { provider: options.provider, key: value }
      // A waterfall `next()` runs once per request, so each further key dispatches a nested request that
      // this listener recognizes and passes through without taking another slot.
      let source: AsyncIterable<StreamChunk>
      if (firstDispatch) {
        firstDispatch = false
        source = next()
      } else {
        const nested: GenerateOptions = { ...options }
        passThrough.add(nested)
        source = ctx.llm.stream(nested)
      }
      const iterator = source[Symbol.asyncIterator]()
      // Hold chunks until the response commits, so a spent key can still move to the next one.
      const held: StreamChunk[] = []
      let committed = false
      let movedOn = false
      try {
        for (;;) {
          const step = await pull(iterator, key)
          if (step.done) break
          const chunk = step.value
          const failure = errorOf(chunk)
          observeFailure(route, account, failure)
          if (!committed && failure !== undefined && !last) {
            const asideMs = asideFor(failure, now())
            if (asideMs !== undefined) {
              rotation.setAside(index, count, asideMs, `${failure.status ?? failure.code}: ${failure.message}`)
              lastFailure = failure
              movedOn = true
              break
            }
          }
          if (!committed && commits(chunk)) {
            committed = true
            if (failure === undefined) rotation.succeeded(index)
            else {
              const asideMs = asideFor(failure, now())
              if (asideMs !== undefined) rotation.setAside(index, count, asideMs, `${failure.status ?? failure.code}: ${failure.message}`)
            }
            yield * held
            held.length = 0
          }
          if (committed) yield chunk
          else held.push(chunk)
        }
      } finally {
        if (movedOn) await iterator.return?.()
      }
      if (movedOn) continue
      yield * held
      return
    }
    yield failureFinish(lastFailure ?? { code: 'RATE_LIMIT', message: `Every key of ${options.provider} is set aside` })
  }

  ctx.on('llm/stream', (options, next) => {
    const route = routes.get(options.provider)
    if (route === undefined || passThrough.has(options)) return next()
    return route.keys.length >= 2 ? rotating(route, options, next) : single(route, options, next)
  })

  const status = (provider: string): RouteStatus | undefined => {
    const route = routes.get(provider)
    if (route === undefined) return undefined
    const indices = route.keys.length >= 2 ? route.keys.map((_, index) => index) : [undefined]
    const accounts = indices.map((index) => {
      const account = accountOf(route, index)
      return { account, ...windowOf(route, account).status(), dailyUsed: daily.used(account), dailyCap: route.rpd }
    })
    if (route.keys.length < 2) return { provider, accounts }
    const rotation = rotationOf(provider)
    const at = now()
    return {
      provider,
      accounts,
      currentKey: rotation.currentIndex(route.keys.length),
      asideKeys: [...rotation.asideKeys()].map(([index, entry]) => ({ index, remainingMs: Math.max(entry.until - at, 0), why: entry.why })),
    }
  }
  ctx.provide('studioLlmLimits', { status } satisfies StudioLlmLimits)
}
