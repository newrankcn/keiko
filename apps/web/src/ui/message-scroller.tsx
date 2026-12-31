import * as React from 'react'
import { ArrowDown } from 'lucide-react'
import {
  isViewportAtBottom,
  shouldRestoreFollowBottomOnKeyDown,
  shouldRestoreFollowBottomOnWheel,
} from '../models/conversation/message-scroll.js'
import { Button } from './button.js'
import { cn, resolveScrollBehavior } from './utils.js'

export type MessageScrollerDefaultScrollPosition = 'start' | 'end' | 'last-anchor'
export type MessageScrollerButtonDirection = 'start' | 'end'
export type MessageScrollerScrollAlign = 'start' | 'center' | 'end' | 'nearest'

export interface MessageScrollerScrollOptions {
  align?: MessageScrollerScrollAlign
  behavior?: ScrollBehavior
  scrollMargin?: number
}

export interface MessageScrollerScrollable {
  start: boolean
  end: boolean
}

export interface MessageScrollerVisibilityState {
  currentAnchorId: string | null
  visibleMessageIds: string[]
}

interface ExternalStore<T> {
  getSnapshot: () => T
  setSnapshot: (next: T) => void
  subscribe: (listener: () => void) => () => void
}

interface ControllerOptions {
  autoScroll: boolean
  defaultScrollPosition: MessageScrollerDefaultScrollPosition
  scrollEdgeThreshold: number
}

interface ScrollerContextValue {
  pendingDefaultScrollStore: ExternalStore<boolean>
  stateStore: ExternalStore<MessageScrollerScrollable>
  visibilityStore: ExternalStore<MessageScrollerVisibilityState>
  preserveScrollOnPrependRef: React.RefObject<boolean>
  viewportRef: React.RefObject<HTMLDivElement | null>
  setRootElement: (element: HTMLDivElement | null) => void
  setViewportElement: (element: HTMLDivElement | null) => void
  setContentElement: (element: HTMLDivElement | null) => void
  registerMessage: (messageId: string, element: HTMLDivElement | null, previous: HTMLDivElement | null) => void
  handleContentChange: () => void
  handleResize: () => void
  syncAfterScroll: () => void
  detachAutoScroll: () => void
  scrollToStart: (options?: MessageScrollerScrollOptions) => boolean
  scrollToEnd: (options?: MessageScrollerScrollOptions) => boolean
  scrollToMessage: (messageId: string, options?: MessageScrollerScrollOptions) => boolean
}

const DEFAULT_SCROLL_EDGE_THRESHOLD = 8
const SCROLL_EPSILON = 0.5
const AUTOSCROLLING_TIMEOUT_MS = 180
const INITIAL_SCROLLABLE: MessageScrollerScrollable = { start: false, end: false }
const INITIAL_VISIBILITY: MessageScrollerVisibilityState = { currentAnchorId: null, visibleMessageIds: [] }
const UPWARD_SCROLL_KEYS = new Set(['ArrowUp', 'PageUp', 'Home'])

function createStore<T>(initial: T, equals: (a: T, b: T) => boolean): ExternalStore<T> {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    setSnapshot: (next) => {
      if (equals(snapshot, next)) return
      snapshot = next
      listeners.forEach((listener) => listener())
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

function scrollableEquals(a: MessageScrollerScrollable, b: MessageScrollerScrollable): boolean {
  return a.start === b.start && a.end === b.end
}

function assignRef<T>(ref: React.Ref<T> | undefined, value: T | null): void {
  if (!ref) return
  if (typeof ref === 'function') ref(value)
  else ref.current = value
}

function composeRefs<T>(...refs: Array<React.Ref<T> | undefined>): React.RefCallback<T> {
  return (value) => {
    for (const ref of refs) assignRef(ref, value)
  }
}

function hasVerticalScrollableAncestor(target: EventTarget | null, boundary: HTMLElement): boolean {
  let node = target instanceof HTMLElement ? target : target instanceof Node ? target.parentElement : null
  while (node && node !== boundary) {
    const { overflowY } = window.getComputedStyle(node)
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1) {
      return true
    }
    node = node.parentElement
  }
  return false
}

function isEditableTarget(target: EventTarget | null): boolean {
  const element = target instanceof HTMLElement ? target : target instanceof Node ? target.parentElement : null
  if (!element) return false
  return element.isContentEditable || element.tagName === 'TEXTAREA' || element.tagName === 'INPUT' || element.tagName === 'SELECT'
}

/** 计算历史前插后原首条元素的纵向偏移增量（O(1) 仅测单个节点）。 */
export function computePrependScrollDelta(previousOffsetTop: number, currentOffsetTop: number): number {
  const delta = currentOffsetTop - previousOffsetTop
  return Math.abs(delta) > SCROLL_EPSILON ? delta : 0
}

/**
 * 轻量 O(1) 对话滚动状态机：仅读取视口 scrollHeight/scrollTop/clientHeight 与前插首项 offsetTop，
 * 避免随历史消息数增长触发全量 getBoundingClientRect 强制重排。
 */
class MessageScrollerController {
  readonly viewportRef: React.RefObject<HTMLDivElement | null> = { current: null }
  readonly preserveScrollOnPrependRef: React.RefObject<boolean> = { current: true }
  readonly pendingDefaultScrollStore: ExternalStore<boolean>
  readonly stateStore: ExternalStore<MessageScrollerScrollable>
  readonly visibilityStore: ExternalStore<MessageScrollerVisibilityState>
  readonly context: ScrollerContextValue

  private readonly messageElements = new Map<string, HTMLDivElement>()
  private options: ControllerOptions
  private root: HTMLDivElement | null = null
  private content: HTMLDivElement | null = null
  private mode: 'following-bottom' | 'free-scrolling'
  private defaultScrollApplied = false
  private itemCount = 0
  private firstItem: HTMLElement | null = null
  private firstItemOffsetTop = 0
  private lastScrollTop = 0
  private autoscrolling = false
  private autoscrollingTimeout: number | null = null
  private stateFrame: number | null = null

  constructor(options: ControllerOptions) {
    this.options = options
    this.mode = options.autoScroll ? 'following-bottom' : 'free-scrolling'
    this.pendingDefaultScrollStore = createStore(
      options.defaultScrollPosition === 'end' || options.defaultScrollPosition === 'last-anchor',
      (a, b) => a === b,
    )
    this.stateStore = createStore(INITIAL_SCROLLABLE, scrollableEquals)
    this.visibilityStore = createStore(INITIAL_VISIBILITY, (a, b) => a === b)
    this.context = {
      pendingDefaultScrollStore: this.pendingDefaultScrollStore,
      stateStore: this.stateStore,
      visibilityStore: this.visibilityStore,
      preserveScrollOnPrependRef: this.preserveScrollOnPrependRef,
      viewportRef: this.viewportRef,
      setRootElement: this.setRootElement,
      setViewportElement: this.setViewportElement,
      setContentElement: this.setContentElement,
      registerMessage: this.registerMessage,
      handleContentChange: this.handleContentChange,
      handleResize: this.handleResize,
      syncAfterScroll: this.syncAfterScroll,
      detachAutoScroll: this.detachAutoScroll,
      scrollToStart: this.scrollToStart,
      scrollToEnd: this.scrollToEnd,
      scrollToMessage: this.scrollToMessage,
    }
  }

  updateOptions(next: ControllerOptions): void {
    const positionChanged = this.options.defaultScrollPosition !== next.defaultScrollPosition
    this.options = next
    if (positionChanged) this.defaultScrollApplied = false
  }

  syncDefaultScrollPosition(): void {
    if (this.applyDefaultScrollPosition()) return
    if (this.content !== null && this.itemCount === 0) {
      this.pendingDefaultScrollStore.setSnapshot(false)
    }
  }

  syncAutoScroll(): void {
    if (this.options.autoScroll && this.mode === 'following-bottom' && this.itemCount > 0) {
      this.scrollToEnd({ behavior: 'auto' })
      return
    }
    this.commitScrollState()
  }

  dispose(): void {
    if (this.stateFrame !== null) window.cancelAnimationFrame(this.stateFrame)
    if (this.autoscrollingTimeout !== null) window.clearTimeout(this.autoscrollingTimeout)
    this.stateFrame = null
    this.autoscrollingTimeout = null
    this.messageElements.clear()
  }

  private readonly setRootElement = (element: HTMLDivElement | null): void => {
    this.root = element
    if (element) this.syncAttributes(this.stateStore.getSnapshot())
  }

  private readonly setViewportElement = (element: HTMLDivElement | null): void => {
    this.viewportRef.current = element
    if (!element) return
    this.syncAttributes(this.stateStore.getSnapshot())
    if (this.applyDefaultScrollPosition()) {
      this.captureFirstItem()
    } else {
      this.commitScrollState()
    }
  }

  private readonly setContentElement = (element: HTMLDivElement | null): void => {
    this.content = element
    if (!element) {
      this.itemCount = 0
      this.firstItem = null
      this.firstItemOffsetTop = 0
    }
  }

  private readonly registerMessage = (
    messageId: string,
    element: HTMLDivElement | null,
    previous: HTMLDivElement | null,
  ): void => {
    if (element) {
      this.messageElements.set(messageId, element)
      return
    }
    if (previous && this.messageElements.get(messageId) === previous) {
      this.messageElements.delete(messageId)
    }
  }

  private readonly detachAutoScroll = (): void => {
    this.mode = 'free-scrolling'
  }

  private readonly syncAfterScroll = (): void => {
    this.commitScrollState()
    this.captureFirstItem()
  }

  private readonly scrollToStart = ({ behavior = 'auto' }: MessageScrollerScrollOptions = {}): boolean => {
    if (!this.viewportRef.current) return false
    this.mode = 'free-scrolling'
    this.setScrollTop(0, { behavior })
    return true
  }

  private readonly scrollToEnd = ({ behavior = 'auto' }: MessageScrollerScrollOptions = {}): boolean => {
    const viewport = this.viewportRef.current
    if (!viewport) return false
    this.mode = this.options.autoScroll ? 'following-bottom' : 'free-scrolling'
    const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
    this.setScrollTop(maxScrollTop, { autoscrolling: true, behavior })
    return true
  }

  private readonly scrollToMessage = (
    messageId: string,
    { align = 'start', behavior = 'auto', scrollMargin = 0 }: MessageScrollerScrollOptions = {},
  ): boolean => {
    const viewport = this.viewportRef.current
    const element = this.messageElements.get(messageId)
    if (!viewport || !element || !viewport.contains(element)) return false
    this.markDefaultScrollApplied()
    this.mode = 'free-scrolling'
    const elementRect = element.getBoundingClientRect()
    const viewportRect = viewport.getBoundingClientRect()
    const offsetTop = elementRect.top - viewportRect.top + viewport.scrollTop
    let targetTop = offsetTop - scrollMargin
    if (align === 'center') {
      targetTop = offsetTop - (viewport.clientHeight - elementRect.height) / 2 - scrollMargin
    } else if (align === 'end') {
      targetTop = offsetTop - viewport.clientHeight + elementRect.height + scrollMargin
    } else if (align === 'nearest') {
      const bottom = offsetTop + elementRect.height
      if (offsetTop >= viewport.scrollTop && bottom <= viewport.scrollTop + viewport.clientHeight) {
        return true
      }
      targetTop = offsetTop < viewport.scrollTop
        ? offsetTop - scrollMargin
        : bottom - viewport.clientHeight + scrollMargin
    }
    this.setScrollTop(targetTop, { behavior })
    return true
  }

  private readonly handleContentChange = (): void => {
    const content = this.content
    if (!content) return
    const previousCount = this.itemCount
    const previousFirst = this.firstItem
    const previousOffsetTop = this.firstItemOffsetTop
    const currentCount = content.childElementCount
    const currentFirst = content.firstElementChild instanceof HTMLElement ? content.firstElementChild : null
    this.itemCount = currentCount
    this.firstItem = currentFirst

    if (previousCount === 0) {
      if (currentCount === 0) {
        this.pendingDefaultScrollStore.setSnapshot(false)
        this.firstItemOffsetTop = 0
        this.commitScrollState()
        return
      }
      if (!this.applyDefaultScrollPosition() && this.options.autoScroll) {
        this.scrollToEnd({ behavior: 'auto' })
      }
      this.captureFirstItem()
      return
    }

    // 历史前插：原首项仍位于同一内容容器内且被推后，仅测该单元素 offsetTop 差值回补 scrollTop。
    if (
      this.preserveScrollOnPrependRef.current &&
      previousFirst &&
      previousFirst !== currentFirst &&
      previousFirst.parentElement === content
    ) {
      const viewport = this.viewportRef.current
      const delta = computePrependScrollDelta(previousOffsetTop, previousFirst.offsetTop)
      if (viewport && delta !== 0) {
        viewport.scrollTop += delta
        this.lastScrollTop = viewport.scrollTop
      }
      this.captureFirstItem()
      this.scheduleStateCommit()
      return
    }

    if (this.mode === 'following-bottom' && this.options.autoScroll) {
      this.scrollToEnd({ behavior: 'auto' })
    } else {
      this.scheduleStateCommit()
    }
    this.captureFirstItem()
  }

  private readonly handleResize = (): void => {
    if (this.mode === 'following-bottom' && this.options.autoScroll) {
      this.scrollToEnd({ behavior: 'auto' })
      return
    }
    this.scheduleStateCommit()
  }

  private captureFirstItem(): void {
    const first = this.content?.firstElementChild
    if (first instanceof HTMLElement) {
      this.firstItem = first
      this.firstItemOffsetTop = first.offsetTop
    } else {
      this.firstItem = null
      this.firstItemOffsetTop = 0
    }
  }

  private markDefaultScrollApplied(): void {
    this.defaultScrollApplied = true
    this.pendingDefaultScrollStore.setSnapshot(false)
  }

  private applyDefaultScrollPosition(): boolean {
    if (this.defaultScrollApplied || this.itemCount === 0 || !this.viewportRef.current) return false
    const applied = this.options.defaultScrollPosition === 'start'
      ? this.scrollToStart({ behavior: 'auto' })
      : this.scrollToEnd({ behavior: 'auto' })
    if (!applied) return false
    this.markDefaultScrollApplied()
    return true
  }

  private syncAttributes(snapshot: MessageScrollerScrollable): void {
    const label = [snapshot.start && 'start', snapshot.end && 'end'].filter(Boolean).join(' ')
    for (const element of [this.root, this.viewportRef.current]) {
      if (!element) continue
      if (label) element.setAttribute('data-scrollable', label)
      else element.removeAttribute('data-scrollable')
      element.toggleAttribute('data-autoscrolling', this.autoscrolling)
    }
  }

  private commitScrollState(): void {
    const viewport = this.viewportRef.current
    if (!viewport) {
      this.syncAttributes(INITIAL_SCROLLABLE)
      this.stateStore.setSnapshot(INITIAL_SCROLLABLE)
      return
    }
    const threshold = this.options.scrollEdgeThreshold
    const top = viewport.scrollTop
    const raw: MessageScrollerScrollable = {
      start: top > threshold,
      end: viewport.scrollHeight - top - viewport.clientHeight > threshold,
    }
    const movedUp = top < this.lastScrollTop - SCROLL_EPSILON
    this.lastScrollTop = top
    if (this.options.autoScroll && !raw.end) {
      this.mode = 'following-bottom'
    } else if (this.mode === 'following-bottom' && raw.end && movedUp && !this.autoscrolling) {
      this.mode = 'free-scrolling'
    }
    const snapshot = this.mode === 'following-bottom' ? { ...raw, end: false } : raw
    this.syncAttributes(snapshot)
    this.stateStore.setSnapshot(snapshot)
  }

  private scheduleStateCommit(): void {
    if (this.stateFrame !== null) return
    this.stateFrame = window.requestAnimationFrame(() => {
      this.stateFrame = null
      this.commitScrollState()
    })
  }

  private setAutoscrolling(active: boolean): void {
    if (this.autoscrollingTimeout !== null) {
      window.clearTimeout(this.autoscrollingTimeout)
      this.autoscrollingTimeout = null
    }
    if (this.autoscrolling !== active) {
      this.autoscrolling = active
      this.commitScrollState()
    }
    if (active) {
      this.autoscrollingTimeout = window.setTimeout(() => {
        this.autoscrollingTimeout = null
        this.autoscrolling = false
        this.commitScrollState()
      }, AUTOSCROLLING_TIMEOUT_MS)
    }
  }

  private setScrollTop(
    target: number,
    { behavior = 'auto', autoscrolling = false }: { behavior?: ScrollBehavior; autoscrolling?: boolean } = {},
  ): void {
    const viewport = this.viewportRef.current
    if (!viewport) return
    const clamped = Math.max(0, target)
    if (Math.abs(viewport.scrollTop - clamped) <= SCROLL_EPSILON) {
      viewport.scrollTop = clamped
      this.lastScrollTop = clamped
      this.commitScrollState()
      return
    }
    if (autoscrolling) this.setAutoscrolling(true)
    const scrollBehavior = resolveScrollBehavior(behavior)
    if (scrollBehavior === 'auto') {
      viewport.scrollTop = clamped
      this.lastScrollTop = viewport.scrollTop
      this.commitScrollState()
      return
    }
    if (typeof viewport.scrollTo === 'function') {
      viewport.scrollTo({ top: clamped, behavior: scrollBehavior })
    } else {
      viewport.scrollTop = clamped
    }
    this.scheduleStateCommit()
  }
}

const ScrollerContext = React.createContext<ScrollerContextValue | null>(null)

function useScrollerContext(): ScrollerContextValue {
  const context = React.useContext(ScrollerContext)
  if (!context) throw new Error('useMessageScroller must be used within a MessageScrollerProvider.')
  return context
}

function usePendingDefaultScroll(): boolean {
  const { pendingDefaultScrollStore } = useScrollerContext()
  return React.useSyncExternalStore(
    pendingDefaultScrollStore.subscribe,
    pendingDefaultScrollStore.getSnapshot,
    pendingDefaultScrollStore.getSnapshot,
  )
}

/** 读取对话滚动控制方法，用于跳转顶部、底部或指定消息条目。 */
export function useMessageScroller(): {
  scrollToEnd: (options?: MessageScrollerScrollOptions) => boolean
  scrollToMessage: (messageId: string, options?: MessageScrollerScrollOptions) => boolean
  scrollToStart: (options?: MessageScrollerScrollOptions) => boolean
} {
  const { scrollToEnd, scrollToMessage, scrollToStart } = useScrollerContext()
  return React.useMemo(
    () => ({ scrollToEnd, scrollToMessage, scrollToStart }),
    [scrollToEnd, scrollToMessage, scrollToStart],
  )
}

/** 订阅视口两端是否仍可滚动，驱动回到底部等边缘入口。 */
export function useMessageScrollerScrollable(): MessageScrollerScrollable {
  const { stateStore } = useScrollerContext()
  return React.useSyncExternalStore(stateStore.subscribe, stateStore.getSnapshot, stateStore.getSnapshot)
}

/** 兼容导出可见性订阅 Hook；当前时间线由保壳视口窗口独立驱动挂载。 */
export function useMessageScrollerVisibility(): MessageScrollerVisibilityState {
  const { visibilityStore } = useScrollerContext()
  return React.useSyncExternalStore(
    visibilityStore.subscribe,
    visibilityStore.getSnapshot,
    visibilityStore.getSnapshot,
  )
}

export interface MessageScrollerProviderProps {
  children?: React.ReactNode
  autoScroll?: boolean
  defaultScrollPosition?: MessageScrollerDefaultScrollPosition
  scrollEdgeThreshold?: number
}

/** 对话滚动上下文，统一管理流式吸底、脱离跟随与历史前插锚定。 */
export function MessageScrollerProvider({
  autoScroll = false,
  children,
  defaultScrollPosition = 'end',
  scrollEdgeThreshold = DEFAULT_SCROLL_EDGE_THRESHOLD,
}: MessageScrollerProviderProps) {
  const options: ControllerOptions = { autoScroll, defaultScrollPosition, scrollEdgeThreshold }
  const controllerRef = React.useRef<MessageScrollerController | null>(null)
  controllerRef.current ??= new MessageScrollerController(options)
  const controller = controllerRef.current
  controller.updateOptions(options)

  React.useLayoutEffect(() => {
    controller.syncDefaultScrollPosition()
  }, [controller, defaultScrollPosition])

  React.useLayoutEffect(() => {
    controller.syncAutoScroll()
  }, [autoScroll, controller])

  React.useEffect(() => () => controller.dispose(), [controller])

  return <ScrollerContext.Provider value={controller.context}>{children}</ScrollerContext.Provider>
}

/** 对话滚动根容器。 */
export function MessageScroller({ className, ref, ...props }: React.ComponentProps<'div'>) {
  const { setRootElement } = useScrollerContext()
  const pendingScroll = usePendingDefaultScroll()
  const mergedRef = React.useMemo(() => composeRefs(setRootElement, ref), [setRootElement, ref])
  return (
    <div
      ref={mergedRef}
      data-slot="message-scroller"
      className={cn(
        'group/message-scroller relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background',
        className,
      )}
      {...props}
      {...(pendingScroll ? { 'data-pending-scroll': '' } : null)}
    />
  )
}

export type MessageScrollerViewportProps = React.ComponentProps<'div'> & {
  preserveScrollOnPrepend?: boolean
}

/** 实际滚动视口；支持传入 ref 供选区引用与视口窗口化挂载，并防止触底向下滚轮/按键误脱离吸底。 */
export function MessageScrollerViewport({
  className,
  onWheel,
  onKeyDown,
  onScroll,
  onTouchMove,
  preserveScrollOnPrepend = true,
  ref,
  role,
  tabIndex,
  ...props
}: MessageScrollerViewportProps) {
  const {
    detachAutoScroll,
    handleResize,
    preserveScrollOnPrependRef,
    scrollToEnd,
    setViewportElement,
    syncAfterScroll,
    viewportRef,
  } = useScrollerContext()
  const pendingScroll = usePendingDefaultScroll()
  preserveScrollOnPrependRef.current = preserveScrollOnPrepend
  const mergedRef = React.useMemo(() => composeRefs(setViewportElement, ref), [setViewportElement, ref])

  React.useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport || typeof ResizeObserver === 'undefined') return
    let frame = 0
    const observer = new ResizeObserver(() => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(handleResize)
    })
    observer.observe(viewport)
    return () => {
      window.cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [handleResize, viewportRef])

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (event.deltaY < 0) detachAutoScroll()
    onWheel?.(event)
    if (event.defaultPrevented || event.deltaY < 0) return
    const atBottom = isViewportAtBottom(event.currentTarget)
    // 浏览历史时不遍历事件目标的滚动祖先，避免滚轮频繁触发布局读取。
    if (shouldRestoreFollowBottomOnWheel({ deltaY: event.deltaY, atBottom }) &&
        !hasVerticalScrollableAncestor(event.target, event.currentTarget)) {
      scrollToEnd({ behavior: 'auto' })
    }
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!isEditableTarget(event.target) && UPWARD_SCROLL_KEYS.has(event.key)) {
      detachAutoScroll()
    }
    onKeyDown?.(event)
    if (event.defaultPrevented || isEditableTarget(event.target)) return
    const atBottom = isViewportAtBottom(event.currentTarget)
    if (shouldRestoreFollowBottomOnKeyDown({ key: event.key, atBottom })) {
      scrollToEnd({ behavior: 'auto' })
    }
  }

  return (
    <div
      ref={mergedRef}
      data-slot="message-scroller-viewport"
      role={role ?? 'region'}
      tabIndex={tabIndex ?? 0}
      className={cn(
        'min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain scrollbar-thin focus:outline-none data-pending-scroll:invisible',
        className,
      )}
      onScroll={(event) => {
        syncAfterScroll()
        onScroll?.(event)
      }}
      onWheel={handleWheel}
      onTouchMove={(event) => {
        detachAutoScroll()
        onTouchMove?.(event)
      }}
      onKeyDown={handleKeyDown}
      {...props}
      {...(pendingScroll ? { 'data-pending-scroll': '' } : null)}
    />
  )
}

/** 消息列表内容容器，仅承载带 messageId 的消息项以确保 O(1) 前插锚定准确。 */
export function MessageScrollerContent({
  'aria-relevant': ariaRelevant,
  className,
  ref,
  role,
  ...props
}: React.ComponentProps<'div'>) {
  const { handleContentChange, handleResize, setContentElement } = useScrollerContext()
  const localRef = React.useRef<HTMLDivElement | null>(null)
  const mergedRef = React.useCallback((node: HTMLDivElement | null) => {
    localRef.current = node
    setContentElement(node)
    assignRef(ref, node)
  }, [ref, setContentElement])

  React.useLayoutEffect(() => {
    const content = localRef.current
    if (!content) return
    handleContentChange()
    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => {
      handleContentChange()
    })
    observer.observe(content, { childList: true })
    return () => observer.disconnect()
  }, [handleContentChange])

  React.useEffect(() => {
    const content = localRef.current
    if (!content || typeof ResizeObserver === 'undefined') return
    let frame = 0
    const observer = new ResizeObserver(() => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(handleResize)
    })
    observer.observe(content)
    return () => {
      window.cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [handleResize])

  return (
    <div
      ref={mergedRef}
      data-slot="message-scroller-content"
      role={role ?? 'log'}
      aria-relevant={ariaRelevant ?? 'additions'}
      className={cn('relative flex min-w-0 flex-col gap-6', className)}
      {...props}
    />
  )
}

export type MessageScrollerItemProps = React.ComponentProps<'div'> & {
  messageId?: string
  scrollAnchor?: boolean
}

/** 单条对话轮次外层壳容器；支持透传 ref 给保壳视口窗口进行按需挂载。 */
export function MessageScrollerItem({
  className,
  messageId,
  ref,
  scrollAnchor = false,
  ...props
}: MessageScrollerItemProps) {
  const { registerMessage } = useScrollerContext()
  const previousRef = React.useRef<HTMLDivElement | null>(null)
  const mergedRef = React.useCallback((node: HTMLDivElement | null) => {
    const previous = previousRef.current
    previousRef.current = node
    if (messageId) registerMessage(messageId, node, previous)
    assignRef(ref, node)
  }, [messageId, ref, registerMessage])

  return (
    <div
      ref={mergedRef}
      data-slot="message-scroller-item"
      data-message-id={messageId}
      data-scroll-anchor={scrollAnchor ? 'true' : 'false'}
      className={cn('min-w-0 shrink-0', className)}
      {...props}
    />
  )
}

export type MessageScrollerButtonProps = Omit<React.ComponentProps<'button'>, 'ref'> &
  Pick<React.ComponentProps<typeof Button>, 'variant' | 'size'> & {
    ref?: React.Ref<HTMLButtonElement>
    behavior?: ScrollBehavior
    direction?: MessageScrollerButtonDirection
    render?: React.ReactElement<Record<string, unknown>>
  }

function mergeButtonProps(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue
    const existing = merged[key]
    if (key === 'className') {
      merged[key] = cn(existing as string | undefined, value as string | undefined)
    } else if (/^on[A-Z]/.test(key) && typeof existing === 'function' && typeof value === 'function') {
      merged[key] = (event: { defaultPrevented?: boolean }) => {
        ;(value as (arg: unknown) => void)(event)
        if (!event?.defaultPrevented) (existing as (arg: unknown) => void)(event)
      }
    } else {
      merged[key] = value
    }
  }
  return merged
}

/** 离开底部或顶部时浮现的快捷跳转按钮。 */
export function MessageScrollerButton({
  behavior = 'smooth',
  direction = 'end',
  className,
  children,
  onClick,
  ref,
  render,
  tabIndex,
  type = 'button',
  variant = 'outline',
  size = 'icon',
  ...props
}: MessageScrollerButtonProps) {
  const { scrollToEnd, scrollToStart, stateStore } = useScrollerContext()
  const onClickRef = React.useRef(onClick)
  onClickRef.current = onClick
  const getActive = React.useCallback(() => {
    const snapshot = stateStore.getSnapshot()
    return direction === 'start' ? snapshot.start : snapshot.end
  }, [direction, stateStore])
  const active = React.useSyncExternalStore(stateStore.subscribe, getActive, getActive)

  const handleClick = React.useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    if (!active) return
    onClickRef.current?.(event)
    if (event.defaultPrevented) return
    event.currentTarget.blur()
    if (direction === 'start') scrollToStart({ behavior })
    else scrollToEnd({ behavior })
  }, [active, behavior, direction, scrollToEnd, scrollToStart])

  const defaultLabel = direction === 'end' ? '回到最新' : '回到顶部'
  const buttonProps: Record<string, unknown> = {
    type,
    inert: !active,
    ...(active ? (tabIndex !== undefined ? { tabIndex } : {}) : { tabIndex: -1 }),
    'data-slot': 'message-scroller-button',
    'data-active': active ? 'true' : 'false',
    'data-direction': direction,
    title: props.title ?? defaultLabel,
    'aria-label': props['aria-label'] ?? defaultLabel,
    className: cn(
      'absolute left-1/2 -translate-x-1/2 rounded-full border border-border bg-popover/95 backdrop-blur-md shadow-[var(--shadow-keiko-float)] transition-[translate,scale,opacity,background-color] duration-[var(--duration-keiko-normal)] ease-[var(--ease-keiko-out)] motion-safe:hover:-translate-y-0.5 motion-safe:active:scale-95 motion-reduce:transition-none',
      'data-[active=false]:pointer-events-none data-[active=false]:opacity-0',
      'data-[direction=end]:bottom-4 motion-safe:data-[direction=end]:data-[active=false]:translate-y-2',
      'data-[direction=start]:top-4 motion-safe:data-[direction=start]:data-[active=false]:-translate-y-2 data-[direction=start]:[&_svg]:rotate-180',
      className,
    ),
    onClick: handleClick,
    children: children ?? <ArrowDown aria-hidden="true" className="h-4 w-4" />,
    ...props,
  }

  const target = render ?? <Button variant={variant} size={size} />
  const existingRef = (target.props as { ref?: React.Ref<HTMLButtonElement> }).ref
  const merged = mergeButtonProps(buttonProps, target.props)
  return React.cloneElement(target, { ...merged, ref: composeRefs(existingRef, ref) })
}
