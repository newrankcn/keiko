import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ConversationToolView } from '@keiko/protocol/gateway'
import { ToolExecutionDetails, ToolExecutionItem } from '../src/features/conversation/ToolExecutionItem.js'
import { presentTool } from '../src/models/conversation/tool-presentation.js'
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
