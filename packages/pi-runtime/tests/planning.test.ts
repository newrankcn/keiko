import { describe, expect, it } from 'vitest'
import { renderSessionModeRules } from '../src/planning.js'

const PLAN_TOOLS = ['plan_list', 'plan_get', 'plan_write']

describe('renderSessionModeRules', () => {
  it('clarifies blocking decisions before drafting and saves only actionable plans', () => {
    const rules = renderSessionModeRules('plan', PLAN_TOOLS)
    expect(rules).toContain('不编排依赖该决策的实施步骤')
    expect(rules).toContain('如果本轮提供 question 就直接调用，否则在聊天中提问')
    expect(rules).toContain('纯讨论、关键决策尚未确定或仅切换模式时，不保存计划文档')
    expect(rules).toContain('局部改动给短方案')
    expect(rules).toContain('检查方法和预期结果')
    expect(rules).toContain('形成可实施方案后必须使用 plan_write')
    expect(rules).toContain('同一需求的方案有实质变化时更新原文档')
    expect(rules).toContain('加粗结论 + 短子条目')
    expect(rules).toContain('正文首行不要重复写相同的一级标题')
    expect(rules).toContain('> [!IMPORTANT]')
    expect(rules).toContain('相对路径 Markdown 链接')
    expect(rules).toContain('Mermaid 图表')
  })

  it('explains how to deliver a plan when saving or reading is unavailable', () => {
    const withoutWrite = renderSessionModeRules('plan', ['plan_list', 'plan_get'])
    expect(withoutWrite).toContain('方案明确时在聊天中交付并说明未保存')
    expect(withoutWrite).not.toContain('必须使用 plan_write')

    const withoutRead = renderSessionModeRules('plan', ['plan_write'])
    expect(withoutRead).toContain('不要覆盖原文档或为同一需求另建文档')
    expect(withoutRead).not.toContain('用 plan_get 读取最新正文')
  })

  it('does not apply plan-mode workflow in normal mode', () => {
    const rules = renderSessionModeRules('normal', PLAN_TOOLS)
    expect(rules).toContain('当前处于普通工作模式')
    expect(rules).toContain('用 plan_get 读取最新正文')
    expect(rules).toContain('返回的 href')
    expect(rules).not.toContain('必须使用 plan_write')
    expect(rules).not.toContain('局部改动给短方案')
    expect(rules).not.toContain('加粗结论 + 短子条目')
  })
})
