import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeBrowserFrame } from '@keiko/protocol/gateway'
import { BrowserFrames } from '../src/infrastructure/browser/frames.js'

const jpeg = Uint8Array.of(0xff, 0xd8, 0x12, 0x34, 0xff, 0xd9)
const header = (sequence: number, pageEpoch = 1) => ({ pageEpoch, sequence, width: 1280, height: 800 })

function viewer() {
  const packets: Uint8Array[] = []
  return { bufferedAmount: 0, send: vi.fn((packet: Uint8Array) => { packets.push(packet) }), close: vi.fn(), packets }
}

const received = (sink: ReturnType<typeof viewer>) => sink.packets.map(packet => {
  const frame = decodeBrowserFrame(packet)!
  return [frame.pageEpoch, frame.sequence]
})

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }) })
afterEach(() => { vi.useRealTimers() })

describe('BrowserFrames', () => {
  it('sends the same encoded JPEG to both viewers and gives a newcomer one cached static frame', () => {
    const frames = new BrowserFrames()
    frames.setPage(1)
    const first = viewer()
    const second = viewer()
    frames.subscribe(first)
    frames.subscribe(second)
    expect(frames.publish(header(1), jpeg)).toBe(true)
    expect(second.packets[0]).toBe(first.packets[0])
    const third = viewer()
    frames.subscribe(third)
    expect(third.packets[0]).toBe(first.packets[0])
    vi.advanceTimersByTime(3000)
    expect(third.send).toHaveBeenCalledOnce()
    frames.close()
    expect(first.close).toHaveBeenCalledOnce()
    expect(second.close).toHaveBeenCalledOnce()
    expect(third.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('caps the frame rate and replaces intermediate unsent frames for each client', () => {
    const frames = new BrowserFrames()
    frames.setPage(1)
    const client = viewer()
    frames.subscribe(client)
    frames.publish(header(1), jpeg)
    for (let sequence = 2; sequence <= 12; sequence++) frames.publish(header(sequence), jpeg)
    vi.advanceTimersByTime(99)
    expect(received(client)).toEqual([[1, 1]])
    vi.advanceTimersByTime(1)
    expect(received(client)).toEqual([[1, 1], [1, 12]])
    frames.setControlling(true)
    frames.publish(header(13), jpeg)
    vi.advanceTimersByTime(50)
    expect(received(client)).toEqual([[1, 1], [1, 12], [1, 13]])
    frames.close()
  })

  it('does not resend old-generation cached frames after a tab switch or accept out-of-order frames', () => {
    const frames = new BrowserFrames()
    frames.setPage(1)
    const first = viewer()
    frames.subscribe(first)
    frames.publish(header(9), jpeg)
    expect(frames.publish(header(8), jpeg)).toBe(false)
    frames.publish(header(10), jpeg)
    frames.setPage(2)
    frames.setPage(1)
    expect(frames.publish(header(11), jpeg)).toBe(false)
    const newcomer = viewer()
    frames.subscribe(newcomer)
    vi.advanceTimersByTime(300)
    expect(received(first)).toEqual([[1, 9]])
    expect(newcomer.send).not.toHaveBeenCalled()
    expect(frames.publish(header(1, 2), Uint8Array.of(0))).toBe(false)
    expect(frames.publish(header(1, 2), jpeg)).toBe(true)
    expect(received(first)).toEqual([[1, 9], [2, 1]])
    expect(received(newcomer)).toEqual([[2, 1]])
    frames.close()
  })

  it('does not grow a slow stream buffer and drops it without blocking a healthy subscriber', () => {
    const frames = new BrowserFrames()
    frames.setPage(1)
    const fast = viewer()
    const slow = viewer()
    slow.send.mockImplementation(packet => { slow.packets.push(packet); slow.bufferedAmount += packet.length })
    frames.subscribe(fast)
    frames.subscribe(slow)
    for (let sequence = 1; sequence <= 20; sequence++) {
      frames.publish(header(sequence), jpeg)
      vi.advanceTimersByTime(100)
    }
    expect(fast.send).toHaveBeenCalledTimes(20)
    expect(slow.send).toHaveBeenCalledOnce()
    expect(slow.close).not.toHaveBeenCalled()
    slow.bufferedAmount = 0
    vi.advanceTimersByTime(50)
    expect(received(slow)).toEqual([[1, 1], [1, 20]])
    vi.advanceTimersByTime(3000)
    expect(slow.close).toHaveBeenCalledOnce()
    expect(fast.close).not.toHaveBeenCalled()
    frames.publish(header(21), jpeg)
    expect(received(fast).at(-1)).toEqual([1, 21])
    frames.close()
  })

  it('drops only the failing transport when a socket write throws', () => {
    const frames = new BrowserFrames()
    frames.setPage(1)
    const broken = viewer()
    broken.send.mockImplementation(() => { throw new Error('模拟 socket 关闭') })
    frames.subscribe(broken)
    const healthy = viewer()
    const unsubscribe = frames.subscribe(healthy)
    frames.publish(header(1), jpeg)
    expect(broken.close).toHaveBeenCalledOnce()
    expect(healthy.send).toHaveBeenCalledOnce()
    unsubscribe()
    frames.close()
    expect(healthy.close).not.toHaveBeenCalled()
    expect(frames.publish(header(2), jpeg)).toBe(false)
  })
})
