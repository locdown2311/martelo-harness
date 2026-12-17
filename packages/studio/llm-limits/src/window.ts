/**
 * Sliding one-minute request window for one provider account, ported from the
 * Llama Studio `nim.rs` queue. A request takes a slot before it is sent; with
 * no slot it waits for the oldest request to leave the window instead of
 * reaching the provider's 429. Conversation requests can use reserved slots
 * that auxiliary requests (subagents, summaries, judges) leave free.
 * @module
 */

/** Length of the rolling window, matching per-minute provider limits. */
export const WINDOW_MS = 60_000

/** The reserve applies only while a conversation request used this account within this period. */
export const MAIN_RECENT_MS = 300_000

/** Shortest pause applied after a provider 429 for the whole account. */
export const BLOCK_MIN_MS = 2_000
/** Longest pause applied after a provider 429 for the whole account. */
export const BLOCK_MAX_MS = 60_000

/**
 * Slots used out of a provider per-minute limit: 5% headroom, at least one
 * from ten upward, for clock skew with the provider.
 * @param max - the provider's requests-per-minute limit.
 * @returns the number of slots the window hands out.
 */
export function budgetOf(max: number): number {
  return max >= 10 ? max - Math.max(Math.floor(max / 20), 1) : Math.max(max, 1)
}

/**
 * Slots kept for conversation requests: a quarter of the budget, none for very low limits.
 * @param budget - the result of {@link budgetOf}.
 * @returns slots auxiliary requests cannot take while a conversation is active.
 */
export function reserveOf(budget: number): number {
  return budget >= 4 ? Math.ceil(budget / 4) : 0
}

/** Snapshot for status displays. */
export interface WindowStatus {
  /** Requests inside the current window. */
  readonly used: number
  /** Milliseconds until a conversation request could take a slot; zero when one is free. */
  readonly waitMs: number
  /** Requests currently queued in {@link RequestWindow.acquire}. */
  readonly waiting: number
  /** Free slots for a conversation request now. */
  readonly free: number
  /** Milliseconds until the oldest request leaves the window; zero when the window is empty. */
  readonly nextMs: number
  /** Slots handed out per window; zero means no per-minute limit. */
  readonly budget: number
  /** Slots reserved for conversation requests. */
  readonly reserve: number
}

/** Result of {@link RequestWindow.acquire}. */
export type AcquireResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly waitMs: number }

/** Options for {@link RequestWindow.acquire}. */
export interface AcquireOptions {
  /** Longest total wait; a longer wait returns `{ ok: false }` immediately. */
  readonly maxWaitMs: number
  /** Cancels the wait; the call then returns `{ ok: false }` with the remaining wait. */
  readonly signal?: AbortSignal
}

/** Clock and sleep, replaceable in tests. */
export interface WindowTiming {
  readonly now: () => number
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
}

const realTiming: WindowTiming = {
  now: () => Date.now(),
  sleep: (ms, signal) => new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  }),
}

/** One account's per-minute window. Synchronous state; only {@link acquire} awaits. */
export class RequestWindow {
  private hits: number[] = []
  private blockedUntil: number | undefined
  private lastMain: number | undefined
  private budget = 0
  private reserve = 0
  private waiting = 0

  /**
   * @param rpm - requests per minute; zero disables the per-minute limit.
   * @param timing - clock and sleep; defaults to real time.
   */
  constructor(rpm: number, private readonly timing: WindowTiming = realTiming) {
    this.setRpm(rpm)
  }

  /**
   * Change the limit; requests already inside the window keep counting.
   * @param rpm - requests per minute; zero disables the per-minute limit.
   */
  setRpm(rpm: number): void {
    this.budget = rpm <= 0 ? 0 : budgetOf(rpm)
    this.reserve = reserveOf(this.budget)
  }

  private prune(now: number): void {
    this.hits = this.hits.filter(t => now - t < WINDOW_MS)
    if (this.blockedUntil !== undefined && this.blockedUntil <= now) this.blockedUntil = undefined
  }

  private cap(side: boolean, now: number): number {
    if (this.budget === 0) return Number.POSITIVE_INFINITY
    const mainActive = this.lastMain !== undefined && now - this.lastMain < MAIN_RECENT_MS
    return side && mainActive ? this.budget - this.reserve : this.budget
  }

  private waitFor(cap: number, now: number): number {
    const block = this.blockedUntil === undefined ? 0 : Math.max(this.blockedUntil - now, 0)
    let full = 0
    if (cap > 0 && Number.isFinite(cap) && this.hits.length >= cap) {
      // The (len - cap + 1)-th oldest request has to leave the window.
      const oldest = this.hits[this.hits.length - cap] ?? now
      full = Math.max(WINDOW_MS - (now - oldest), 0)
    }
    return Math.max(block, full)
  }

  /**
   * Take a slot at `now` if one is free.
   * @param side - true for auxiliary requests, which leave the reserve free.
   * @param now - the instant of the attempt.
   * @returns zero when the slot was taken, otherwise milliseconds to wait.
   */
  tryTake(side: boolean, now: number = this.timing.now()): number {
    this.prune(now)
    const wait = this.waitFor(this.cap(side, now), now)
    if (wait > 0) return wait
    this.hits.push(now)
    if (!side) this.lastMain = now
    return 0
  }

  /**
   * Wait for a slot, at most `maxWaitMs` in total.
   * @param side - true for auxiliary requests.
   * @param options - wait bound and cancellation.
   * @returns `{ ok: true }` once a slot is taken, or the wait that would remain.
   */
  async acquire(side: boolean, options: AcquireOptions): Promise<AcquireResult> {
    const start = this.timing.now()
    let queued = false
    try {
      for (;;) {
        const now = this.timing.now()
        const wait = this.tryTake(side, now)
        if (wait === 0) return { ok: true }
        if (now - start + wait > options.maxWaitMs || options.signal?.aborted) return { ok: false, waitMs: wait }
        if (!queued) {
          queued = true
          this.waiting++
        }
        // A little past the opening, so the loop does not wake before the slot frees.
        await this.timing.sleep(wait + 60, options.signal)
      }
    } finally {
      if (queued) this.waiting--
    }
  }

  /**
   * The provider answered 429 anyway (another program on the same key, clock skew): nobody sends for `ms`.
   * @param ms - requested pause, clamped to two to sixty seconds.
   */
  block(ms: number): void {
    const until = this.timing.now() + Math.min(Math.max(ms, BLOCK_MIN_MS), BLOCK_MAX_MS)
    if (this.blockedUntil === undefined || this.blockedUntil < until) this.blockedUntil = until
  }

  /**
   * Free slots for a conversation request now, or `undefined` without a per-minute limit.
   * @returns the free slot count.
   */
  freeNow(): number | undefined {
    return this.budget === 0 ? undefined : this.status().free
  }

  /**
   * Current counts for status displays.
   * @returns a detached snapshot.
   */
  status(): WindowStatus {
    const now = this.timing.now()
    this.prune(now)
    const used = this.hits.length
    const wait = this.waitFor(this.budget === 0 ? Number.POSITIVE_INFINITY : this.budget, now)
    const oldest = this.hits[0]
    return {
      used,
      waitMs: wait,
      waiting: this.waiting,
      free: wait === 0 && this.budget > 0 ? Math.max(this.budget - used, 0) : 0,
      nextMs: oldest === undefined ? 0 : Math.max(WINDOW_MS - (now - oldest), 0),
      budget: this.budget,
      reserve: this.reserve,
    }
  }
}
