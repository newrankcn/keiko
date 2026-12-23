import { describe, expect, it } from 'vitest'
import {
  isViewportAtBottom,
  shouldRestoreFollowBottomOnKeyDown,
  shouldRestoreFollowBottomOnWheel,
  shouldScrollToBottomForPendingInput,
} from '../src/models/conversation/message-scroll.js'
import { computePrependScrollDelta } from '../src/ui/message-scroller.js'

describe('shouldScrollToBottomForPendingInput', () => {
  it('新气泡开始时滚底，受理后仍是同一条消息，不再次滚底', () => {
    const initial = { sessionId: 's1', scrollId: 'local:1' }
    const accepted = { ...initial, runId: 'run_1' }

    expect(shouldScrollToBottomForPendingInput(initial, undefined, 's1')).toBe(true)
    expect(shouldScrollToBottomForPendingInput(accepted, initial.scrollId, 's1')).toBe(false)
    expect(shouldScrollToBottomForPendingInput({ sessionId: 's1', scrollId: 'local:2' }, initial.scrollId, 's1')).toBe(true)
  })

  it('重试、控制操作和清除提交状态不抢占历史滚动位置', () => {
    expect(shouldScrollToBottomForPendingInput({ sessionId: 's1' }, 'local:1', 's1')).toBe(false)
    expect(shouldScrollToBottomForPendingInput(null, 'local:1', 's1')).toBe(false)
  })

  it('只匹配当前会话；新会话创建时不把同一条消息当成另一次发送', () => {
    const draft = { sessionId: null, scrollId: 'local:1' }
    const promoted = { ...draft, sessionId: 's1' }

    expect(shouldScrollToBottomForPendingInput(draft, undefined, null)).toBe(true)
    expect(shouldScrollToBottomForPendingInput(promoted, draft.scrollId, 's1')).toBe(false)
    expect(shouldScrollToBottomForPendingInput(promoted, undefined, 's2')).toBe(false)
    expect(shouldScrollToBottomForPendingInput(promoted, undefined, null)).toBe(false)
  })
})

describe('isViewportAtBottom', () => {
  it('精准触底、无滚动条及亚像素容差内判定为触底', () => {
    expect(isViewportAtBottom({ scrollHeight: 1200, scrollTop: 600, clientHeight: 600 })).toBe(true)
    expect(isViewportAtBottom({ scrollHeight: 400, scrollTop: 0, clientHeight: 600 })).toBe(true)
    expect(isViewportAtBottom({ scrollHeight: 1200.8, scrollTop: 600, clientHeight: 600 })).toBe(true)
  })

  it('距离底部超出容差时返回 false', () => {
    expect(isViewportAtBottom({ scrollHeight: 1202, scrollTop: 600, clientHeight: 600 })).toBe(false)
    expect(isViewportAtBottom({ scrollHeight: 2000, scrollTop: 100, clientHeight: 600 })).toBe(false)
  })
})

describe('shouldRestoreFollowBottomOnWheel', () => {
  it('已触底且向下或水平滚轮时恢复吸底跟随', () => {
    expect(shouldRestoreFollowBottomOnWheel({ deltaY: 24, atBottom: true })).toBe(true)
    expect(shouldRestoreFollowBottomOnWheel({ deltaY: 0, atBottom: true })).toBe(true)
  })

  it('向上滚动或未触底时不恢复，允许自由浏览历史', () => {
    expect(shouldRestoreFollowBottomOnWheel({ deltaY: -12, atBottom: true })).toBe(false)
    expect(shouldRestoreFollowBottomOnWheel({ deltaY: 24, atBottom: false })).toBe(false)
    expect(shouldRestoreFollowBottomOnWheel({ deltaY: -12, atBottom: false })).toBe(false)
  })
})

describe('shouldRestoreFollowBottomOnKeyDown', () => {
  it('已触底且按下向下导航键时恢复吸底跟随', () => {
    for (const key of ['ArrowDown', 'PageDown', 'End', ' ']) {
      expect(shouldRestoreFollowBottomOnKeyDown({ key, atBottom: true })).toBe(true)
    }
  })

  it('向上导航键、普通键或未触底时不恢复', () => {
    for (const key of ['ArrowUp', 'PageUp', 'Home', 'Enter', 'a']) {
      expect(shouldRestoreFollowBottomOnKeyDown({ key, atBottom: true })).toBe(false)
    }
    expect(shouldRestoreFollowBottomOnKeyDown({ key: 'End', atBottom: false })).toBe(false)
  })
})

describe('computePrependScrollDelta', () => {
  it('历史前插导致原首项纵向偏移超过容差时返回精确增量，亚像素抖动返回 0', () => {
    expect(computePrependScrollDelta(120, 680)).toBe(560)
    expect(computePrependScrollDelta(120, 120.5)).toBe(0)
    expect(computePrependScrollDelta(500, 320)).toBe(-180)
  })
})
