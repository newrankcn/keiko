import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { ConversationPane } from '../src/features/conversation/ConversationPane.js'
import { AppFrame } from '../src/features/layout/AppFrame.js'
import { BottomPanel } from '../src/features/layout/BottomPanel.js'
import { TerminalPanel, useTerminalWorkspace } from '../src/features/terminal/TerminalPanel.js'
import { TooltipProvider } from '../src/ui/tooltip.js'

type TerminalOptions = Parameters<typeof useTerminalWorkspace>[0]
const noop = () => undefined

function WorkbenchLayout(options: TerminalOptions) {
  const terminal = useTerminalWorkspace(options)
  return createElement(AppFrame, {
    left: createElement('nav', null, '左侧栏'),
    header: createElement('header', null, '会话顶栏'),
    main: createElement(ConversationPane, { timeline: '消息', composer: '输入' }),
    bottom: { open: terminal.visible, onClose: noop, renderContent: terminal.renderContent },
    right: createElement('aside', null, '右侧栏'),
    overlay: null,
  })
}

function renderWorkbench(options: Partial<TerminalOptions> = {}) {
  return renderToStaticMarkup(createElement(WorkbenchLayout, {
    owner: 'user:admin', target: { agentId: 'main', path: '/project' }, canCreate: true,
    panelOpen: false, onPanelOpenChange: noop, ...options,
  }))
}

it('底部面板独立于会话内容，首次展开提供新建按钮而没有终端标签', () => {
  const html = renderWorkbench({ panelOpen: true })
  const panel = html.match(/<section id="workbench-bottom-panel"[^>]*>.*?<\/section>/)?.[0] ?? ''
  expect(html).toMatch(/<nav>左侧栏<\/nav>.*?<header>会话顶栏<\/header>.*?<main[^>]*>消息输入<\/main>.*?<section id="workbench-bottom-panel"/)
  expect(html).toContain(`${panel}</div></div><aside>右侧栏</aside>`)
  expect(panel).not.toContain('hidden=""')
  expect(panel).toContain('aria-label="调整底部面板高度"')
  expect(panel).toContain('aria-label="最大化底部面板"')
  expect(panel).toContain('aria-label="收起底部面板"')
  expect(panel).toContain('新建终端</button>')
  expect(panel).not.toMatch(/role="tab(list|panel)?"/)
})

it('面板默认收起，无可用工作区时不展示终端内容', () => {
  for (const options of [{}, { panelOpen: true, target: null }, { panelOpen: true, owner: undefined }]) {
    const html = renderWorkbench(options)
    expect(html).toMatch(/<section id="workbench-bottom-panel"[^>]* hidden=""/)
    expect(html).not.toContain('新建终端')
  }
})

it('暂时无法新建终端时，打开的空面板仍保留，但新建按钮不可用', () => {
  const html = renderWorkbench({ panelOpen: true, canCreate: false })
  expect(html).not.toMatch(/<section id="workbench-bottom-panel"[^>]* hidden=""/)
  expect(html).toContain('当前无法新建终端。')
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*?新建终端<\/button>/)
})

it('会话在终端内容右侧纵向排列，切换或收起只改变模拟器的可见性', () => {
  const target = { agentId: 'main', path: '/project' }
  const tabs = [1, 2].map(id => ({ id, target }))

  for (const [active, visible] of [[1, true], [2, true], [2, false]] as const) {
    const group = { tabs, active }
    const html = renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(TerminalPanel, {
      group, groups: new Map([['project', group]]), visible, add: noop, layoutActions: null, activate: noop, close: noop,
    }) }))
    const list = html.match(/<div role="tablist"[^>]*>/)?.[0] ?? ''
    expect(list).toContain('aria-orientation="vertical"')

    for (const { id } of tabs) {
      const selected = visible && id === active
      const tab = html.match(new RegExp(`<button[^>]*aria-controls="terminal-surface-${id}"[^>]*>`))?.[0] ?? ''
      const surface = html.match(new RegExp(`<div id="terminal-surface-${id}"[^>]*>`))?.[0] ?? ''
      expect(tab).toContain(`aria-selected="${selected}"`)
      expect(tab).toContain(`tabindex="${selected ? 0 : -1}"`)
      expect(surface).toContain('role="tabpanel"')
      expect(surface.includes('hidden=""')).toBe(!selected)
      expect(html.indexOf(surface)).toBeLessThan(html.indexOf(list))
      expect(html.indexOf(tab)).toBeGreaterThan(html.indexOf(list))
      expect(html).toContain(`aria-label="关闭终端 ${id}"`)
    }
  }
})

it('最大化后隐藏分隔条，保留还原和收起操作', () => {
  const html = renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(BottomPanel, {
    open: true, maximized: true, onClose: noop, onToggleMaximized: noop, renderContent: actions => actions,
  }) }))
  expect(html).not.toContain('role="separator"')
  expect(html).toContain('aria-label="还原底部面板"')
  expect(html).toContain('aria-label="收起底部面板"')
})
