import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConversationRunView } from '@keiko/protocol/gateway'
import {
  ConversationRenderWindow,
  estimateTimelineRowHeight,
  type TimelineWindowRow,
} from '../src/features/conversation/conversation-render-window.js'

const createdAt = '2026-01-01T00:00:00.000Z'
const sessionKey = 'agent:main:keiko:desktop:local:rw'

function makeRunRow(id: string, text = '短回复', toolCount = 0): TimelineWindowRow {
  const view: ConversationRunView = {
    run: {
      id,
      sessionId: 'sess-1',
      agentId: 'main',
      input: '用户提问',
      status: 'completed',
      modelTurns: 1,
      execution: { version: 1, baseSessionKey: sessionKey, runtimeKey: sessionKey, origin: { kind: 'local' } },
      createdAt,
      updatedAt: createdAt,
      result: text,
      errorReason: null,
    },
    origin: { kind: 'local' },
    messages: [],
    blocks: [
      { id: `${id}:text`, type: 'text', text, provisional: false },
      ...Array.from({ length: toolCount }, (_, i) => ({ id: `${id}:t${i}`, type: 'tool' as const, toolCallId: `tc-${i}` })),
    ],
    tools: [],
    questions: [],
    pendingQuestion: null,
    pendingApproval: null,
    compactionAttemptId: null,
    lastEventSeq: 1,
  }
  return { key: id, view }
}

interface FakeElementOptions {
  height?: number
  editing?: boolean
  containedNodes?: Set<unknown>
}

class FakeElement {
  dataset: Record<string, string> = {}
  isConnected = true
  height: number
  editing: boolean
  containedNodes: Set<unknown>

  constructor(options: FakeElementOptions = {}) {
    this.height = options.height ?? 280
    this.editing = options.editing ?? false
    this.containedNodes = options.containedNodes ?? new Set()
  }

  getBoundingClientRect() {
    return { height: this.height }
  }

  querySelector(selector: string) {
    if (selector === '[data-editing-user-message]' && this.editing) return {}
    return null
  }

  contains(node: unknown) {
    return node === this || this.containedNodes.has(node)
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('ConversationRenderWindow 保壳视口渲染窗口', () => {
  it('按轮次内容估算合理占位高度并限制在安全区间内', () => {
    const shortRow = makeRunRow('r-short', 'ok', 0)
    const longRow = makeRunRow('r-long', 'a'.repeat(5000), 10)
    const shortHeight = estimateTimelineRowHeight(shortRow)
    const longHeight = estimateTimelineRowHeight(longRow)
    expect(shortHeight).toBeGreaterThanOrEqual(160)
    expect(longHeight).toBeGreaterThan(shortHeight)
    expect(longHeight).toBeLessThanOrEqual(960)
  })

  it('视口内挂载、离屏延迟 400ms 卸载并缓存实测高度，重入缓冲时取消卸载', () => {
    vi.useFakeTimers()
    let observerCallback: IntersectionObserverCallback | null = null
    const observed = new Set<Element>()
    class MockIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) {
        observerCallback = cb
      }
      observe(el: Element) { observed.add(el) }
      unobserve(el: Element) { observed.delete(el) }
      disconnect() { observed.clear() }
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)
    vi.stubGlobal('HTMLElement', FakeElement)
    vi.stubGlobal('document', { activeElement: null, body: {} })
    vi.stubGlobal('window', { getSelection: () => null })

    const rw = new ConversationRenderWindow()
    const viewport = new FakeElement() as unknown as HTMLElement
    const el1 = new FakeElement({ height: 432 }) as unknown as HTMLElement
    const row1 = makeRunRow('run-1')

    rw.setViewport(viewport)
    rw.register('run-1', el1)
    expect(observed.has(el1)).toBe(true)
    expect(rw.isMounted('run-1')).toBe(false)

    const listener = vi.fn()
    const unsub = rw.subscribe('run-1', listener)

    // 进入视口立即挂载
    observerCallback!([{ target: el1, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
    expect(rw.isMounted('run-1')).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    // 离开视口 200ms 内重入应取消卸载，不闪烁
    observerCallback!([{ target: el1, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
    vi.advanceTimersByTime(200)
    expect(rw.isMounted('run-1')).toBe(true)
    observerCallback!([{ target: el1, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
    vi.advanceTimersByTime(500)
    expect(rw.isMounted('run-1')).toBe(true)

    // 真正离开视口超过 400ms 后卸载，并记住卸载前实测高度 432px
    observerCallback!([{ target: el1, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
    vi.advanceTimersByTime(400)
    expect(rw.isMounted('run-1')).toBe(false)
    expect(rw.getPlaceholderHeight(row1)).toBe(432)
    expect(listener).toHaveBeenCalledTimes(2)

    unsub()
    rw.dispose()
  })

  it('pinned 条目始终挂载；编辑态、聚焦态与活跃文本选区阻止离屏卸载直到交互结束', () => {
    vi.useFakeTimers()
    let observerCallback: IntersectionObserverCallback | null = null
    class MockIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) { observerCallback = cb }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    const textNode = {}
    const focusedChild = new FakeElement()
    let currentActiveElement: unknown = null
    let currentSelection: { isCollapsed: boolean; rangeCount: number; anchorNode: unknown; focusNode: unknown } | null = null

    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)
    vi.stubGlobal('HTMLElement', FakeElement)
    vi.stubGlobal('document', {
      get activeElement() { return currentActiveElement },
      body: {},
    })
    vi.stubGlobal('window', {
      getSelection: () => currentSelection,
    })

    const rw = new ConversationRenderWindow()
    rw.setViewport(new FakeElement() as unknown as HTMLElement)

    const shell = new FakeElement({ height: 310, editing: true, containedNodes: new Set([focusedChild, textNode]) })
    rw.register('run-edit', shell as unknown as HTMLElement)
    rw.setPinnedIds(new Set(['run-pinned']))
    expect(rw.isMounted('run-pinned')).toBe(true)

    // 进入视口后离开，因为处于编辑态 [data-editing-user-message]，400ms 后不得卸载
    observerCallback!([{ target: shell as unknown as Element, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
    observerCallback!([{ target: shell as unknown as Element, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
    vi.advanceTimersByTime(450)
    expect(rw.isMounted('run-edit')).toBe(true)

    // 结束编辑态但内部元素持有焦点，仍保护不卸载
    shell.editing = false
    currentActiveElement = focusedChild
    vi.advanceTimersByTime(1000)
    expect(rw.isMounted('run-edit')).toBe(true)

    // 失去焦点但存在未折叠选区，仍保护不卸载
    currentActiveElement = null
    currentSelection = { isCollapsed: false, rangeCount: 1, anchorNode: textNode, focusNode: textNode }
    vi.advanceTimersByTime(1000)
    expect(rw.isMounted('run-edit')).toBe(true)

    // 选区清除后，下一轮检查允许卸载
    currentSelection = null
    vi.advanceTimersByTime(1000)
    expect(rw.isMounted('run-edit')).toBe(false)

    rw.dispose()
  })
})
