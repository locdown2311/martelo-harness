/**
 * Per-account daily request counter, ported from the Llama Studio `limits.rs`
 * day counter. Days roll over at midnight UTC, the reset time most providers use
 * for daily quotas. A daily limit refuses at once, because waiting hours is not useful.
 * @module
 */

/** Serializable counter state, persisted by the plugin between runs. */
export interface DailyState {
  /** UTC date of the counts, `YYYY-MM-DD`. */
  readonly date: string
  /** Requests counted per account key on that date. */
  readonly counts: Readonly<Record<string, number>>
}

/**
 * The UTC date of an instant.
 * @param now - epoch milliseconds.
 * @returns `YYYY-MM-DD`.
 */
export function utcDate(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

/**
 * Milliseconds until the next midnight UTC plus thirty seconds of margin.
 * @param now - epoch milliseconds.
 * @returns the delay until daily quotas reset.
 */
export function untilMidnightUtcMs(now: number): number {
  const day = 86_400_000
  return day - (now % day) + 30_000
}

/** Daily counts for every account. */
export class DailyCounter {
  private date: string
  private counts: Map<string, number>

  /**
   * @param now - clock in epoch milliseconds.
   * @param initial - state read back from storage; a stale date starts empty.
   * @param onChange - called after each count so the plugin can persist the state.
   */
  constructor(
    private readonly now: () => number,
    initial?: DailyState,
    private readonly onChange?: (state: DailyState) => void,
  ) {
    const today = utcDate(now())
    this.date = today
    this.counts = new Map(initial?.date === today ? Object.entries(initial.counts) : [])
  }

  private roll(): void {
    const today = utcDate(this.now())
    if (today !== this.date) {
      this.date = today
      this.counts.clear()
    }
  }

  /**
   * Requests counted today for one account.
   * @param account - account key.
   * @returns today's count.
   */
  used(account: string): number {
    this.roll()
    return this.counts.get(account) ?? 0
  }

  /**
   * Count one request for an account.
   * @param account - account key.
   */
  count(account: string): void {
    this.roll()
    this.counts.set(account, (this.counts.get(account) ?? 0) + 1)
    this.onChange?.(this.state())
  }

  /**
   * Serializable snapshot.
   * @returns the current state.
   */
  state(): DailyState {
    this.roll()
    return { date: this.date, counts: Object.fromEntries(this.counts) }
  }
}
