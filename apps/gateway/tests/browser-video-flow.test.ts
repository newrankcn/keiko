import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserVideoFlow } from '../src/infrastructure/browser/video-flow.js'

describe('托管浏览器单路视频发送窗口', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('帧号回绕与合并绘制按发送顺序结算，重复和未知确认不覆盖当前样本', () => {
    const flow = new BrowserVideoFlow()
    flow.admit(65535, 0, true, 0)
    vi.advanceTimersByTime(5)
    flow.admit(0, 0, false, 0)
    flow.admit(0, 320, true, 0)
    flow.admit(1, 0, false, 0)
    vi.advanceTimersByTime(18)
    flow.acknowledge(0, 3)
    flow.acknowledge(65535, 1)
    flow.acknowledge(0, 4)
    flow.acknowledge(99, 9)
    expect(flow.sample(6)).toEqual({
      frameAckMs: 18, transportMs: 15, pendingFrames: 1, inputQueueMs: 6,
      bufferedBytes: 0, droppedFrames: 0, keyframeWaits: 0,
    })
    expect(flow.sample(null)).toMatchObject({ frameAckMs: null, transportMs: null, pendingFrames: 1 })
    flow.acknowledge(1)
    expect(flow.sample(null)).toMatchObject({ frameAckMs: 18, transportMs: null, pendingFrames: 0 })
  })

  it('仅确认变慢时抑制填充；发送缓冲持续积压才等待关键帧，恢复后不沿用旧计时', () => {
    const flow = new BrowserVideoFlow()
    const busy = 48 * 1024
    flow.admit(1, 0, true, 0)
    vi.advanceTimersByTime(20)
    flow.acknowledge(1, 0)
    flow.admit(2, 0, false, 0)
    flow.admit(3, 0, false, 0)
    vi.advanceTimersByTime(59)
    expect(flow.shouldSendPadding(0)).toBe(true)
    vi.advanceTimersByTime(1)
    expect(flow.shouldSendPadding(0)).toBe(false)
    vi.advanceTimersByTime(80)
    expect(flow.admit(4, 0, false, 0)).toBe(true)
    expect(flow.admit(5, 0, false, busy)).toBe(true)
    vi.advanceTimersByTime(99)
    expect(flow.admit(6, 0, false, busy)).toBe(true)
    vi.advanceTimersByTime(1)
    expect(flow.admit(7, 0, false, busy)).toBe(false)
    expect(flow.admit(8, 0, true, busy)).toBe(true)
    expect(flow.admit(9, 0, false, busy)).toBe(true)
    expect(flow.shouldSendDiagnostics(80 * 1024)).toBe(false)
    expect(flow.shouldSendDiagnostics(0)).toBe(true)
    expect(flow.sample(null)).toMatchObject({ bufferedBytes: 80 * 1024, droppedFrames: 1, keyframeWaits: 1 })
    expect(flow.sample(null)).toMatchObject({ bufferedBytes: 0, droppedFrames: 1, keyframeWaits: 1 })
  })

  it('保护阈值无需等首个确认，丢帧后只由同一条带的有效关键帧解除等待', () => {
    const slow = new BrowserVideoFlow()
    const fast = new BrowserVideoFlow()
    expect(slow.admit(1, 200, false, 512 * 1024 + 1)).toBe(false)
    expect(slow.admit(2, 0, true, 0)).toBe(true)
    expect(slow.admit(3, 200, false, 0)).toBe(false)
    expect(slow.admit(4, 200, true, 1024 * 1024 + 1)).toBe(false)
    expect(slow.shouldSendPadding(0)).toBe(false)
    expect(fast.admit(5, 200, false, 0)).toBe(true)
    expect(slow.admit(5, 200, true, 0)).toBe(true)
    expect(slow.shouldSendPadding(0)).toBe(true)
    expect(slow.sample(null)).toMatchObject({ pendingFrames: 2, droppedFrames: 3, keyframeWaits: 1 })
    expect(fast.sample(null)).toMatchObject({ pendingFrames: 1, droppedFrames: 0, keyframeWaits: 0 })
  })

  it('长期无确认时只保留最近的 128 个帧号', () => {
    const flow = new BrowserVideoFlow()
    for (let id = 0; id < 150; id++) flow.admit(id, 0, id === 0, 0)
    flow.acknowledge(1, 2)
    expect(flow.sample(null)).toMatchObject({ pendingFrames: 128, frameAckMs: null })
    flow.acknowledge(149, 0)
    expect(flow.sample(null)).toMatchObject({ pendingFrames: 0, frameAckMs: 0 })
  })
})
