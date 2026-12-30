import { isRunTerminalStatus } from '@keiko/protocol/domain'
import type { ConversationRunView } from '@keiko/protocol/gateway'
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type RefObject } from 'react'
import type { LocalConversationMessage } from '../../models/conversation/conversation-submission.js'

const VIEWPORT_BUFFER_PX = 1200
const UNMOUNT_DELAY_MS = 400
const BUSY_RECHECK_DELAY_MS = 1000
/** 首屏尾部默认常驻挂载的轮次数，确保打开会话定位尾部与编辑末条消息时零闪烁。 */
const INITIAL_TAIL_MOUNT_COUNT = 4

export type TimelineWindowRow =
  | { key: string; view: ConversationRunView }
  | { key: string; message: Exclude<LocalConversationMessage, { status: 'linked' }> }

/**
 * 为长对话时间线维护保壳视口挂载窗口：保留外层 MessageScrollerItem 壳节点以兼容历史前插保位，
 * 仅对视口上下 ±1200px 缓冲区之外且未受保护的历史 Run 延迟卸载重型子树并缓存卸载前实测高度。
 */
export class ConversationRenderWindow {
  private readonly elements = new Map<string, HTMLElement>()
  private readonly intersectingIds = new Set<string>()
  private readonly mountedIds = new Set<string>()
  private readonly heights = new Map<string, number>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly unmountTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private pinnedIds: ReadonlySet<string> = new Set()
  private viewport: HTMLElement | null = null
  private observer: IntersectionObserver | null = null

  /** 绑定或切换滚动视口，并以当前视口作为 IntersectionObserver 根容器。 */
  setViewport(viewport: HTMLElement | null): void {
    if (this.viewport === viewport) return
    this.viewport = viewport
    this.observer?.disconnect()
    this.observer = null
    if (!viewport || typeof IntersectionObserver === 'undefined') return
    this.observer = new IntersectionObserver(this.handleEntries, {
      root: viewport,
      rootMargin: `${VIEWPORT_BUFFER_PX}px 0px ${VIEWPORT_BUFFER_PX}px 0px`,
      threshold: 0,
    })
    for (const element of this.elements.values()) {
      this.observer.observe(element)
    }
  }

  /** 更新必须保持挂载的条目集合（尾部最近轮次、活动 Run 与本地气泡）；移出且在屏外时延迟卸载。 */
  setPinnedIds(next: ReadonlySet<string>): void {
    const previous = this.pinnedIds
    this.pinnedIds = next
    for (const id of next) {
      if (!previous.has(id)) {
        this.cancelUnmount(id)
        this.mount(id)
      }
    }
    for (const id of previous) {
      if (!next.has(id) && !this.intersectingIds.has(id)) {
        this.scheduleUnmount(id, UNMOUNT_DELAY_MS)
      }
    }
  }

  /** 注册或注销条目的外层 DOM 壳节点，用于可见性观测与卸载前高度测量。 */
  register(id: string, element: HTMLElement | null): void {
    const previous = this.elements.get(id)
    if (previous === element) return
    if (previous) {
      this.observer?.unobserve(previous)
      this.elements.delete(id)
      this.intersectingIds.delete(id)
    }
    if (element) {
      element.dataset.renderWindowId = id
      this.elements.set(id, element)
      this.observer?.observe(element)
    } else {
      this.cancelUnmount(id)
    }
  }

  /** 返回指定条目当前是否应挂载完整内容。 */
  isMounted(id: string): boolean {
    if (typeof IntersectionObserver === 'undefined') return true
    return this.pinnedIds.has(id) || this.mountedIds.has(id)
  }

  /** 订阅单条目的挂载状态变更，避免滚动时触发整个时间线重渲染。 */
  subscribe(id: string, listener: () => void): () => void {
    let bucket = this.listeners.get(id)
    if (!bucket) {
      bucket = new Set()
      this.listeners.set(id, bucket)
    }
    bucket.add(listener)
    return () => {
      const current = this.listeners.get(id)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.listeners.delete(id)
    }
  }

  /** 返回卸载占位高度：优先使用卸载前实测高度，从未挂载过时返回按轮次内容估算的高度。 */
  getPlaceholderHeight(row: TimelineWindowRow): number {
    return this.heights.get(row.key) ?? estimateTimelineRowHeight(row)
  }

  /** 释放观察器、定时器与缓存的高度表。 */
  dispose(): void {
    this.observer?.disconnect()
    this.observer = null
    this.viewport = null
    for (const timer of this.unmountTimers.values()) clearTimeout(timer)
    this.unmountTimers.clear()
    this.elements.clear()
    this.intersectingIds.clear()
    this.mountedIds.clear()
    this.heights.clear()
    this.listeners.clear()
  }

  private readonly handleEntries: IntersectionObserverCallback = (entries) => {
    for (const entry of entries) {
      const id = (entry.target as HTMLElement).dataset.renderWindowId
      if (!id) continue
      if (entry.isIntersecting) {
        this.intersectingIds.add(id)
        this.cancelUnmount(id)
        this.mount(id)
      } else {
        this.intersectingIds.delete(id)
        if (!this.pinnedIds.has(id)) {
          this.scheduleUnmount(id, UNMOUNT_DELAY_MS)
        }
      }
    }
  }

  private mount(id: string): void {
    if (this.mountedIds.has(id)) return
    this.mountedIds.add(id)
    this.notify(id)
  }

  private scheduleUnmount(id: string, delayMs: number): void {
    if (!this.mountedIds.has(id) || this.unmountTimers.has(id)) return
    const timer = setTimeout(() => {
      this.unmountTimers.delete(id)
      if (this.intersectingIds.has(id) || this.pinnedIds.has(id)) return
      const element = this.elements.get(id)
      if (element && hasProtectedInteraction(element)) {
        this.scheduleUnmount(id, BUSY_RECHECK_DELAY_MS)
        return
      }
      if (element?.isConnected) {
        const measured = element.getBoundingClientRect().height
        if (measured > 0) this.heights.set(id, measured)
      }
      if (this.mountedIds.delete(id)) this.notify(id)
    }, delayMs)
    this.unmountTimers.set(id, timer)
  }

  private cancelUnmount(id: string): void {
    const timer = this.unmountTimers.get(id)
    if (timer === undefined) return
    clearTimeout(timer)
    this.unmountTimers.delete(id)
  }

  private notify(id: string): void {
    const bucket = this.listeners.get(id)
    if (!bucket) return
    for (const listener of bucket) listener()
  }
}

/** 存在编辑态、活跃文本选区或内部元素持有焦点时延后卸载，避免打断划词引用与消息编辑。 */
function hasProtectedInteraction(element: HTMLElement): boolean {
  if (element.querySelector('[data-editing-user-message]')) return true
  const active = document.activeElement
  if (active instanceof HTMLElement && active !== document.body && element.contains(active)) {
    return true
  }
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false
  const anchor = selection.anchorNode
  const focus = selection.focusNode
  return Boolean((anchor && element.contains(anchor)) || (focus && element.contains(focus)))
}

/** 每行以最高的卡片估算，文件卡不占图片缩略图的高度。 */
function attachmentHeight(items: readonly { kind: string }[] = []): number {
  let height = 0
  for (let start = 0; start < items.length; start += 3) {
    height += items.slice(start, start + 3).some((item) => item.kind === 'image') ? 124 : 56
  }
  return height
}

/** 为尚未挂载过的视口外历史轮次估算占位高度，减少向上滚动进入缓冲区时的高度修正幅度。 */
export function estimateTimelineRowHeight(row: TimelineWindowRow): number {
  if ('message' in row) {
    const textLines = Math.ceil(row.message.input.length / 45)
    const attachmentsHeight = attachmentHeight(row.message.attachments)
    return Math.min(360, Math.max(120, 96 + textLines * 22 + attachmentsHeight))
  }
  const { view } = row
  const userLength = view.run.input.length
  const userHeight = Math.min(240, Math.max(68, 48 + Math.ceil(userLength / 45) * 22))
  const attachmentsHeight = attachmentHeight(view.run.attachments)
  let textLength = view.interruptedText?.length ?? 0
  let processCount = 0
  for (const block of view.blocks) {
    if (block.type === 'text') textLength += block.text.length
    else if (block.type === 'tool' || block.type === 'reasoning') processCount += 1
  }
  const replyHeight = Math.min(540, Math.max(64, 48 + Math.ceil(textLength / 65) * 24))
  const processHeight = Math.min(180, processCount * 32)
  return Math.min(960, Math.max(160, userHeight + attachmentsHeight + replyHeight + processHeight))
}

/** 为单会话时间线管理 ConversationRenderWindow 生命周期、尾部常驻集合与视口绑定。 */
export function useConversationRenderWindow(
  viewport: RefObject<HTMLDivElement | null>,
  rows: readonly TimelineWindowRow[],
) {
  const [renderWindow] = useState(() => new ConversationRenderWindow())

  useEffect(() => {
    if (viewport.current) renderWindow.setViewport(viewport.current)
    return () => renderWindow.dispose()
  }, [renderWindow, viewport])

  const attachViewport = useCallback((node: HTMLDivElement | null) => {
    viewport.current = node
    renderWindow.setViewport(node)
  }, [renderWindow, viewport])

  const pinnedIds = useMemo(() => {
    const pinned = new Set<string>()
    const tailStart = Math.max(0, rows.length - INITIAL_TAIL_MOUNT_COUNT)
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!
      if (index >= tailStart || 'message' in row || !isRunTerminalStatus(row.view.run.status)) {
        pinned.add(row.key)
      }
    }
    return pinned
  }, [rows])

  useLayoutEffect(() => {
    renderWindow.setPinnedIds(pinnedIds)
  }, [renderWindow, pinnedIds])

  return { renderWindow, attachViewport, pinnedIds }
}
