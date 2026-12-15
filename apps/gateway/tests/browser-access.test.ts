import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserAccess } from '../src/infrastructure/browser/access.js'
import type { BrowserAccessActor } from '../src/infrastructure/browser/access.js'

const origin = 'https://keiko.example'
const operator: BrowserAccessActor = { userId: 'one', label: '一号', authenticationId: 'session-one', permits: () => true }
const observer: BrowserAccessActor = { userId: 'two', label: '二号', authenticationId: 'session-two', permits: mode => mode === 'view' }

function instance() {
  const access = new BrowserAccess(vi.fn())
  access.activate()
  return access
}

function viewTicket(access: BrowserAccess) {
  return access.issue(observer, { purpose: 'stream', mode: 'view', clientId: 'viewer-window' }, origin)
}

function controlTicket(access: BrowserAccess, leaseEpoch: number, clientId = 'operator-window') {
  return access.issue(operator, { purpose: 'stream', mode: 'control', clientId, leaseEpoch }, origin)
}

afterEach(() => { vi.useRealTimers() })

describe('BrowserAccess', () => {
  it('consumes a ticket on first use only, including wrong Origin, and rejects other instances or generations', async () => {
    const access = instance()
    const first = viewTicket(access)
    expect(() => instance().connect(first.ticket, origin, vi.fn())).toThrow('BROWSER_STREAM_TICKET_INVALID')
    expect(() => access.connect(first.ticket, 'https://other.example', vi.fn())).toThrow('BROWSER_STREAM_TICKET_INVALID')
    expect(() => access.connect(first.ticket, origin, vi.fn())).toThrow('BROWSER_STREAM_TICKET_INVALID')
    const second = viewTicket(access)
    const close = vi.fn()
    expect(access.connect(second.ticket, origin, close).mode).toBe('view')
    expect(access.viewerCount).toBe(1)
    expect(() => access.connect(second.ticket, origin, vi.fn())).toThrow('BROWSER_STREAM_TICKET_INVALID')
    const third = viewTicket(access)
    await access.deactivate()
    expect(close).toHaveBeenCalledOnce()
    access.activate()
    expect(() => access.connect(third.ticket, origin, vi.fn())).toThrow('BROWSER_STREAM_TICKET_INVALID')
  })

  it('expires tickets and bounds the number of pending tickets', () => {
    vi.useFakeTimers()
    const access = instance()
    const first = viewTicket(access)
    for (let i = 1; i < 64; i++) viewTicket(access)
    expect(() => viewTicket(access)).toThrow('BROWSER_STREAM_LIMIT')
    vi.advanceTimersByTime(30_000)
    expect(() => access.connect(first.ticket, origin, vi.fn())).toThrow('BROWSER_STREAM_TICKET_INVALID')
    expect(viewTicket(access).mode).toBe('view')
  })

  it('rejects input from raw view connections and checks both read and operate permissions in the actor', async () => {
    const access = instance()
    const view = access.connect(viewTicket(access).ticket, origin, vi.fn())
    const dispatch = vi.fn(async () => undefined)
    await expect(access.dispatch(view.id, dispatch)).rejects.toMatchObject({ code: 'BROWSER_TAKEOVER_REQUIRED' })
    await expect(access.takeover(observer, { clientId: 'viewer-window' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(dispatch).not.toHaveBeenCalled()
    await access.deactivate()
  })

  it('binds the lease to the exact credential, client and sole live writer', async () => {
    const access = instance()
    const { leaseEpoch } = await access.takeover(operator, { clientId: 'operator-window' })
    await expect(access.takeover(operator, { clientId: 'operator-window' })).resolves.toEqual({ leaseEpoch })
    await expect(access.takeover(operator, { clientId: 'other-window' })).rejects.toMatchObject({ code: 'BROWSER_BUSY' })
    expect(() => controlTicket(access, leaseEpoch, 'other-window')).toThrow('BROWSER_TAKEOVER_REQUIRED')
    expect(() => access.release({ ...operator, authenticationId: 'other-session' }, { clientId: 'operator-window', leaseEpoch }))
      .toThrow('BROWSER_TAKEOVER_REQUIRED')
    const close = vi.fn()
    const control = access.connect(controlTicket(access, leaseEpoch).ticket, origin, close)
    expect(() => access.connect(controlTicket(access, leaseEpoch).ticket, origin, vi.fn())).toThrow('BROWSER_BUSY')
    await expect(access.dispatch(control.id, async () => 'ok')).resolves.toBe('ok')
    access.release(operator, { clientId: 'operator-window', leaseEpoch })
    expect(close).toHaveBeenCalledOnce()
    expect(access.owner).toMatchObject({ kind: 'idle', epoch: leaseEpoch + 1 })
    await expect(access.dispatch(control.id, async () => 'stale')).rejects.toMatchObject({ code: 'BROWSER_TAKEOVER_REQUIRED' })
  })

  it('grants a sole writer when two pages request normal takeover concurrently', async () => {
    const access = instance()
    const other: BrowserAccessActor = { ...observer, permits: () => true }
    const [first, second] = await Promise.allSettled([
      access.takeover(operator, { clientId: 'operator-window', force: false }),
      access.takeover(other, { clientId: 'other-window', force: false }),
    ])
    expect(first.status).toBe('fulfilled')
    expect(second).toMatchObject({ status: 'rejected', reason: { code: 'BROWSER_BUSY' } })
    if (first.status !== 'fulfilled') throw first.reason

    const leaseEpoch = first.value.leaseEpoch
    const writer = access.connect(controlTicket(access, leaseEpoch).ticket, origin, vi.fn())
    const viewer = access.connect(viewTicket(access).ticket, origin, vi.fn())
    expect(writer.mode).toBe('control')
    expect(viewer.mode).toBe('view')
    expect(access.owner).toMatchObject({ kind: 'user', epoch: leaseEpoch, userId: operator.userId })
    await access.deactivate()
  })

  it('drops undispatched input on force takeover and waits for the in-flight command', async () => {
    const access = instance()
    const { leaseEpoch } = await access.takeover(operator, { clientId: 'operator-window' })
    const staleTicket = controlTicket(access, leaseEpoch).ticket
    const close = vi.fn()
    const control = access.connect(controlTicket(access, leaseEpoch).ticket, origin, close)
    let complete!: () => void
    const inflight = new Promise<void>(resolve => { complete = resolve })
    const execute = vi.fn(() => inflight)
    const first = access.dispatch(control.id, execute)
    const skipped = vi.fn(async () => undefined)
    const queued = expect(access.dispatch(control.id, skipped)).rejects.toMatchObject({ code: 'BROWSER_TAKEOVER_REQUIRED' })
    await Promise.resolve()
    expect(execute).toHaveBeenCalledOnce()
    const next = vi.fn()
    const takeover = access.takeover(operator, { clientId: 'other-window', force: true }).then(next)
    expect(close).toHaveBeenCalledOnce()
    expect(access.owner.kind).toBe('idle')
    expect(next).not.toHaveBeenCalled()
    expect(() => access.connect(staleTicket, origin, vi.fn())).toThrow('BROWSER_STREAM_TICKET_INVALID')
    complete()
    await Promise.all([first, queued, takeover])
    expect(skipped).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith({ leaseEpoch: leaseEpoch + 2 })
    await access.deactivate()
  })

  it('revokes access and closes other streams even if a transport throws while closing', async () => {
    const access = instance()
    const { leaseEpoch } = await access.takeover(operator, { clientId: 'operator-window' })
    const brokenClose = vi.fn(() => { throw new Error('模拟连接关闭失败') })
    const writer = access.connect(controlTicket(access, leaseEpoch).ticket, origin, brokenClose)
    const viewerClose = vi.fn()
    access.connect(viewTicket(access).ticket, origin, viewerClose)

    await access.deactivate()
    expect(brokenClose).toHaveBeenCalledOnce()
    expect(viewerClose).toHaveBeenCalledOnce()
    expect(access.viewerCount).toBe(0)
    expect(access.owner.kind).toBe('idle')
    const dispatch = vi.fn(async () => undefined)
    await expect(access.dispatch(writer.id, dispatch)).rejects.toMatchObject({ code: 'BROWSER_TAKEOVER_REQUIRED' })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('allows reconnect only during the lease grace period and closes a writer when permissions expire', async () => {
    vi.useFakeTimers()
    const access = instance()
    let authorized = true
    const actor = { ...operator, permits: () => authorized }
    const { leaseEpoch } = await access.takeover(actor, { clientId: 'operator-window' })
    const first = access.connect(controlTicket(access, leaseEpoch).ticket, origin, vi.fn())
    access.disconnect(first.id)
    vi.advanceTimersByTime(9_999)
    const close = vi.fn()
    const ticket = access.issue(actor, { purpose: 'stream', clientId: 'operator-window', mode: 'control', leaseEpoch }, origin)
    const second = access.connect(ticket.ticket, origin, close)
    vi.advanceTimersByTime(10_000)
    expect(access.owner.kind).toBe('user')
    authorized = false
    await expect(access.dispatch(second.id, async () => 'revoked')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(close).toHaveBeenCalledOnce()
    expect(access.owner.kind).toBe('idle')
    const third = await access.takeover(operator, { clientId: 'later-window' })
    const later = access.connect(controlTicket(access, third.leaseEpoch, 'later-window').ticket, origin, vi.fn())
    access.disconnect(later.id)
    vi.advanceTimersByTime(10_000)
    expect(access.owner.kind).toBe('idle')
  })

  it('输入等待峰值以合并首项计时，仅当前写连接可读，采样不影响队列', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
    const access = instance()
    const { leaseEpoch } = await access.takeover(operator, { clientId: 'operator-window' })
    const { id } = access.connect(controlTicket(access, leaseEpoch).ticket, origin, vi.fn())
    const view = access.connect(viewTicket(access).ticket, origin, vi.fn())
    const blocker = Promise.withResolvers<void>()
    const first = access.dispatch(id, () => blocker.promise)
    await Promise.resolve()
    const wheel = (payload: number) => access.dispatchCoalesced<number>(id, {
      key: 'wheel:1:0', payload, merge: (a, b) => a + b, run: async () => undefined,
    })
    const second = wheel(10)
    vi.advanceTimersByTime(12)
    const third = wheel(20)
    expect(access.sampleInputDiagnostics(view.id)).toStrictEqual({ inputQueueMs: null })
    expect(access.sampleInputDiagnostics(id)).toEqual({ inputQueueMs: 12, writerCheckMs: 0 })
    vi.advanceTimersByTime(7)
    blocker.resolve()
    await Promise.all([first, second, third])
    expect(access.sampleInputDiagnostics(id)).toEqual({ inputQueueMs: 19, writerCheckMs: 0 })
    expect(access.sampleInputDiagnostics(id)).toEqual({ inputQueueMs: null, writerCheckMs: null })
    await access.deactivate()
  })

  it('写检查取入队和出队单次最大值，排队计时只包含出队复核，断开后不保留峰值', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
    const access = instance()
    let cost = 0
    const actor = { ...operator, permits: () => { vi.advanceTimersByTime(cost); return true } }
    const clientId = 'operator-window'
    const { leaseEpoch } = await access.takeover(actor, { clientId })
    const ticket = access.issue(actor, { purpose: 'stream', clientId, mode: 'control', leaseEpoch }, origin)
    const { id } = access.connect(ticket.ticket, origin, vi.fn())
    cost = 11
    const first = access.dispatch(id, async () => undefined)
    cost = 4
    await first
    expect(access.sampleInputDiagnostics(id)).toEqual({ inputQueueMs: 4, writerCheckMs: 11 })
    const second = access.dispatch(id, async () => undefined)
    cost = 7
    await second
    expect(access.sampleInputDiagnostics(id)).toEqual({ inputQueueMs: 7, writerCheckMs: 7 })
    access.disconnect(id)
    expect(access.sampleInputDiagnostics(id)).toStrictEqual({ inputQueueMs: null })
    await access.deactivate()
  })

  it('队列满时保留一个有序松键位置，仍拒绝额外输入', async () => {
    const access = instance()
    const { leaseEpoch } = await access.takeover(operator, { clientId: 'operator-window' })
    const { id } = access.connect(controlTicket(access, leaseEpoch).ticket, origin, vi.fn())
    const blocker = Promise.withResolvers<void>()
    const first = access.dispatch(id, () => blocker.promise)
    const trace: string[] = []
    const moves = Array.from({ length: 23 }, () => access.dispatch(id, async () => { trace.push('move') }))
    const release = access.dispatch(id, async () => { trace.push('up') }, 'pointer-up')
    await expect(access.dispatch(id, async () => {}, 'pointer-up')).rejects.toMatchObject({ code: 'BROWSER_BUSY' })
    expect(trace).toEqual([])
    blocker.resolve()
    await Promise.all([first, ...moves, release])
    expect(trace).toEqual([...Array(23).fill('move'), 'up'])
    await access.deactivate()
  })

  it('coalesces consecutive queued inputs and evicts droppable moves to protect discrete events when full', async () => {
    const access = instance()
    const { leaseEpoch } = await access.takeover(operator, { clientId: 'operator-window' })
    const ticket = controlTicket(access, leaseEpoch)
    expect(ticket.codec).toBe('h264')
    const control = access.connect(ticket.ticket, origin, vi.fn())

    const blocker = Promise.withResolvers<void>()
    const first = access.dispatch(control.id, () => blocker.promise)
    await Promise.resolve()

    const wheelResults: number[] = []
    const w1 = access.dispatchCoalesced(control.id, {
      key: 'wheel:1:0',
      droppable: false,
      payload: 10,
      merge: (prev, next) => prev + next,
      run: async total => { wheelResults.push(total) },
    })
    const w2 = access.dispatchCoalesced(control.id, {
      key: 'wheel:1:0',
      droppable: false,
      payload: 25,
      merge: (prev, next) => prev + next,
      run: async total => { wheelResults.push(total) },
    })

    // 填满剩余队列（其中混入一个可淘汰的 pointer move），验证高优离散事件能挤出 move 而不触发 BROWSER_BUSY。
    const moveResults: number[] = []
    const moved = access.dispatchCoalesced(control.id, {
      key: 'move:1:0:0',
      droppable: true,
      payload: 1,
      merge: (_prev, next) => next,
      run: async value => { moveResults.push(value) },
    })
    const fillers: Array<Promise<void>> = []
    for (let i = 0; i < 21; i++) {
      fillers.push(access.dispatch(control.id, async () => undefined))
    }
    const discreteUp = vi.fn(async () => 'up-ok')
    const upPromise = access.dispatch(control.id, discreteUp)

    blocker.resolve()
    await Promise.all([first, w1, w2, moved, ...fillers, expect(upPromise).resolves.toBe('up-ok')])
    expect(wheelResults).toEqual([35])
    expect(moveResults).toEqual([])
    expect(discreteUp).toHaveBeenCalledOnce()
    await access.deactivate()
  })
})
