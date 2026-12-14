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
  it('信令绑定已存在的观看连接、来源和认证，不能重复使用、串用或重复计数', () => {
    const access = instance()
    const input = { mode: 'view', clientId: 'viewer-window', purpose: 'signaling' } as const
    const mediaTicket = () => access.issue(observer, input, origin).ticket
    const invalid = 'BROWSER_STREAM_TICKET_INVALID'
    expect(mediaTicket).toThrow(invalid)
    const view = access.connect(viewTicket(access).ticket, origin, vi.fn())
    expect(() => access.issue(operator, input, origin)).toThrow(invalid)
    expect(() => access.issue(observer, input, 'https://other.example')).toThrow(invalid)
    expect(() => access.connect(mediaTicket(), origin, vi.fn())).toThrow(invalid)
    expect(() => access.connectSignaling(viewTicket(access).ticket, origin, vi.fn())).toThrow(invalid)
    const ticket = mediaTicket()
    const close = vi.fn()
    const handle = access.connectSignaling(ticket, origin, close)
    expect(handle.mode).toBe('view')
    expect(access.viewerCount).toBe(1)
    expect(() => access.connectSignaling(ticket, origin, close)).toThrow(invalid)
    expect(() => access.connectSignaling(mediaTicket(), origin, close)).toThrow('BROWSER_BUSY')
    handle.release()
    const second = vi.fn()
    access.connectSignaling(mediaTicket(), origin, second)
    handle.release()
    const stale = mediaTicket()
    access.disconnect(view.id)
    expect(second).toHaveBeenCalledOnce()
    expect(close).not.toHaveBeenCalled()
    access.connect(viewTicket(access).ticket, origin, vi.fn())
    expect(() => access.connectSignaling(stale, origin, close)).toThrow(invalid)
  })

  it('抢占和退出登录时只回收对应的媒体，禁止无活跃页时复用旧票据', async () => {
    const access = instance()
    const { leaseEpoch } = await access.takeover(operator, { clientId: 'operator-window' })
    access.connect(controlTicket(access, leaseEpoch).ticket, origin, vi.fn())
    const controlMedia = vi.fn()
    const request = { mode: 'view', purpose: 'signaling' } as const
    const viewerMedia = vi.fn()
    const ticket = access.issue(operator, { ...request, clientId: 'operator-window' }, origin)
    expect(access.connectSignaling(ticket.ticket, origin, controlMedia).mode).toBe('control')
    access.connect(viewTicket(access).ticket, origin, vi.fn())
    const view = () => access.issue(observer, { ...request, clientId: 'viewer-window' }, origin).ticket
    expect(access.connectSignaling(view(), origin, viewerMedia).mode).toBe('view')
    await access.takeover(operator, { clientId: 'next-tab', force: true })
    expect(controlMedia).toHaveBeenCalledOnce()
    expect(viewerMedia).not.toHaveBeenCalled()
    const pending = view()
    access.suspendMedia()
    expect(viewerMedia).toHaveBeenCalledOnce()
    expect(() => access.connectSignaling(pending, origin, vi.fn())).toThrow('BROWSER_STREAM_TICKET_INVALID')
    access.connectSignaling(view(), origin, viewerMedia)
    access.disconnectAuthentication(observer.authenticationId)
    expect(viewerMedia).toHaveBeenCalledTimes(2)
    expect(access.viewerCount).toBe(0)
  })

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

  it('reserves one authorized slot for a dialog response while a normal input awaits Chrome', async () => {
    const access = instance()
    const { leaseEpoch } = await access.takeover(operator, { clientId: 'operator-window' })
    const first = access.connect(controlTicket(access, leaseEpoch).ticket, origin, vi.fn())
    const view = access.connect(viewTicket(access).ticket, origin, vi.fn())
    let closeDialog!: () => void
    const blocked = new Promise<void>(resolve => { closeDialog = resolve })
    const click = access.dispatch(first.id, () => blocked)
    await Promise.resolve()
    access.disconnect(first.id)
    const next = access.connect(controlTicket(access, leaseEpoch).ticket, origin, vi.fn())
    const reply = vi.fn(async () => { closeDialog() })
    await expect(access.respondToDialog(first.id, reply)).rejects.toMatchObject({ code: 'BROWSER_TAKEOVER_REQUIRED' })
    await expect(access.respondToDialog(view.id, reply)).rejects.toMatchObject({ code: 'BROWSER_TAKEOVER_REQUIRED' })
    expect(reply).not.toHaveBeenCalled()
    const response = access.respondToDialog(next.id, reply)
    const duplicate = vi.fn(async () => undefined)
    await expect(access.respondToDialog(next.id, duplicate)).rejects.toMatchObject({ code: 'BROWSER_BUSY' })
    await Promise.all([click, response])
    expect(reply).toHaveBeenCalledOnce()
    expect(duplicate).not.toHaveBeenCalled()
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
