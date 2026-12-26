import { useRef, useState } from 'react'
import { SIDEBAR_RESIZE_STEP } from '../../models/layout/sidebar-width.js'

export interface SidebarResizeHandleProps {
  /** 所属侧栏方向：left 表示手柄位于容器右边缘，right 表示位于左边缘。 */
  side: 'left' | 'right'
  label: string
  value: number
  min: number
  max: number
  step?: number
  onChange: (width: number) => void
  onCommit?: (width: number) => void
  onCancel?: () => void
}

interface ResizeDragState {
  pointerId: number
  startX: number
  startWidth: number
}

/** 侧栏垂直拖拽分隔条：支持 Pointer Capture 拖拽与键盘方向键微调，左右侧栏共用。 */
export function SidebarResizeHandle({
  side,
  label,
  value,
  min,
  max,
  step = SIDEBAR_RESIZE_STEP,
  onChange,
  onCommit,
  onCancel,
}: SidebarResizeHandleProps) {
  const drag = useRef<ResizeDragState | null>(null)
  const [dragging, setDragging] = useState(false)

  const clamp = (width: number) => Math.min(max, Math.max(min, Math.round(width)))
  const computeWidth = (state: ResizeDragState, clientX: number) => {
    const delta = side === 'left' ? clientX - state.startX : state.startX - clientX
    return clamp(state.startWidth + delta)
  }

  return (
    <div
      role="separator"
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      tabIndex={0}
      className={`desktop-no-drag absolute inset-y-0 ${side === 'left' ? '-right-1' : '-left-1'} z-20 w-2 touch-none cursor-col-resize select-none focus-visible:outline-none ${
        dragging ? 'bg-primary/20' : 'hover:bg-primary/20 focus-visible:bg-primary/20'
      }`}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: value }
        setDragging(true)
      }}
      onPointerMove={(event) => {
        const current = drag.current
        if (!current || current.pointerId !== event.pointerId) return
        onChange(computeWidth(current, event.clientX))
      }}
      onPointerUp={(event) => {
        const current = drag.current
        if (!current || current.pointerId !== event.pointerId) return
        const finalWidth = computeWidth(current, event.clientX)
        drag.current = null
        setDragging(false)
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId)
        }
        onChange(finalWidth)
        onCommit?.(finalWidth)
      }}
      onPointerCancel={() => {
        if (!drag.current) return
        drag.current = null
        setDragging(false)
        onCancel?.()
      }}
      onLostPointerCapture={() => {
        if (!drag.current) return
        drag.current = null
        setDragging(false)
        onCancel?.()
      }}
      onKeyDown={(event) => {
        const widths: Record<string, number> = {
          ArrowLeft: side === 'left' ? value - step : value + step,
          ArrowRight: side === 'left' ? value + step : value - step,
          Home: min,
          End: max,
        }
        const target = widths[event.key]
        if (target === undefined) return
        event.preventDefault()
        const nextWidth = clamp(target)
        onChange(nextWidth)
        onCommit?.(nextWidth)
      }}
    />
  )
}
