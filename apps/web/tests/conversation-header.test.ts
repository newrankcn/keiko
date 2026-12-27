import { createElement, type ComponentProps } from 'react'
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

const session: Session = {
  id: 'header-session', sessionKey: 'agent:main:keiko:desktop:local:header-session', agentId: 'main', projectId: null,
  title: '发送后的正式标题', mode: 'normal', status: 'active', createdAt: '2026-01-01T00:00:00.000Z',
}
const noop = () => undefined
const defaults: ComponentProps<typeof ConversationHeader> = {
  isNarrow: false, onOpenSidebar: noop, currentSession: session, onRename: async () => undefined,
  handleResumeRun: noop, isGatewayHealthy: true, prepareGatewayAndInitialize: noop,
  handleRefreshGateway: noop, isRefreshing: false, onOpenPlans: noop,
  fileManagerAvailable: true, gitAvailable: true, browserAvailable: true, terminalOpen: false, onToggleTerminal: noop,
  rightSidebarOpen: false, activeBuiltinPage: null, onToggleBuiltinTab: noop, onToggleDetails: noop,
}

/** 检查首部宽度约束，而不是依赖状态徽章内部的元素结构。 */
function headerSlot(html: string, name: string): string {
  return html.match(new RegExp(`<div data-slot="conversation-header-${name}"[^>]*>`))?.[0] ?? ''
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

  it('草稿转为正式会话时保留计划和更多操作的宽位', () => {
    const draft = renderHeader({ currentSession: null })
    const created = renderHeader({ runStatus: 'pending' })
    expect(draft).toContain('新对话')
    expect(headerSlot(draft, 'tool-placeholder')).toContain('class="size-7 shrink-0"')
    expect(draft).not.toContain('aria-label="计划文档"')
    expect(draft).not.toContain('aria-label="更多会话操作"')
    expect(headerSlot(created, 'tool-placeholder')).toBe('')
    expect(created).toContain('aria-label="计划文档"')
    expect(created).toContain('aria-label="更多会话操作"')
    expect(headerSlot(draft, 'session-actions')).toContain('class="size-7 shrink-0"')
    expect(headerSlot(created, 'session-actions')).toBe(headerSlot(draft, 'session-actions'))
    expect(headerSlot(draft, 'tool-menu')).toContain('class="size-7 shrink-0 ')
    expect(headerSlot(created, 'tool-menu')).toBe(headerSlot(draft, 'tool-menu'))
    expect(created).toContain('aria-label="会话工具"')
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
