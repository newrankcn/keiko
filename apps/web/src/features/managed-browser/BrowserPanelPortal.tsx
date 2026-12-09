import { useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { ManagedBrowserPanel } from './ManagedBrowserPanel.js'
import type { ComponentProps } from 'react'

/** 仅移动门户容器。React 子树、Canvas、输入状态和画面连接都留在同一个工作台实例中。 */
export function BrowserPanelPortal({ target, ...props }: ComponentProps<typeof ManagedBrowserPanel> & { target: HTMLElement | null }) {
  const [container] = useState(() => {
    const node = document.createElement('div')
    node.className = 'h-full min-h-0 w-full'
    return node
  })
  useLayoutEffect(() => {
    target?.appendChild(container)
    return () => container.remove()
  }, [target, container])
  return createPortal(<ManagedBrowserPanel {...props} />, container)
}
