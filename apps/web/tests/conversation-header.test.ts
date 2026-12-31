import { createElement, type ComponentProps, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@keiko/protocol/domain'
import type { ConversationContextUsage } from '@keiko/protocol/gateway'
import { ConversationHeader } from '../src/features/conversation/ConversationHeader.js'
import { appStore } from '../src/models/workspace/app-store.js'
import { TooltipProvider } from '../src/ui/tooltip.js'

vi.mock('../src/models/gateway/api.js', () => ({
  getGatewayInstanceId: () => undefined,
  downloadSessionDiagnostics: vi.fn(),
}))

// Radix 菜单内容只渲染在浏览器浮层里；换成普通元素后才能在静态渲染中核对菜单条目。
vi.mock('../src/ui/dropdown-menu.js', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => createElement('div', { role: 'menu' }, children),
  DropdownMenuItem: ({ children, 'aria-expanded': expanded }: { children?: ReactNode; 'aria-expanded'?: boolean }) =>
    createElement('div', { role: 'menuitem', 'aria-expanded': expanded }, children),
  DropdownMenuSeparator: () => createElement('div', { role: 'separator' }),
}))

const session: Session = {
  id: 'header-session', sessionKey: 'agent:main:keiko:desktop:local:header-session', agentId: 'main', projectId: null,
  title: '发送后的正式标题', mode: 'normal', status: 'active', createdAt: '2026-01-01T00:00:00.000Z',
}
const noop = () => undefined
const defaults: ComponentProps<typeof ConversationHeader> = {
  isNarrow: false, onOpenSidebar: noop, currentSession: session, onRename: async () => undefined,
  handleResumeRun: noop, isGatewayHealthy: true, prepareGatewayAndInitialize: noop,
  fileManagerAvailable: true, gitAvailable: true, browserAvailable: true, terminalOpen: false, onToggleTerminal: noop,
  bottomPanelOpen: false, onToggleBottomPanel: noop,
  rightSidebarOpen: false, activeBuiltinPage: null, onToggleBuiltinTab: noop, onToggleDetails: noop,
}

/** 检查首部宽度约束，而不是依赖状态徽章内部的元素结构。 */
function headerSlot(html: string, name: string): string {
  return html.match(new RegExp(`<div data-slot="conversation-header-${name}"[^>]*>`))?.[0] ?? ''
}

/** 菜单条目按出现顺序拆开，便于核对入口和展开状态。 */
function menuItems(html: string): string[] {
  return html.split('<div role="menuitem"').slice(1)
}

function menuItemLabels(html: string): string[] {
  return menuItems(html).map((item) => item.match(/<span>([^<]+)/)?.[1] ?? '')
}

function renderHeader(props: Partial<ComponentProps<typeof ConversationHeader>> = {}) {
  return renderToStaticMarkup(createElement(TooltipProvider, {}, createElement(ConversationHeader, { ...defaults, ...props })))
}

const contextUsage: ConversationContextUsage = {
  contextTokens: null, contextWindow: 100, measurement: null, inputTokens: null,
  cacheReadTokens: null, cacheWriteTokens: null, totalInputTokens: null, totalCacheReadTokens: null, modelCalls: 0,
}

describe('会话顶栏的发送状态', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('空闲、准备、执行和等待回答共用定宽槽，不改变标题', () => {
    const idle = renderHeader()
    const slot = headerSlot(idle, 'status')
    expect(slot).toContain('size-7 shrink-0')
    expect(idle).toContain(`${slot}<div role="status"></div>`)

    const states = [['pending', '准备中'], ['running', '执行中'], ['waiting_approval', '待审批'], ['waiting_input', '等待回答']] as const
    for (const [runStatus, label] of states) {
      const html = renderHeader({ runStatus })
      expect(headerSlot(html, 'status')).toBe(slot)
      expect(html).toContain(`>${label}</span>`)
      expect(html).toContain(`>${session.title}</span>`)
    }
  })

  it('断线和中断在原槽位提供各自的操作', () => {
    const slot = headerSlot(renderHeader(), 'status')
    const disconnected = renderHeader({ isGatewayHealthy: false, runStatus: 'running' })
    const interrupted = renderHeader({ runStatus: 'interrupted' })

    expect(headerSlot(disconnected, 'status')).toBe(slot)
    expect(disconnected).toContain('aria-label="网关未连接 · 重试连接"')
    expect(disconnected).not.toContain('>执行中</span>')
    expect(headerSlot(interrupted, 'status')).toBe(slot)
    expect(interrupted).toContain('aria-label="任务已中断 · 恢复执行"')
  })

  it('会话工具收进更多操作菜单，顶栏不再单独展示入口', () => {
    const draft = renderHeader({ currentSession: null })
    const created = renderHeader({ runStatus: 'pending' })
    for (const html of [draft, created]) {
      for (const label of ['计划文档', '工作区终端', '文件管理器', '文件变更', 'Git', '浏览器', '执行链路', '会话工具']) {
        expect(html).not.toContain(`aria-label="${label}"`)
      }
      expect(html).toContain('aria-label="更多会话操作"')
      expect(html).not.toContain('aria-label="刷新状态与消息"')
      expect(html).toContain('aria-label="打开右侧栏"')
    }
    expect(draft).toContain('新对话')
    expect(menuItemLabels(created)).toEqual(['工作区终端', '文件管理器', 'Git', '浏览器', '执行链路', '导出会话 JSON'])
    expect(menuItemLabels(draft)).toEqual(['工作区终端', '文件管理器', 'Git', '浏览器', '执行链路'])
    expect(created).toContain('role="separator"')
    expect(draft).not.toContain('role="separator"')
    expect(headerSlot(draft, 'session-actions')).toContain('class="size-7 shrink-0"')
    expect(headerSlot(created, 'session-actions')).toBe(headerSlot(draft, 'session-actions'))
  })

  it('独立标记底部面板的显隐，不把打开空面板当成启动终端', () => {
    const closed = renderHeader().match(/<button[^>]*aria-label="展开底部面板"[^>]*>/)?.[0]
    expect(closed).toContain('aria-controls="workbench-bottom-panel"')
    expect(closed).toContain('aria-expanded="false"')

    const open = renderHeader({ bottomPanelOpen: true })
    const button = open.match(/<button[^>]*aria-label="收起底部面板"[^>]*>/)?.[0]
    expect(button).toContain('aria-expanded="true"')
    expect(button).toContain('bg-accent')
    expect(menuItems(open)[0]).toContain('aria-expanded="false"')
    expect(renderHeader({ onToggleBottomPanel: undefined })).not.toContain('workbench-bottom-panel')
  })

  it('菜单只列出可用入口，并标出已打开的面板', () => {
    const html = renderHeader({ bottomPanelOpen: true, terminalOpen: true, activeBuiltinPage: 'git', fileManagerAvailable: false, browserAvailable: false })
    expect(menuItemLabels(html)).toEqual(['工作区终端', 'Git', '执行链路', '导出会话 JSON'])
    const [terminal, git, trace] = menuItems(html)
    expect(terminal).toContain('aria-expanded="true"')
    expect(git).toContain('aria-expanded="true"')
    expect(trace).toContain('aria-expanded="false"')

    const onlyTrace = renderHeader({ onToggleTerminal: undefined, fileManagerAvailable: false, gitAvailable: false, browserAvailable: false })
    expect(menuItemLabels(onlyTrace)).toEqual(['执行链路', '导出会话 JSON'])
  })

  it('上下文用量从未知变成不同位数的百分比时保持占宽', () => {
    const initial = { ...appStore.getInitialState(), currentSessionId: session.id, conversationSessionId: session.id }
    const getInitialState = vi.spyOn(appStore, 'getInitialState')
    getInitialState.mockReturnValue({ ...initial, contextUsage })
    const unknown = renderHeader()
    const slot = headerSlot(unknown, 'context-usage')
    expect(slot).toContain('w-7 shrink-0')
    expect(unknown).toContain('aria-label="上下文使用：未知"')

    for (const contextTokens of [9, 65, 106]) {
      getInitialState.mockReturnValue({ ...initial, contextUsage: { ...contextUsage, contextTokens, measurement: 'usage' } })
      const html = renderHeader()
      expect(headerSlot(html, 'context-usage')).toBe(slot)
      expect(html).toContain(`aria-label="上下文使用：${contextTokens}%"`)
    }
  })
})
