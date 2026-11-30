import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

/** 渐隐高度：约等于一行工具记录，既能示意“还有更多”又不吞掉整行内容。 */
const FADE = '2rem'

interface ScrollFadeProps {
  children: ReactNode
  /** 视口自身的类，用于限高、边框和内边距，例如 `max-h-80 border-l pl-3`。 */
  className?: string
  /** 内容层的排版类，例如行间距；间距必须写在这一层，否则被包裹层吃掉。 */
  contentClassName?: string
}

/** 只在仍被遮住的一侧渐隐，已到顶或已到底的方向保持清晰，避免误导滚动方向。 */
function maskImage({ top, bottom }: { top: boolean; bottom: boolean }): string | undefined {
  if (!top && !bottom) return undefined
  const start = top ? `transparent, black ${FADE}` : 'black'
  const end = bottom ? `black calc(100% - ${FADE}), transparent` : 'black'
  return `linear-gradient(to bottom, ${start}, ${end})`
}

/**
 * 限高滚动容器：内容超出后在容器内滚动，并用渐隐代替截断，提示下方仍有记录。
 *
 * 约束与边界：
 * - 滚动只发生在本容器内，`overscroll-contain` 阻止滚动传给外层对话列表；
 * - 边界状态只在布尔值变化时更新，滚动过程中不每帧重渲染；
 * - 工具记录会持续追加、详情展开也会改变高度，因此用尺寸观察而不是挂载时测量一次；
 * - 未超出限高时不加遮罩，容器按内容自然高度显示。
 */
export function ScrollFade({ children, className = '', contentClassName = '' }: ScrollFadeProps) {
  const viewport = useRef<HTMLDivElement | null>(null)
  const [edges, setEdges] = useState({ top: false, bottom: false })
  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const measure = () => {
      const top = element.scrollTop > 1
      const bottom = element.scrollTop + element.clientHeight < element.scrollHeight - 1
      setEdges((current) => (current.top === top && current.bottom === bottom ? current : { top, bottom }))
    }
    measure()
    element.addEventListener('scroll', measure, { passive: true })
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    if (element.firstElementChild) observer.observe(element.firstElementChild)
    return () => {
      element.removeEventListener('scroll', measure)
      observer.disconnect()
    }
  }, [])
  const mask = maskImage(edges)
  return <div ref={viewport} data-scroll-fade=""
    className={`overflow-y-auto overscroll-contain [scrollbar-width:thin] ${className}`}
    style={mask ? { maskImage: mask, WebkitMaskImage: mask } : undefined}>
    <div className={contentClassName}>{children}</div>
  </div>
}
