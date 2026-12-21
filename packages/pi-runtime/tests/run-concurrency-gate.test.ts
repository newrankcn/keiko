import { describe, expect, it, vi } from 'vitest'
import { RunConcurrencyGate } from '../src/run-concurrency-gate.js'

describe('RunConcurrencyGate', () => {
  it('enforces global and per-Agent limits synchronously', () => {
    const gate = new RunConcurrencyGate({ maxGlobal: 3, maxPerAgent: 2 })
    expect(gate.tryReserve('r1', 'a')).toBe(true)
    expect(gate.tryReserve('r2', 'a')).toBe(true)
    expect(gate.tryReserve('r3', 'a')).toBe(false)
    expect(gate.tryReserve('r4', 'b')).toBe(true)
    expect(gate.activeCount).toBe(3)
    expect(gate.tryReserve('r5', 'c')).toBe(false)
  })

  it('never over-reserves when callers compete in the same turn', () => {
    const gate = new RunConcurrencyGate({ maxGlobal: 8, maxPerAgent: 4 })
    const accepted = Array.from({ length: 32 }, (_, index) => gate.tryReserve(`reservation-${index}`, 'main'))
    expect(accepted.filter(Boolean)).toHaveLength(4)
    expect(gate.activeCount).toBe(4)
  })

  it('transfers a reservation without briefly releasing its slot', () => {
    const gate = new RunConcurrencyGate({ maxGlobal: 1, maxPerAgent: 1 })
    expect(gate.tryReserve('reservation', 'a', 'session-a')).toBe(true)
    gate.promoteReservation('reservation', 'run-a', 'session-a')
    expect(gate.activeCount).toBe(1)
    expect(gate.hasCapacity('b')).toBe(false)
    expect(gate.releaseReservation('reservation')).toBe(false)
    expect(gate.release('run-a')).toBe(true)
    expect(gate.activeCount).toBe(0)
  })

  it('serves direct waiters FIFO and skips a waiter blocked by its Agent limit', async () => {
    const gate = new RunConcurrencyGate({ maxGlobal: 2, maxPerAgent: 1 })
    expect(await gate.acquire('a1', 'a')).toBe(true)
    const blockedSameAgent = gate.acquire('a2', 'a')
    const otherAgent = gate.acquire('b1', 'b')
    expect(await otherAgent).toBe(true)
    expect(gate.activeCount).toBe(2)
    expect(gate.release('a1')).toBe(true)
    expect(await blockedSameAgent).toBe(true)
    expect(gate.activeCount).toBe(2)
  })

  it('lets an AbortSignal remove a queued waiter immediately', async () => {
    const gate = new RunConcurrencyGate({ maxGlobal: 1, maxPerAgent: 1 })
    expect(await gate.acquire('busy', 'a')).toBe(true)
    const controller = new AbortController()
    const waiting = gate.acquire('cancelled', 'b', controller.signal)
    controller.abort()
    expect(await waiting).toBe(false)
    expect(gate.activeCount).toBe(1)
    expect(gate.release('busy')).toBe(true)
    expect(gate.activeCount).toBe(0)
  })

  it('releases a slot during approval/question waits and reacquires fairly', async () => {
    const available = vi.fn()
    const gate = new RunConcurrencyGate({ maxGlobal: 1, maxPerAgent: 1, onCapacityAvailable: available })
    expect(await gate.acquire('run-a', 'a', undefined, 'session-a')).toBe(true)
    const runB = gate.acquire('run-b', 'b')
    expect(gate.pause('run-a')).toBe(true)
    expect(await runB).toBe(true)
    const runAResume = gate.unpause('run-a', 'a')
    expect(gate.activeCount).toBe(1)
    expect(gate.release('run-b')).toBe(true)
    expect(await runAResume).toBe(true)
    expect(available).toHaveBeenCalledWith({ agentId: 'a', sessionId: 'session-a' })
    expect(gate.activeCount).toBe(1)
  })
})
