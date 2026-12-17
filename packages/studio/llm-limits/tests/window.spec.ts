import { describe, expect, it } from 'vitest'
import { budgetOf, RequestWindow, reserveOf, WINDOW_MS, type WindowTiming } from '../src/window.ts'

/** Manual clock: `sleep` advances time instead of waiting. */
function manualTiming(start = 1_000_000): WindowTiming & { t: number } {
  const timing = {
    t: start,
    now: () => timing.t,
    sleep: (ms: number) => {
      timing.t += ms
      return Promise.resolve()
    },
  }
  return timing
}

// Ported from Llama Studio src/nim.rs tests (NIM: 40 rpm, budget 38, reserve 10).
describe('RequestWindow', () => {
  it('derives headroom and reserve from the limit', () => {
    expect([budgetOf(40), reserveOf(budgetOf(40))]).toEqual([38, 10])
    expect(budgetOf(20)).toBe(19)
    expect(budgetOf(5)).toBe(5)
    expect(reserveOf(3)).toBe(0)
    const timing = manualTiming()
    const w = new RequestWindow(5, timing)
    for (let i = 0; i < 5; i++) expect(w.tryTake(false, timing.t + i)).toBe(0)
    expect(w.tryTake(false, timing.t + 1000)).toBeGreaterThan(0)
  })

  it('never waits without a per-minute limit', () => {
    const timing = manualTiming()
    const w = new RequestWindow(0, timing)
    for (let i = 0; i < 500; i++) expect(w.tryTake(true, timing.t + i)).toBe(0)
  })

  it('lets the conversation use the whole budget', () => {
    const timing = manualTiming()
    const t0 = timing.t
    const w = new RequestWindow(40, timing)
    for (let i = 0; i < 38; i++) expect(w.tryTake(false, t0 + i)).toBe(0)
    const wait = w.tryTake(false, t0 + 1000)
    expect(wait).toBeGreaterThan(58_000)
    expect(wait).toBeLessThanOrEqual(WINDOW_MS)
    expect(w.tryTake(false, t0 + 61_000)).toBe(0)
  })

  it('stops auxiliary requests early and keeps slots for the conversation', () => {
    const timing = manualTiming()
    const t0 = timing.t
    const w = new RequestWindow(40, timing)
    expect(w.tryTake(false, t0)).toBe(0)
    for (let i = 1; i < 28; i++) expect(w.tryTake(true, t0 + i)).toBe(0)
    expect(w.tryTake(true, t0 + 1000)).toBeGreaterThan(0)
    for (let i = 0; i < 10; i++) expect(w.tryTake(false, t0 + 2000 + i)).toBe(0)
    expect(w.tryTake(false, t0 + 3000)).toBeGreaterThan(0)
  })

  it('gives auxiliary requests the whole budget when no conversation uses the account', () => {
    const timing = manualTiming()
    const t0 = timing.t
    const w = new RequestWindow(40, timing)
    for (let i = 0; i < 38; i++) expect(w.tryTake(true, t0 + i)).toBe(0)
    expect(w.tryTake(true, t0 + 1000)).toBeGreaterThan(0)
  })

  it('waits only until a slot opens, not the whole window', () => {
    const timing = manualTiming()
    const t0 = timing.t
    const w = new RequestWindow(40, timing)
    for (let i = 0; i < 38; i++) expect(w.tryTake(false, t0 + i * 1000)).toBe(0)
    expect(w.tryTake(false, t0 + 40_000)).toBe(20_000)
  })

  it('holds everyone after a provider 429', () => {
    const timing = manualTiming()
    const t0 = timing.t
    const w = new RequestWindow(40, timing)
    w.block(10_000)
    expect(w.tryTake(false, t0)).toBe(10_000)
    expect(w.tryTake(false, t0 + 11_000)).toBe(0)
  })

  it('clamps the 429 pause to two to sixty seconds', () => {
    const timing = manualTiming()
    const w = new RequestWindow(40, timing)
    w.block(1)
    expect(w.tryTake(false)).toBe(2_000)
    w.block(10 * 60_000)
    expect(w.tryTake(false)).toBe(60_000)
  })

  it('acquire waits for the slot within the bound', async () => {
    const timing = manualTiming()
    const t0 = timing.t
    const w = new RequestWindow(5, timing)
    for (let i = 0; i < 5; i++) w.tryTake(false)
    await expect(w.acquire(false, { maxWaitMs: 75_000 })).resolves.toEqual({ ok: true })
    expect(timing.t - t0).toBeGreaterThanOrEqual(WINDOW_MS)
    expect(w.status().waiting).toBe(0)
  })

  it('acquire refuses at once when the wait exceeds the bound', async () => {
    const timing = manualTiming()
    const t0 = timing.t
    const w = new RequestWindow(5, timing)
    for (let i = 0; i < 5; i++) w.tryTake(false)
    const result = await w.acquire(false, { maxWaitMs: 10_000 })
    expect(result.ok).toBe(false)
    expect(timing.t).toBe(t0)
  })

  it('reports status for the meter', () => {
    const timing = manualTiming()
    const w = new RequestWindow(40, timing)
    for (let i = 0; i < 3; i++) w.tryTake(false)
    expect(w.status()).toMatchObject({ used: 3, free: 35, budget: 38, reserve: 10, waitMs: 0 })
    expect(new RequestWindow(0, timing).freeNow()).toBeUndefined()
  })
})
