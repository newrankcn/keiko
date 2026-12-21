import type { ComponentProps, KeyboardEvent, WheelEvent } from 'react'
import {
  MessageScroller as MessageScrollerPrimitive,
  useMessageScroller,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility,
} from '@shadcn/react/message-scroller'
import { ArrowDown } from 'lucide-react'
import {
  isViewportAtBottom,
  shouldRestoreFollowBottomOnKeyDown,
  shouldRestoreFollowBottomOnWheel,
} from '../models/conversation/message-scroll.js'
import { Button } from './button.js'
import { cn } from './utils.js'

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

/** 对话滚动上下文，统一管理流式吸底、脱离跟随与历史前插锚定。 */
export function MessageScrollerProvider(
  props: ComponentProps<typeof MessageScrollerPrimitive.Provider>,
) {
  return <MessageScrollerPrimitive.Provider {...props} />
}

/** 对话滚动根容器。 */
export function MessageScroller({
  className,
  ...props
}: ComponentProps<typeof MessageScrollerPrimitive.Root>) {
  return (
    <MessageScrollerPrimitive.Root
      data-slot="message-scroller"
      className={cn(
        'group/message-scroller relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background',
        className,
      )}
      {...props}
    />
  )
}

/** 实际滚动视口；支持传入 ref 供选区引用等宿主能力挂载，并防止触底向下滚轮/按键误脱离吸底。 */
export function MessageScrollerViewport({
  className,
  onWheel,
  onKeyDown,
  ...props
}: ComponentProps<typeof MessageScrollerPrimitive.Viewport>) {
  const { scrollToEnd } = useMessageScroller()

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    onWheel?.(event)
    if (event.defaultPrevented || event.deltaY < 0) return
    const atBottom = isViewportAtBottom(event.currentTarget)
    // 浏览历史时不遍历事件目标的滚动祖先，避免滚轮频繁触发布局读取。
    if (shouldRestoreFollowBottomOnWheel({ deltaY: event.deltaY, atBottom }) &&
        !hasVerticalScrollableAncestor(event.target, event.currentTarget)) {
      scrollToEnd({ behavior: 'auto' })
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event)
    if (event.defaultPrevented || isEditableTarget(event.target)) return
    const atBottom = isViewportAtBottom(event.currentTarget)
    if (shouldRestoreFollowBottomOnKeyDown({ key: event.key, atBottom })) {
      scrollToEnd({ behavior: 'auto' })
    }
  }

  return (
    <MessageScrollerPrimitive.Viewport
      data-slot="message-scroller-viewport"
      className={cn(
        'min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain scrollbar-thin focus:outline-none data-pending-scroll:invisible',
        className,
      )}
      onWheel={handleWheel}
      onKeyDown={handleKeyDown}
      {...props}
    />
  )
}

/** 消息列表内容容器，仅承载带 messageId 的消息项以确保前插锚定准确。 */
export function MessageScrollerContent({
  className,
  ...props
}: ComponentProps<typeof MessageScrollerPrimitive.Content>) {
  return (
    <MessageScrollerPrimitive.Content
      data-slot="message-scroller-content"
      className={cn('flex min-w-0 flex-col gap-6', className)}
      {...props}
    />
  )
}

/** 单条对话轮次容器。 */
export function MessageScrollerItem({
  className,
  scrollAnchor = false,
  ...props
}: ComponentProps<typeof MessageScrollerPrimitive.Item>) {
  return (
    <MessageScrollerPrimitive.Item
      data-slot="message-scroller-item"
      scrollAnchor={scrollAnchor}
      className={cn('min-w-0 shrink-0', className)}
      {...props}
    />
  )
}

/** 离开底部或顶部时浮现的快捷跳转按钮。 */
export function MessageScrollerButton({
  direction = 'end',
  className,
  children,
  render,
  variant = 'outline',
  size = 'icon',
  ...props
}: ComponentProps<typeof MessageScrollerPrimitive.Button> &
  Pick<ComponentProps<typeof Button>, 'variant' | 'size'>) {
  const defaultLabel = direction === 'end' ? '回到最新' : '回到顶部'
  return (
    <MessageScrollerPrimitive.Button
      data-slot="message-scroller-button"
      data-direction={direction}
      direction={direction}
      title={props.title ?? defaultLabel}
      aria-label={props['aria-label'] ?? defaultLabel}
      className={cn(
        'absolute left-1/2 -translate-x-1/2 rounded-full border border-border bg-popover/95 backdrop-blur-md shadow-[var(--shadow-keiko-float)] transition-[transform,translate,scale,opacity,background-color] duration-200 ease-[var(--ease-keiko-out)] hover:-translate-y-0.5 active:scale-95 motion-reduce:transition-none',
        'data-[active=false]:pointer-events-none data-[active=false]:scale-95 data-[active=false]:opacity-0',
        'data-[active=true]:translate-y-0 data-[active=true]:scale-100 data-[active=true]:opacity-100',
        'data-[direction=end]:bottom-4 data-[direction=end]:data-[active=false]:translate-y-4',
        'data-[direction=start]:top-4 data-[direction=start]:data-[active=false]:-translate-y-4 data-[direction=start]:[&_svg]:rotate-180',
        className,
      )}
      render={render ?? <Button variant={variant} size={size} />}
      {...props}
    >
      {children ?? <ArrowDown aria-hidden="true" className="h-4 w-4" />}
    </MessageScrollerPrimitive.Button>
  )
}

export {
  useMessageScroller,
  useMessageScrollerScrollable,
  useMessageScrollerVisibility,
}
