import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ConversationToolView } from '@keiko/protocol/gateway'
import { ToolExecutionDetails, ToolExecutionItem } from '../src/features/conversation/ToolExecutionItem.js'
import { getToolRisk, presentTool, presentToolGroup } from '../src/models/conversation/tool-presentation.js'
import { TooltipProvider } from '../src/ui/tooltip.js'

const timestamp = '2026-12-24T00:00:00.000Z'
const syntaxCode = 'CODEMODE_SYNTAX_ERROR'
const output = "Script error:\nSyntaxError: Unexpected token ')'\n    at codemode.js:1:168\n\nNo tool calls were made."
const script: ConversationToolView = {
  toolCallId: 'script', name: 'codemode', arguments: {}, status: 'failed', createdAt: timestamp, updatedAt: timestamp,
  result: { toolCallId: 'script', status: 'failed', errorCode: syntaxCode, output, isTruncated: false, durationMs: 147 },
}

function renderDetails(errorCode: string) {
  const details = createElement(ToolExecutionDetails, { errorCode, output })
  return renderToStaticMarkup(createElement(TooltipProvider, {}, details))
}

describe('Code Mode 失败展示', () => {
  it('实时错误码与历史结果使用相同的折叠提示，收起时不挂载日志', () => {
    for (const tool of [script, { ...script, errorCode: syntaxCode, result: undefined }]) {
      const html = renderToStaticMarkup(createElement(ToolExecutionItem, { tool }))
      expect(html).toContain('脚本语法错误 · 本次未调用子工具')
      expect(html).not.toContain('codemode.js:1:168')
    }
  })

  it('先展示恢复提示，再展示带复制入口的沙箱错误', () => {
    const html = renderDetails(syntaxCode)
    expect(html).toMatch(/本次未调用子工具[\s\S]*只补做失败步骤[\s\S]*脚本错误详情[\s\S]*SyntaxError:[\s\S]*codemode\.js:1:168/)
    expect(html).toContain('aria-label="复制内容"')
  })

  it('普通执行失败保留输出顺序，不依据日志推断语法错误', () => {
    const html = renderDetails('CODEMODE_EXECUTION_FAILED')
    expect(html).toMatch(/codemode\.js:1:168[\s\S]*已完成的工具操作不会回滚/)
    expect(html).not.toContain('未调用子工具')
  })

  it('存在子调用或错误码与工具不符时不作无调用断言，未知结果优先', () => {
    const child: ConversationToolView = { ...script, toolCallId: 'child', name: 'write', parentToolCallId: 'script', result: undefined }
    for (const view of [presentTool(script, false, [child]), presentTool({ ...script, name: 'write' }, false)]) {
      expect(view.label).not.toContain('未调用子工具')
      expect(view.errorCode).not.toBe(syntaxCode)
    }
    const unknown = presentTool({ ...script, errorCode: 'TOOL_OUTCOME_UNKNOWN' }, false)
    expect(unknown).toMatchObject({ label: '执行结果未知', errorCode: 'TOOL_OUTCOME_UNKNOWN' })
  })
})

describe('工具参数错误与多词搜索展示', () => {
  const invalidGrep: ConversationToolView = {
    toolCallId: 'grep_1',
    name: 'grep',
    arguments: { patterns: ['{"type":"string"}', 'orderedRef'], literal: true },
    status: 'failed',
    createdAt: timestamp,
    updatedAt: timestamp,
    result: {
      toolCallId: 'grep_1',
      status: 'failed',
      errorCode: 'TOOL_ARGUMENT_INVALID',
      output: 'Invalid grep regular expression.',
      isTruncated: false,
      durationMs: 12,
    },
  }

  it('grep 仅传 patterns 时提取目标摘要，并对 TOOL_ARGUMENT_INVALID 使用 warning 色调与专用文案', () => {
    const view = presentTool(invalidGrep, false)
    expect(view).toMatchObject({
      label: '代码搜索参数需修正',
      target: '{"type":"string"} | orderedRef',
      errorCode: 'TOOL_ARGUMENT_INVALID',
    })
    expect(getToolRisk([invalidGrep])).toBe('argument_invalid')

    const itemHtml = renderToStaticMarkup(createElement(ToolExecutionItem, { tool: invalidGrep }))
    expect(itemHtml).toContain('代码搜索参数需修正')
    expect(itemHtml).toContain('text-warning')
    expect(itemHtml).not.toContain('text-destructive')

    const detailsHtml = renderDetails('TOOL_ARGUMENT_INVALID')
    expect(detailsHtml).toContain('调用参数无效')
    expect(detailsHtml).toContain('bg-warning-muted')
    expect(detailsHtml).not.toContain('执行异常')
  })

  it('风险优先级保持 unknown > failed > argument_invalid', () => {
    const realFail: ConversationToolView = { ...invalidGrep, toolCallId: 'grep_2', result: { ...invalidGrep.result!, errorCode: 'TOOL_EXECUTION_FAILED' } }
    const unknown: ConversationToolView = { ...invalidGrep, toolCallId: 'grep_3', status: 'unknown', errorCode: 'TOOL_OUTCOME_UNKNOWN', result: undefined }
    expect(getToolRisk([invalidGrep, realFail])).toBe('failed')
    expect(getToolRisk([invalidGrep, realFail, unknown])).toBe('unknown')
  })
})

describe('技能与折叠过程组', () => {
  const skillName = 'karpathy-guidelines'
  const path = '/bundles/skill/SKILL.md'
  const read: ConversationToolView = { toolCallId: 'read-skill', name: 'read', arguments: { path }, status: 'succeeded',
    createdAt: timestamp, updatedAt: timestamp,
    result: { toolCallId: 'read-skill', status: 'succeeded', output: '原始工具输出', isTruncated: false, durationMs: 3 } }

  it('已成功读取的技能保留真实工具入口；失败不会改成读取成功', () => {
    const html = renderToStaticMarkup(createElement(ToolExecutionItem, { tool: read, skillName }))
    expect(html).toContain('已读取 Karpathy Guidelines 技能')
    expect(html).toContain(path)
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('原始工具输出')
    expect(presentTool({ ...read, status: 'failed', result: undefined }, false, [], skillName).label).toBe('文件读取失败')
  })

  it('审批等待优先于未开始步骤，失败与未知不计作已完成动作', () => {
    const reads = new Map([[read.toolCallId, skillName]])
    const waiting: ConversationToolView = { ...read, toolCallId: 'waiting', name: 'bash', arguments: { command: 'printenv MODE' },
      status: 'waiting_approval', result: undefined }
    const pending: ConversationToolView = { ...waiting, toolCallId: 'pending', status: 'pending' }
    const needsApproval = presentToolGroup([read, waiting, pending], [], true, reads, 0)
    expect(needsApproval).toMatchObject({ label: '等待审批 · 命令执行 printenv MODE', waiting: true, current: waiting })

    const parent = { ...script, status: 'succeeded' as const, result: undefined }
    const child = { ...read, parentToolCallId: parent.toolCallId }
    const failed = { ...waiting, status: 'failed' as const, parentToolCallId: parent.toolCallId }
    const unknown = { ...pending, status: 'unknown' as const, parentToolCallId: parent.toolCallId }
    expect(presentToolGroup([parent], [child, failed], false, reads, 0)).toMatchObject({ label: '读取了技能', risk: 'failed' })
    const result = presentToolGroup([parent], [child, failed, unknown], false, reads, 1)
    expect(result).toMatchObject({ label: '读取了技能，加载了技能', risk: 'unknown' })
    expect(result.visible.map((tool) => tool.toolCallId)).toEqual([child.toolCallId, failed.toolCallId, unknown.toolCallId])
  })
})
