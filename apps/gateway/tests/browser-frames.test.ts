import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeBrowserStreamFrame } from '@keiko/protocol/gateway'
import { BrowserFrames } from '../src/infrastructure/browser/frames.js'

const h264Key = Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x28, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88)
const h264Delta = Uint8Array.of(0x00, 0x00, 0x00, 0x01, 0x41, 0x9a)
const header = (sequence: number, pageEpoch = 1) => ({ pageEpoch, sequence, width: 1280, height: 800 })

function viewer() {
  const packets: Uint8Array[] = []
  return { bufferedAmount: 0, send: vi.fn((packet: Uint8Array) => { packets.push(packet) }), close: vi.fn(), packets }
}

const receivedVideo = (sink: { readonly packets: Uint8Array[] }) => sink.packets.map(packet => {
  const frame = decodeBrowserStreamFrame(packet)!
  return [frame.pageEpoch, frame.sequence, frame.keyFrame]
})

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }) })
afterEach(() => { vi.useRealTimers() })

describe('BrowserFrames', () => {
  it('shares one H.264 keyframe between viewers and closes all subscribers', () => {
    const frames = new BrowserFrames()
    frames.setPage(1)
    const first = viewer()
    const second = viewer()
    frames.subscribe(first)
    frames.subscribe(second)
    expect(frames.publishVideo(header(1), h264Key, true)).toBe(true)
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

  it('flushes immediately when sendAsync completes instead of waiting for a congestion poll timer', () => {
    const frames = new BrowserFrames()
    frames.setPage(1)
    const packets: Uint8Array[] = []
    const callbacks: Array<() => void> = []
    const asyncSink = {
      bufferedAmount: 0,
      send: vi.fn(),
      sendAsync: vi.fn((packet: Uint8Array, onDone: () => void) => {
        packets.push(packet)
        callbacks.push(onDone)
      }),
      close: vi.fn(),
    }
    frames.subscribe(asyncSink)
    frames.publishVideo(header(1), h264Key, true)
    for (let i = 2; i <= 4; i++) frames.publishVideo(header(i), h264Delta, false)
    expect(packets).toHaveLength(2)
    callbacks[0]!()
    callbacks[0]!()
    expect(packets).toHaveLength(3)
    expect(decodeBrowserStreamFrame(packets[2]!)?.sequence).toBe(3)
    frames.close()
    callbacks[1]!()
    expect(packets).toHaveLength(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not resend old-generation cached frames after a tab switch or accept out-of-order frames', () => {
    const frames = new BrowserFrames()
    frames.setPage(1)
    const first = viewer()
    frames.subscribe(first)
    frames.publishVideo(header(9), h264Key, true)
    expect(frames.publishVideo(header(8), h264Key, true)).toBe(false)
    frames.publishVideo(header(10), h264Delta, false)
    frames.setPage(2)
    frames.setPage(1)
    expect(frames.publishVideo(header(11), h264Key, true)).toBe(false)
    const newcomer = viewer()
    frames.subscribe(newcomer)
    vi.advanceTimersByTime(300)
    expect(receivedVideo(first)).toEqual([[1, 9, true], [1, 10, false]])
    expect(newcomer.send).not.toHaveBeenCalled()
    expect(frames.publishVideo(header(1, 2), new Uint8Array(), true)).toBe(false)
    expect(frames.publishVideo(header(1, 2), h264Key, true)).toBe(true)
    expect(receivedVideo(first).at(-1)).toEqual([2, 1, true])
    expect(receivedVideo(newcomer)).toEqual([[2, 1, true]])
    frames.close()
  })

  it('does not grow a slow stream buffer and drops it without blocking a healthy subscriber', () => {
    const frames = new BrowserFrames()
    frames.setPage(1)
    const fast = viewer()
    const slow = viewer()
    slow.send.mockImplementation(packet => { slow.packets.push(packet); slow.bufferedAmount = 128 * 1024 })
    frames.subscribe(fast)
    frames.subscribe(slow)
    for (let sequence = 1; sequence <= 20; sequence++) {
      frames.publishVideo(header(sequence), h264Key, true)
      vi.advanceTimersByTime(33)
    }
    expect(fast.send).toHaveBeenCalledTimes(20)
    expect(slow.send).toHaveBeenCalledOnce()
    expect(slow.close).not.toHaveBeenCalled()
    slow.bufferedAmount = 0
    vi.advanceTimersByTime(16)
    expect(receivedVideo(slow)).toEqual([[1, 1, true], [1, 20, true]])
    vi.advanceTimersByTime(3000)
    expect(slow.close).toHaveBeenCalledOnce()
    expect(fast.close).not.toHaveBeenCalled()
    frames.publishVideo(header(21), h264Key, true)
    expect(receivedVideo(fast).at(-1)).toEqual([1, 21, true])
    frames.close()
  })

  it('starts newcomers with a short H.264 reference chain only for the current page', () => {
    const frames = new BrowserFrames()
    frames.setPage(1)
    frames.publishVideo(header(1), h264Key, true)
    frames.publishVideo(header(2), h264Delta, false)
    const newcomer = viewer()
    frames.subscribe(newcomer)
    expect(receivedVideo(newcomer)).toEqual([[1, 1, true], [1, 2, false]])

    frames.setPage(2, { preserveVideo: true })
    const lateViewer = viewer()
    frames.subscribe(lateViewer)
    frames.publishVideo(header(3, 2), h264Delta, false)
    expect(receivedVideo(newcomer).at(-1)).toEqual([2, 3, false])
    expect(lateViewer.packets).toHaveLength(0)
    frames.publishVideo(header(4, 2), h264Key, true)
    expect(receivedVideo(lateViewer)).toEqual([[2, 4, true]])
    frames.close()
  })

  it('waits for the next H.264 keyframe when the cached chain is too long or too old', () => {
    const frames = new BrowserFrames()
    frames.setPage(1)
    frames.publishVideo(header(1), h264Key, true)
    for (let sequence = 2; sequence <= 5; sequence++) frames.publishVideo(header(sequence), h264Delta, false)
    const longChain = viewer()
    frames.subscribe(longChain)
    expect(longChain.packets).toHaveLength(0)

    frames.publishVideo(header(6), h264Key, true)
    expect(receivedVideo(longChain)).toEqual([[1, 6, true]])
    vi.advanceTimersByTime(151)
    const staleChain = viewer()
    frames.subscribe(staleChain)
    frames.publishVideo(header(7), h264Delta, false)
    expect(staleChain.packets).toHaveLength(0)
    frames.publishVideo(header(8), h264Key, true)
    expect(receivedVideo(staleChain)).toEqual([[1, 8, true]])
    frames.close()
  })

  it('discards an H.264 backlog and resumes on a keyframe without disrupting other subscribers', () => {
    const changed = vi.fn()
    const frames = new BrowserFrames(changed)
    frames.setPage(1)
    const fast = viewer()
    const slowPackets: Uint8Array[] = []
    const slowCallbacks: Array<() => void> = []
    const slow = {
      bufferedAmount: 0,
      send: vi.fn(),
      sendAsync: vi.fn((packet: Uint8Array, onDone: () => void) => {
        slowPackets.push(packet)
        slowCallbacks.push(onDone)
      }),
      close: vi.fn(),
      packets: slowPackets,
    }
    frames.subscribe(fast)
    frames.subscribe(slow)
    expect(frames.hasSubscribers).toBe(true)
    expect(changed).toHaveBeenCalledTimes(2)

    frames.publishVideo(header(1), h264Key, true)
    // 两帧在途加四帧等待。超过窗口后丢弃待发帧，从下个关键帧恢复。
    for (let seq = 2; seq <= 8; seq++) {
      frames.publishVideo(header(seq), h264Delta, false)
    }
    expect(receivedVideo(fast)).toHaveLength(8)
    while (slowCallbacks.length) slowCallbacks.shift()!()
    expect(receivedVideo(slow)).toEqual([[1, 1, true], [1, 2, false]])
    frames.publishVideo(header(9), h264Key, true)
    frames.publishVideo(header(10), h264Delta, false)
    expect(receivedVideo(slow).slice(-2)).toEqual([[1, 9, true], [1, 10, false]])

    frames.close()
    expect(fast.close).toHaveBeenCalledOnce()
    expect(slow.close).toHaveBeenCalledOnce()
    expect(frames.hasSubscribers).toBe(false)
    expect(changed).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('drops only the failing transport when a socket write throws', () => {
    const frames = new BrowserFrames()
    frames.setPage(1)
    const broken = viewer()
    broken.send.mockImplementation(() => { throw new Error('模拟 socket 关闭') })
    frames.subscribe(broken)
    const healthy = viewer()
    const unsubscribe = frames.subscribe(healthy)
    frames.publishVideo(header(1), h264Key, true)
    expect(broken.close).toHaveBeenCalledOnce()
    expect(healthy.send).toHaveBeenCalledOnce()
    unsubscribe()
    frames.close()
    expect(healthy.close).not.toHaveBeenCalled()
    expect(frames.publishVideo(header(2), h264Key, true)).toBe(false)
  })
})
