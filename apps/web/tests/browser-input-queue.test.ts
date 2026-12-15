import type { BrowserControlInput } from '@keiko/protocol/gateway'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBrowserInputQueue } from '../src/features/managed-browser/browser-input-queue.js'

const copy: BrowserControlInput = { pageEpoch: 1, action: { kind: 'copy' } }

function wheel(deltaY: number, modifiers = 0): BrowserControlInput {
  return { pageEpoch: 1, action: { kind: 'wheel', x: 5, y: 10, deltaX: 0, deltaY, modifiers } }
}

function pointer(phase: 'down' | 'move' | 'up', x: number): BrowserControlInput {
  return { pageEpoch: 1, action: { kind: 'pointer', phase, x, y: 5, buttons: phase === 'up' ? 0 : 1, modifiers: 0 } }
}

function fixture() {
  const sent: BrowserControlInput[] = []
  const frames = {
    open: true, inputBackpressured: true, close: vi.fn(),
    send: vi.fn((input: BrowserControlInput) => { sent.push(input); return true }),
  }
  const current = vi.fn((epoch: number) => epoch === 1)
  const failure = vi.fn()
  const queue = createBrowserInputQueue(frames, current, failure)
  return { frames, current, failure, sent, queue }
}

describe('托管浏览器控制连接的短时输入积压', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('畅通时直接发送，积压时只合并相邻同修饰键滚轮，后到的离散事件不插队', () => {
    const { frames, sent, queue } = fixture()
    frames.inputBackpressured = false
    expect(queue.send(copy)).toBe(true)
    expect(sent).toEqual([copy])
    frames.inputBackpressured = true
    queue.send(wheel(4))
    queue.send(wheel(9))
    queue.send(wheel(-2, 2))
    vi.advanceTimersByTime(8)
    frames.inputBackpressured = false
    queue.send(copy)
    queue.send(wheel(3, 2))
    expect(sent).toEqual([copy])
    vi.advanceTimersByTime(8)
    expect(sent).toEqual([copy, wheel(13), wheel(-2, 2), copy, wheel(3, 2)])
    vi.advanceTimersByTime(200)
    expect(frames.send).toHaveBeenCalledTimes(5)
  })

  it('连续拖动保留最后坐标并有序松键，中途再次拥塞不重复已经发出的按下', () => {
    const { frames, sent, queue } = fixture()
    queue.send(pointer('down', 1))
    for (let x = 2; x <= 40; x++) expect(queue.send(pointer('move', x))).toBe(true)
    expect(queue.send(pointer('up', 40))).toBe(true)
    frames.inputBackpressured = false
    frames.send.mockImplementationOnce(input => {
      sent.push(input)
      frames.inputBackpressured = true
      return true
    })
    vi.advanceTimersByTime(8)
    expect(sent).toEqual([pointer('down', 1)])
    frames.inputBackpressured = false
    vi.advanceTimersByTime(8)
    expect(sent.filter(item => item.action.kind === 'pointer' && item.action.phase === 'down')).toHaveLength(1)
    expect(sent.slice(-2)).toEqual([pointer('move', 40), pointer('up', 40)])
  })

  it('视口代际改变、失去租约、断线和显式取消均不重放旧操作', () => {
    const { frames, current, sent, queue, failure } = fixture()
    queue.send(copy)
    current.mockImplementation(epoch => epoch === 2)
    const next = { ...copy, pageEpoch: 2 }
    frames.inputBackpressured = false
    expect(queue.send(next)).toBe(true)
    frames.inputBackpressured = true
    queue.send(next)
    current.mockReturnValue(false)
    vi.advanceTimersByTime(8)
    current.mockReturnValue(true)
    queue.send(next)
    frames.open = false
    vi.advanceTimersByTime(8)
    frames.open = true
    queue.send(next)
    queue.cancel()
    frames.inputBackpressured = false
    vi.advanceTimersByTime(200)
    expect(sent).toEqual([next])
    expect(failure).not.toHaveBeenCalled()
  })

  it('合并位移不顺延首项的 160 ms 期限，超时后仅报错断开一次', () => {
    const { frames, failure, queue } = fixture()
    queue.send(wheel(1))
    vi.advanceTimersByTime(159)
    expect(queue.send(wheel(2))).toBe(true)
    expect(frames.close).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(queue.send(copy)).toBe(false)
    vi.advanceTimersByTime(200)
    expect(failure).toHaveBeenCalledOnce()
    expect(frames.close).toHaveBeenCalledOnce()
    expect(frames.send).not.toHaveBeenCalled()
  })

  it('离散事件溢出或写入失败时停止投递，不继续执行残余操作', () => {
    const full = fixture()
    for (let i = 0; i < 16; i++) expect(full.queue.send(copy)).toBe(true)
    expect(full.queue.send(copy)).toBe(false)
    expect(full.frames.close).toHaveBeenCalledOnce()
    const rejected = fixture()
    rejected.queue.send(copy)
    rejected.queue.send(wheel(3))
    rejected.frames.send.mockReturnValueOnce(false)
    rejected.frames.inputBackpressured = false
    vi.advanceTimersByTime(200)
    expect(full.frames.send).not.toHaveBeenCalled()
    expect(rejected.frames.send).toHaveBeenCalledOnce()
    expect(rejected.frames.close).toHaveBeenCalledOnce()
    expect(rejected.failure).toHaveBeenCalledOnce()
  })
})
