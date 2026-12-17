/**
 * API key rotation for one provider route, ported from the Llama Studio
 * `remote.rs` rotation. The current key stays in use while it works, because
 * provider prompt caches are per key. A key that runs out is set aside for as
 * long as the failure implies, and the next key is tried at once.
 * @module
 */

import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import { untilMidnightUtcMs } from './daily.ts'

/** Shortest time a refused key stays aside. */
export const MIN_ASIDE_MS = 5_000
/** Time a key stays aside after a 429 without `Retry-After`. */
export const DEFAULT_RATE_LIMIT_ASIDE_MS = 60_000
/** Time a rejected (revoked, wrong) key stays aside. */
export const REJECTED_KEY_ASIDE_MS = 3_600_000

const DAILY_WORDS = ['day', 'daily', 'quota', 'credit', 'balance']
const QUOTA_WORDS = ['quota', 'exceeded', 'insufficient', 'credit', 'balance', 'daily', 'per day', 'billing', 'limit']

/** A key set aside, with the reason shown to the person. */
export interface AsideKey {
  readonly until: number
  readonly why: string
}

/**
 * Decide whether a failure means the key ran out, and for how long to set it aside.
 * Failures that are not about the key (invalid request, server down) return
 * `undefined`, so the request fails as it is instead of trying another key.
 * @param failure - the terminal failure of one attempt.
 * @param now - epoch milliseconds.
 * @returns milliseconds to set the key aside, or `undefined`.
 */
export function asideFor(failure: LlmFailure, now: number): number | undefined {
  const text = failure.message.toLowerCase()
  const has = (words: readonly string[]): boolean => words.some(word => text.includes(word))
  const status = failure.status
  if (failure.code === 'QUOTA' || failure.code === 'ACCOUNT_QUOTA' || status === 402) return untilMidnightUtcMs(now)
  if (failure.code === 'RATE_LIMIT' || status === 429) {
    if (has(DAILY_WORDS)) return untilMidnightUtcMs(now)
    return Math.max(failure.providerRetryAfterMs ?? DEFAULT_RATE_LIMIT_ASIDE_MS, MIN_ASIDE_MS)
  }
  if (failure.code === 'AUTH' || failure.code === 'INVALID_CREDENTIAL' || status === 401 || status === 403) {
    return has(QUOTA_WORDS) ? untilMidnightUtcMs(now) : REJECTED_KEY_ASIDE_MS
  }
  return undefined
}

/** Rotation state of one route. Keys are addressed by index into the route's configured list. */
export class KeyRotation {
  private current = 0
  private readonly aside = new Map<number, AsideKey>()

  /** @param now - clock in epoch milliseconds. */
  constructor(private readonly now: () => number) {}

  private prune(): void {
    const now = this.now()
    for (const [index, entry] of this.aside) {
      if (entry.until <= now) this.aside.delete(index)
    }
  }

  /**
   * Order in which to try the keys: free keys first, the one with the most
   * free slots leading (ties keep rotation order from the current key), so
   * requests spread over accounts instead of filling one before moving on.
   * Keys set aside come last, the one returning soonest first; when every key
   * is aside only that one is tried, because the others would fail the same way.
   * @param count - number of configured keys.
   * @param free - free slots per key index; `undefined` counts as zero.
   * @returns key indices in trial order.
   */
  order(count: number, free: (index: number) => number | undefined = () => undefined): number[] {
    this.prune()
    if (count === 0) return []
    const start = this.current % count
    const live: { index: number; position: number }[] = []
    const out: number[] = []
    for (let step = 0; step < count; step++) {
      const index = (start + step) % count
      if (this.aside.has(index)) out.push(index)
      else live.push({ index, position: step })
    }
    live.sort((a, b) => (free(b.index) ?? 0) - (free(a.index) ?? 0) || a.position - b.position)
    out.sort((a, b) => (this.aside.get(a)?.until ?? 0) - (this.aside.get(b)?.until ?? 0))
    if (live.length === 0) out.length = Math.min(out.length, 1)
    return [...live.map(entry => entry.index), ...out]
  }

  /**
   * A key answered: it becomes the current key.
   * @param index - key index.
   */
  succeeded(index: number): void {
    this.current = index
  }

  /**
   * A key ran out: set it aside and move the current key past it.
   * @param index - key index.
   * @param count - number of configured keys.
   * @param ms - how long to set it aside.
   * @param why - reason shown to the person.
   */
  setAside(index: number, count: number, ms: number, why: string): void {
    this.aside.set(index, { until: this.now() + Math.max(ms, MIN_ASIDE_MS), why: why.slice(0, 200) })
    this.current = (index + 1) % Math.max(count, 1)
  }

  /**
   * Keys aside now, for status displays.
   * @returns key index to remaining time and reason.
   */
  asideKeys(): ReadonlyMap<number, AsideKey> {
    this.prune()
    return new Map(this.aside)
  }

  /**
   * The current key index modulo the key count.
   * @param count - number of configured keys.
   * @returns the key that would be tried first without free-slot information.
   */
  currentIndex(count: number): number {
    return count === 0 ? 0 : this.order(count)[0] ?? 0
  }
}
