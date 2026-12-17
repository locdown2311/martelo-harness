import { describe, expect, it } from 'vitest'
import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import { DailyCounter, untilMidnightUtcMs, utcDate } from '../src/daily.ts'
import { asideFor, KeyRotation, MIN_ASIDE_MS, REJECTED_KEY_ASIDE_MS } from '../src/rotation.ts'

const failure = (code: string, message = '', extra: Partial<LlmFailure> = {}): LlmFailure => ({ code, message, ...extra })

describe('asideFor', () => {
  const now = Date.UTC(2026, 11, 17, 12, 0, 0)
  const midnight = untilMidnightUtcMs(now)

  it('sets a rate-limited key aside for Retry-After', () => {
    expect(asideFor(failure('RATE_LIMIT', 'Too many requests', { providerRetryAfterMs: 20_000 }), now)).toBe(20_000)
    expect(asideFor(failure('RATE_LIMIT', 'Too many requests'), now)).toBe(60_000)
    expect(asideFor(failure('RATE_LIMIT', 'slow down', { providerRetryAfterMs: 1 }), now)).toBe(MIN_ASIDE_MS)
  })

  it('sets daily limits, quota and credit aside until midnight UTC', () => {
    expect(asideFor(failure('RATE_LIMIT', 'Daily request limit reached'), now)).toBe(midnight)
    expect(asideFor(failure('QUOTA', 'insufficient_quota'), now)).toBe(midnight)
    expect(asideFor(failure('UNKNOWN', 'payment required', { status: 402 }), now)).toBe(midnight)
    expect(asideFor(failure('AUTH', 'credit balance is too low', { status: 403 }), now)).toBe(midnight)
  })

  it('sets a rejected key aside for an hour', () => {
    expect(asideFor(failure('AUTH', 'invalid api key', { status: 401 }), now)).toBe(REJECTED_KEY_ASIDE_MS)
  })

  it('leaves failures that are not about the key alone', () => {
    expect(asideFor(failure('INVALID_REQUEST', 'bad tool schema', { status: 400 }), now)).toBeUndefined()
    expect(asideFor(failure('SERVER', 'upstream down', { status: 503 }), now)).toBeUndefined()
    expect(asideFor(failure('TRANSPORT', 'socket hang up'), now)).toBeUndefined()
  })
})

describe('KeyRotation', () => {
  it('keeps the current key while it works, then moves past a spent key', () => {
    let t = 0
    const r = new KeyRotation(() => t)
    expect(r.order(3)).toEqual([0, 1, 2])
    r.succeeded(1)
    expect(r.order(3)).toEqual([1, 2, 0])
    r.setAside(1, 3, 20_000, '429')
    expect(r.order(3)).toEqual([2, 0, 1])
    t = 21_000
    expect(r.order(3)).toEqual([2, 0, 1])
    expect(r.asideKeys().size).toBe(0)
  })

  it('tries the key with the most free slots first', () => {
    const r = new KeyRotation(() => 0)
    const free = [2, 30, 30]
    expect(r.order(3, i => free[i])).toEqual([1, 2, 0])
  })

  it('tries only the key returning soonest when all are aside', () => {
    const r = new KeyRotation(() => 0)
    r.setAside(0, 3, 50_000, 'a')
    r.setAside(1, 3, 10_000, 'b')
    r.setAside(2, 3, 30_000, 'c')
    expect(r.order(3)).toEqual([1])
  })
})

describe('DailyCounter', () => {
  it('counts per account and rolls over at midnight UTC', () => {
    let t = Date.UTC(2026, 11, 17, 23, 59, 0)
    const saved: unknown[] = []
    const c = new DailyCounter(() => t, undefined, s => saved.push(s))
    c.count('nim|a')
    c.count('nim|a')
    expect(c.used('nim|a')).toBe(2)
    expect(saved).toHaveLength(2)
    t += 120_000
    expect(c.used('nim|a')).toBe(0)
    expect(c.state().date).toBe('2026-12-18')
  })

  it('restores today’s counts and drops a stale day', () => {
    const t = Date.UTC(2026, 11, 17, 8)
    expect(new DailyCounter(() => t, { date: utcDate(t), counts: { a: 7 } }).used('a')).toBe(7)
    expect(new DailyCounter(() => t, { date: '2026-12-16', counts: { a: 7 } }).used('a')).toBe(0)
  })
})
