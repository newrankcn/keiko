import { useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ComponentProps } from 'react'
import { ManagedBrowserPanel } from './ManagedBrowserPanel.js'

/** 仅搬运单一门户容器，使浏览器面板、Canvas 与画面连接在侧栏和展开大视图间无断连切换。 */
export function BrowserPanelPortal({ target, ...props }: ComponentProps<typeof ManagedBrowserPanel> & {
  target: HTMLElement | null
}) {
  const [container] = useState(() => {
    const node = document.createElement('div')
    node.className = 'h-full min-h-0 w-full'
    return node
  })

  useLayoutEffect(() => {
    if (!target) return
    target.appendChild(container)
    return () => {
      if (container.parentNode === target) target.removeChild(container)
    }
  }, [target, container])

  return createPortal(<ManagedBrowserPanel {...props} />, container)
}
