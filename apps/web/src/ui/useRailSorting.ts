import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react'

interface RailDrag {
  id: string
  group: string
  pointerId: number
  startX: number
  startY: number
  x: number
  y: number
  active: boolean
  root: HTMLElement
  viewport: HTMLElement | null
  targetId: string | null
  placement: 'before' | 'after'
}

/** 侧栏手柄排序：鼠标与触摸共用 Pointer Capture，只在同组松手时提交，取消不写偏好。 */
export function useRailSorting(
  onMove: (sourceId: string, targetId: string, placement: 'before' | 'after', group: string) => void,
) {
  const drag = useRef<RailDrag | null>(null)
  const [preview, setPreview] = useState<Pick<RailDrag, 'id' | 'group' | 'targetId' | 'placement'> | null>(null)

  const cancel = useCallback(() => {
    drag.current = null
    setPreview(null)
  }, [])
  const updateTarget = useCallback(() => {
    const current = drag.current
    if (!current?.active) return
    const row = document.elementFromPoint(current.x, current.y)?.closest<HTMLElement>('[data-rail-sort-id]')
    const valid = row && current.root.contains(row) && row.dataset.railSortGroup === current.group &&
      row.dataset.railSortId !== current.id
    current.targetId = valid ? row.dataset.railSortId ?? null : null
    current.placement = valid && current.y >= row.getBoundingClientRect().top + row.offsetHeight / 2
      ? 'after' : 'before'
    setPreview((previous) => previous?.id === current.id && previous.group === current.group &&
      previous.targetId === current.targetId && previous.placement === current.placement
      ? previous
      : { id: current.id, group: current.group, targetId: current.targetId, placement: current.placement })
  }, [])

  const dragging = preview !== null
  useEffect(() => {
    if (!dragging) return
    let frame: number
    const scroll = () => {
      const current = drag.current
      if (!current?.active) return
      const viewport = current.viewport
      if (viewport) {
        const bounds = viewport.getBoundingClientRect()
        const within = current.x >= bounds.left && current.x <= bounds.right &&
          current.y >= bounds.top - 24 && current.y <= bounds.bottom + 24
        const delta = !within ? 0 : current.y < bounds.top + 28 ? -6 : current.y > bounds.bottom - 28 ? 6 : 0
        if (delta) {
          viewport.scrollTop += delta
          updateTarget()
        }
      }
      frame = requestAnimationFrame(scroll)
    }
    frame = requestAnimationFrame(scroll)
    return () => cancelAnimationFrame(frame)
  }, [dragging, updateTarget])

  return {
    getItemProps: (id: string, group: string) => ({
      'data-rail-sort-id': id,
      'data-rail-sort-group': group,
      style: {
        ...(preview?.id === id && preview.group === group ? { opacity: 0.45 } : {}),
        ...(preview?.targetId === id && preview.group === group
          ? { boxShadow: `0 ${preview.placement === 'before' ? '-2px' : '2px'} 0 var(--brand-accent)` } : {}),
      },
    }),
    getHandleProps: (id: string, group: string) => ({
      onClick: (event: MouseEvent) => event.stopPropagation(),
      onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
        if (event.button !== 0 || !event.isPrimary) return
        const root = event.currentTarget.closest<HTMLElement>('[data-rail-sort-root]')
        if (!root) return
        event.preventDefault()
        event.stopPropagation()
        event.currentTarget.focus()
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = {
          id, group, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
          x: event.clientX, y: event.clientY, active: false, root,
          viewport: event.currentTarget.closest<HTMLElement>('[data-radix-scroll-area-viewport]'),
          targetId: null, placement: 'before',
        }
      },
      onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
        const current = drag.current
        if (!current || current.pointerId !== event.pointerId) return
        current.x = event.clientX
        current.y = event.clientY
        current.active ||= Math.hypot(current.x - current.startX, current.y - current.startY) >= 4
        updateTarget()
      },
      onPointerUp: (event: PointerEvent<HTMLButtonElement>) => {
        const current = drag.current
        if (!current || current.pointerId !== event.pointerId) return
        current.x = event.clientX
        current.y = event.clientY
        updateTarget()
        cancel()
        if (current.active && current.targetId) onMove(current.id, current.targetId, current.placement, current.group)
      },
      onPointerCancel: () => cancel(),
      onLostPointerCapture: () => cancel(),
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.key === 'Escape' && drag.current) {
          event.preventDefault()
          event.stopPropagation()
          cancel()
          return
        }
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault()
        event.stopPropagation()
        if (drag.current) return
        const root = event.currentTarget.closest('[data-rail-sort-root]')
        const rows = Array.from(root?.querySelectorAll<HTMLElement>('[data-rail-sort-id]') ?? [])
          .filter((row) => row.dataset.railSortGroup === group)
        const index = rows.findIndex((row) => row.dataset.railSortId === id)
        const target = rows[index + (event.key === 'ArrowUp' ? -1 : 1)]
        if (index >= 0 && target?.dataset.railSortId) {
          onMove(id, target.dataset.railSortId, event.key === 'ArrowUp' ? 'before' : 'after', group)
        }
      },
    }),
  }
}
