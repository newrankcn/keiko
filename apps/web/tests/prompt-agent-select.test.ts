import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentSummary } from '@keiko/protocol/gateway'
import { PromptAgentSelect } from '../src/features/conversation/PromptAgentSelect.js'
import { TooltipProvider } from '../src/ui/tooltip.js'

const main = { id: 'main', modelId: 'test/model', accessMode: 'auto' } satisfies AgentSummary
const full = { ...main, id: 'full-agent', name: '代码助手', accessMode: 'full' } satisfies AgentSummary

function renderSelect(overrides: Partial<ComponentProps<typeof PromptAgentSelect>> = {}) {
  return renderToStaticMarkup(createElement(TooltipProvider, {}, createElement(PromptAgentSelect, {
    agents: [main, full], defaultAgentId: main.id, currentAgent: main, disabled: false,
    isSandbox: false, allowMcp: true, onSelectAgent: () => undefined, ...overrides,
  })))
}

describe('消息框智能体选择', () => {
  it('下拉只有智能体，胶囊用主题颜色和图标区分访问模式，不追加可见权限文案', () => {
    const auto = renderSelect()
    const elevated = renderSelect({ currentAgent: full })
    for (const html of [auto, elevated]) {
      expect(html.match(/<select\b/g)).toHaveLength(1)
      expect([...html.matchAll(/<option\b[^>]*>([^<]+)<\/option>/g)].map(([, label]) => label)).toEqual(['默认智能体', '代码助手'])
      expect(html).not.toMatch(/>[^<]*(完全访问|自动访问)[^<]*</)
    }
    expect(auto).toContain('aria-label="选择智能体：默认智能体 · 自动访问"')
    expect(auto).toContain('bg-secondary/60')
    expect(auto).toContain('lucide-bot')
    expect(elevated).toContain('aria-label="选择智能体：代码助手 · 完全访问"')
    expect(elevated).toContain('bg-destructive-muted')
    expect(elevated).toContain('lucide-shield')
    expect(elevated).toContain('<option value="full-agent" selected="">代码助手</option>')
  })

  it('会话覆盖优先于默认值，运行快照优先于会话覆盖，停用选择时仍可聚焦查看权限', () => {
    const overridden = renderSelect({ currentAgent: full, permissionMode: 'auto' })
    expect(overridden).toContain('aria-label="选择智能体：代码助手 · 自动访问"')
    expect(overridden).not.toContain('bg-destructive-muted')

    const running = renderSelect({ currentAgent: full, permissionMode: 'auto', effectiveAccessMode: 'full', disabled: true })
    expect(running).toMatch(/<select\b[^>]*\bdisabled=""/)
    expect(running).toContain('tabindex="0" aria-label="代码助手 · 完全访问"')
    expect(running).toContain('bg-destructive-muted')
  })

  it('沙盒用 MCP 审批文案；没有 MCP 时不显示 Full 警示', () => {
    const sandbox = { ...full, executionMode: 'sandbox' as const }
    const options = { currentAgent: sandbox, agents: [sandbox], isSandbox: true }
    expect(renderSelect(options)).toContain('aria-label="选择智能体：代码助手 · MCP 免审批"')
    expect(renderSelect({ ...options, permissionMode: 'auto' })).toContain('aria-label="选择智能体：代码助手 · MCP 按需审批"')
    const noMcp = renderSelect({ ...options, allowMcp: false })
    expect(noMcp).toContain('aria-label="选择智能体：代码助手"')
    expect(noMcp).not.toContain('bg-destructive-muted')
  })
})
