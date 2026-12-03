import { describe, expect, it } from 'vitest'
import {
  isViewportAtBottom,
  shouldRestoreFollowBottomOnKeyDown,
  shouldRestoreFollowBottomOnWheel,
  shouldScrollToBottomForPendingInput,
} from '../src/models/conversation/message-scroll.js'

describe('shouldScrollToBottomForPendingInput', () => {
  it('收到当前会话的新提交快照时触发滚底', () => {
    const initial = { sessionId: 's1' }
    const withRunId = { sessionId: 's1' }

    expect(shouldScrollToBottomForPendingInput(initial, null, 's1')).toBe(true)
    expect(shouldScrollToBottomForPendingInput(withRunId, initial, 's1')).toBe(true)
  })

  it('相同引用重渲染或清空为 null 时不重复触发', () => {
    const pending = { sessionId: 's1' }

    expect(shouldScrollToBottomForPendingInput(pending, pending, 's1')).toBe(false)
    expect(shouldScrollToBottomForPendingInput(null, pending, 's1')).toBe(false)
    expect(shouldScrollToBottomForPendingInput(null, null, 's1')).toBe(false)
  })

  it('提交快照归属其他会话时不触发滚底', () => {
    const otherSessionPending = { sessionId: 's2' }

    expect(shouldScrollToBottomForPendingInput(otherSessionPending, null, 's1')).toBe(false)
    expect(shouldScrollToBottomForPendingInput(otherSessionPending, null, null)).toBe(false)
  })

  it('草稿会话（sessionId 为 null）匹配同为空会话的提交快照', () => {
    const draftPending = { sessionId: null }

    expect(shouldScrollToBottomForPendingInput(draftPending, null, null)).toBe(true)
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
