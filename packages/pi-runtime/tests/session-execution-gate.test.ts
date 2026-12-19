import { describe, expect, it } from 'vitest'
import { SessionExecutionGate } from '../src/session-execution-gate.js'

describe('SessionExecutionGate', () => {
  it('holds ownership until physical release and transfers it FIFO', async () => {
    const gate = new SessionExecutionGate()
    const first = new AbortController()
    const second = new AbortController()
    expect(await gate.reserve('run-a', 'session-1', first.signal)).toBe(true)
    const waitingB = gate.reserve('run-b', 'session-1', second.signal)
    const waitingC = gate.reserve('run-c', 'session-1', new AbortController().signal)
    expect(gate.hasCapacity('session-1')).toBe(false)
    gate.release('run-a', 'session-1')
    expect(await waitingB).toBe(true)
    expect(gate.hasCapacity('session-1')).toBe(false)
    gate.release('run-b', 'session-1')
    expect(await waitingC).toBe(true)
    gate.release('run-c', 'session-1')
    expect(gate.hasCapacity('session-1')).toBe(true)
  })

  it('removes an aborted waiter without releasing the current owner', async () => {
    const gate = new SessionExecutionGate()
    expect(await gate.reserve('owner', 'session-1', new AbortController().signal)).toBe(true)
    const controller = new AbortController()
    const waiting = gate.reserve('cancelled', 'session-1', controller.signal)
    controller.abort()
    expect(await waiting).toBe(false)
    expect(gate.hasCapacity('session-1')).toBe(false)
    gate.release('owner', 'session-1')
    expect(gate.hasCapacity('session-1')).toBe(true)
  })
})
