import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConversationToolView } from '@keiko/protocol/gateway'
import { ToolExecutionDetails, ToolExecutionItem } from '../src/features/conversation/ToolExecutionItem.js'
import {
  createToolGroupDisplayController,
  getToolRisk,
  presentTool,
  presentToolGroup,
  TOOL_GROUP_SWITCH_WINDOW_MS,
} from '../src/models/conversation/tool-presentation.js'
import { TooltipProvider } from '../src/ui/tooltip.js'

// Radix Tooltip 内容只在浏览器浮层挂载；静态渲染测试中将其展开为普通容器以校验命令原文与滚动属性。
vi.mock('../src/ui/tooltip.js', () => ({
  TooltipProvider: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('span', { 'data-slot': 'tooltip' }, children),
  TooltipTrigger: ({ children }: { children?: ReactNode }) => createElement('span', { 'data-slot': 'tooltip-trigger' }, children),
  TooltipContent: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('div', { role: 'tooltip', className }, children),
}))

const timestamp = '2026-12-24T00:00:00.000Z'
const syntaxCode = 'CODEMODE_SYNTAX_ERROR'
const output = "Script error:\nSyntaxError: Unexpected token ')'\n    at codemode.js:1:168\n\nNo tool calls were made."
const script: ConversationToolView = {
  toolCallId: 'script', name: 'codemode', arguments: {}, status: 'failed', createdAt: timestamp, updatedAt: timestamp,
  result: { toolCallId: 'script', status: 'failed', errorCode: syntaxCode, output, isTruncated: false, durationMs: 147 },
}

function renderDetails(errorCode: string, toolOutput = output) {
  const details = createElement(ToolExecutionDetails, { errorCode, output: toolOutput })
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

it('MCP 本地保存失败不提示远端结果未知或自动补做', () => {
  const html = renderDetails('MCP_RESULT_DELIVERY_FAILED', 'MCP 调用已返回，本地未保存结果文件。')
  expect(html).toContain('MCP 结果文件未保存')
  expect(html).toContain('未自动重新调用远端')
  expect(html).not.toContain('执行结果未知')
})

describe('工具参数错误与多词搜索展示', () => {
  const grepOutput = 'Tool execution failed: Grep pattern entries must be non-empty strings.'
  const invalidGrep: ConversationToolView = {
    toolCallId: 'grep_1',
    name: 'grep',
    arguments: { patterns: ['{"type":"string"}', 'orderedRef', ''], literal: true },
    status: 'failed',
    createdAt: timestamp,
    updatedAt: timestamp,
    result: {
      toolCallId: 'grep_1',
      status: 'failed',
      errorCode: 'TOOL_ARGUMENT_INVALID',
      output: grepOutput,
      isTruncated: false,
      durationMs: 12,
    },
  }

  it('grep 仅传 patterns 时提取目标摘要，参数错误沿用普通失败状态', () => {
    const view = presentTool(invalidGrep, false)
    expect(view).toMatchObject({
      label: '代码搜索失败',
      target: '{"type":"string"} | orderedRef',
      errorCode: 'TOOL_ARGUMENT_INVALID',
    })
    expect(presentToolGroup([invalidGrep], [], false)).toMatchObject({ label: '工具记录', risk: 'failed' })

    const itemHtml = renderToStaticMarkup(createElement(ToolExecutionItem, { tool: invalidGrep }))
    expect(itemHtml).toContain('代码搜索失败')
    expect(itemHtml).toContain('text-destructive')
    expect(itemHtml).not.toContain('text-warning')
  })

  it('参数无效时只显示可复制的原始工具报错', () => {
    const detailsHtml = renderDetails('TOOL_ARGUMENT_INVALID', grepOutput)
    expect(detailsHtml).toContain(grepOutput)
    expect(detailsHtml).toContain('aria-label="复制内容"')
    expect(detailsHtml).not.toContain('调用参数无效')
    expect(detailsHtml).not.toContain('执行异常')
  })

  it('结果未知仍优先于参数校验失败', () => {
    const unknown: ConversationToolView = { ...invalidGrep, toolCallId: 'grep_2', status: 'unknown', errorCode: 'TOOL_OUTCOME_UNKNOWN', result: undefined }
    expect(getToolRisk([invalidGrep, unknown])).toBe('unknown')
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

  it('运行态去掉正在并按类型提取目标；编辑只显示路径且无目标不补占位', () => {
    const cases: Array<[string, Record<string, unknown>, string, string | null]> = [
      ['read', { path: 'README.md' }, '读取文件', 'README.md'],
      ['edit', { path: 'config.ts', edits: [{ oldText: '150', newText: '250' }] }, '编辑文件', 'config.ts'],
      ['write', { path: 'docs/guide.md', content: 'body' }, '写入文件', 'docs/guide.md'],
      ['grep', { pattern: 'fallback', path: 'apps/web/src', glob: '*.ts' }, '搜索代码', 'fallback'],
      ['grep', { patterns: ['alpha', 'beta'], path: 'apps/web/src' }, '搜索代码', 'alpha | beta'],
      ['find', { pattern: '*.test.ts', path: 'apps/web' }, '搜索文件', '*.test.ts'],
      ['ls', { path: 'apps/web/src' }, '查看目录', 'apps/web/src'],
      ['bash', { command: 'git status --short' }, '执行命令', 'git status --short'],
      ['powershell', { command: "Get-ChildItem -Path ./apps/web/src -Filter '*.tsx' -Recurse" }, '执行命令', "Get-ChildItem -Path ./apps/web/src -Filter '*.tsx' -Recurse"],
      ['websearch', { query: 'React useEffect' }, '搜索网页', 'React useEffect'],
      ['webfetch', { url: 'https://example.com/guide' }, '读取网页', 'https://example.com/guide'],
      ['codemode', { code: 'return 1' }, '执行脚本', null],
      ['todowrite', { title: '规划' }, '更新任务规划', null],
      ['todoread', {}, '读取任务规划', null],
      ['plan_list', {}, '查询计划文档', null],
      ['plan_get', { planId: 'plan_a1b2c3d4' }, '读取计划文档', 'plan_a1b2c3d4'],
      ['plan_write', { title: '工具记录展示方案', content: '...' }, '保存计划文档', '工具记录展示方案'],
      ['search_docs', { query: 'auth' }, '调用工具', 'search_docs'],
    ]
    for (const [name, args, expectedLabel, expectedTarget] of cases) {
      const running: ConversationToolView = { ...read, toolCallId: `run-${name}`, name, arguments: args, status: 'running', result: undefined }
      const view = presentTool(running, true)
      expect(view.label).toBe(expectedLabel)
      expect(view.label).not.toContain('正在')
      expect(view.target).toBe(expectedTarget)
    }
    const emptyEdit: ConversationToolView = { ...read, toolCallId: 'empty-edit', name: 'edit', arguments: { path: '   ', edits: [{ oldText: 'a', newText: 'b' }] }, status: 'running', result: undefined }
    expect(presentTool(emptyEdit, true)).toMatchObject({ label: '编辑文件', target: null, targetTooltip: null })

    const editTool: ConversationToolView = { ...read, toolCallId: 'edit-1', name: 'edit', arguments: { path: 'config.ts', edits: [{ oldText: 'SECRET_OLD', newText: 'SECRET_NEW' }] }, status: 'running', result: undefined }
    const editHtml = renderToStaticMarkup(createElement(ToolExecutionItem, { tool: editTool, active: true }))
    expect(editHtml).toContain('编辑文件')
    expect(editHtml).toContain('config.ts')
    expect(editHtml).not.toContain('SECRET_OLD')
    expect(editHtml).not.toContain('SECRET_NEW')
    expect(editHtml).not.toContain('trace-description-tooltip')
  })

  it('Bash 与 PowerShell 长命令和多行命令不预截断，悬停保留原始换行与空格且不含输出', () => {
    const longTail = 'a'.repeat(240)
    const commands = [
      { name: 'bash', command: `echo   "line 1"\n  printf 'line 2'  --flag=${longTail}` },
      { name: 'powershell', command: `Get-ChildItem   -Path ./src\n  | Where-Object { $_.Name -like '*${longTail}*' }` },
    ] as const
    for (const { name, command } of commands) {
      const tool: ConversationToolView = {
        ...read,
        toolCallId: `cmd-${name}`,
        name,
        arguments: { command },
        status: 'running',
        result: { toolCallId: `cmd-${name}`, status: 'succeeded', output: 'STDOUT_SHOULD_NOT_APPEAR', isTruncated: false, durationMs: 5 },
      }
      const view = presentTool(tool, true)
      expect(view.label).toBe('执行命令')
      expect(view.target).toContain(longTail)
      expect(view.target).not.toContain('\n')
      expect(view.targetTooltip).toBe(command)

      const html = renderToStaticMarkup(createElement(TooltipProvider, {}, createElement(ToolExecutionItem, { tool, active: true })))
      expect(html).toContain('aria-expanded="false"')
      expect(html).toContain('data-slot="trace-description"')
      expect(html).toContain('truncate')
      expect(html).toContain('data-slot="trace-description-tooltip"')
      expect(html).toContain('pointer-events-auto')
      expect(html).toContain('overflow-auto')
      expect(html).toContain(longTail)
      expect(html).toContain('\n')
      expect(html).not.toContain('STDOUT_SHOULD_NOT_APPEAR')
    }
  })

  it('收起时显示当前动作与目标；结束后恢复简短汇总并忽略失败与未知', () => {
    const running: ConversationToolView = { ...read, toolCallId: 'search', name: 'grep', arguments: { pattern: 'orderedRef' },
      status: 'running', result: undefined }
    const pending: ConversationToolView = { ...running, toolCallId: 'pending', status: 'pending' }
    expect(presentToolGroup([read, running, pending], [], true)).toMatchObject({
      label: '搜索代码',
      target: 'orderedRef',
      current: running,
    })
    expect(presentToolGroup([read, pending], [], true)).toMatchObject({
      label: '等待执行 · 代码搜索',
      target: 'orderedRef',
      current: pending,
    })
    expect(presentToolGroup([read, running], [], false)).toMatchObject({
      label: '读取文件',
      target: null,
      targetTooltip: null,
      current: undefined,
    })
  })

  it('需要审批或回答时优先提示，脚本没有当前子步骤时才显示脚本在运行', () => {
    const parent: ConversationToolView = { ...script, status: 'running', result: undefined }
    const child = { ...read, parentToolCallId: parent.toolCallId }
    const running: ConversationToolView = { ...child, toolCallId: 'running', status: 'running', result: undefined }
    const waiting: ConversationToolView = { ...running, toolCallId: 'waiting', name: 'bash', arguments: { command: 'printenv MODE' },
      status: 'waiting_approval' }
    const input: ConversationToolView = { ...running, toolCallId: 'input', name: 'question', status: 'waiting_input' }
    expect(presentToolGroup([parent], [running, waiting], true)).toMatchObject({
      label: '等待审批 · 命令执行',
      target: 'printenv MODE',
      targetTooltip: 'printenv MODE',
      current: waiting,
    })
    expect(presentToolGroup([parent], [running, input], true)).toMatchObject({
      label: '等待你的回答',
      target: null,
      current: input,
    })
    expect(presentToolGroup([parent], [running], true)).toMatchObject({
      label: '读取文件',
      target: path,
      current: running,
    })
    expect(presentToolGroup([parent], [child], true)).toMatchObject({
      label: '执行脚本',
      target: null,
      current: parent,
      visible: [child],
    })
    expect(presentToolGroup([parent], [child], false)).toMatchObject({
      label: '读取文件',
      target: null,
      current: undefined,
      visible: [child],
    })
  })

  it('完成态按成功动作汇总，同文件多次编辑和脚本子调用均按次计数，失败与未知保留风险提示', () => {
    const parent: ConversationToolView = { ...script, status: 'succeeded', result: undefined }
    const editTop: ConversationToolView = { ...read, toolCallId: 'edit-1', name: 'edit', arguments: { path: 'app.ts' }, status: 'succeeded' }
    const editChild: ConversationToolView = { ...editTop, toolCallId: 'edit-2', parentToolCallId: parent.toolCallId }
    const bashOk: ConversationToolView = { ...read, toolCallId: 'cmd-1', name: 'bash', arguments: { command: 'pnpm test' }, status: 'succeeded' }
    const psOk: ConversationToolView = { ...read, toolCallId: 'cmd-2', name: 'powershell', arguments: { command: 'Get-Date' }, status: 'succeeded', parentToolCallId: parent.toolCallId }
    const failed: ConversationToolView = { ...bashOk, toolCallId: 'failed', status: 'failed', result: undefined, parentToolCallId: parent.toolCallId }
    const unknown: ConversationToolView = { ...failed, toolCallId: 'unknown', status: 'unknown' }
    const reads = new Map([[read.toolCallId, skillName]])

    expect(presentToolGroup([editTop], [], false)).toMatchObject({ label: '编辑文件', target: null, risk: null })
    const mixed = presentToolGroup(
      [editTop, parent, bashOk, editTop],
      [editChild, psOk, failed, unknown, editChild],
      false,
    )
    expect(mixed).toMatchObject({ label: '编辑文件 ×2，执行命令 ×2', target: null, targetTooltip: null, risk: 'unknown' })
    expect(mixed.visible.map((tool) => tool.toolCallId)).toEqual(['edit-1', 'edit-2', 'cmd-2', 'failed', 'unknown', 'cmd-1'])

    expect(presentToolGroup([read, failed], [], false, { skillReads: reads, loadedSkills: 1 })).toMatchObject({
      label: '读取技能，加载技能',
      risk: 'failed',
    })
    expect(presentToolGroup([], [], false, { loadedSkills: 2 })).toMatchObject({ label: '加载 2 个技能', visible: [] })
    expect(presentToolGroup([failed], [], false)).toMatchObject({ label: '工具记录', risk: 'failed' })
    expect(presentToolGroup([], [], false)).toMatchObject({ label: '思考摘要', visible: [] })
  })
})

describe('过程组运行态合并窗口与并发稳定性', () => {
  afterEach(() => { vi.useRealTimers() })

  const base: ConversationToolView = {
    toolCallId: 'base',
    name: 'edit',
    arguments: { path: 'config.ts' },
    status: 'running',
    createdAt: timestamp,
    updatedAt: timestamp,
  }

  it('首个操作即时显示，运行中代表项不被并发新调用抢占，短间隔切换按 250ms 固定窗口合并', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)

    const edit1: ConversationToolView = { ...base, toolCallId: 'edit-1', name: 'edit', arguments: { path: 'config.ts' }, status: 'running' }
    const cmd1: ConversationToolView = { ...base, toolCallId: 'cmd-1', name: 'bash', arguments: { command: 'echo one' }, status: 'running' }
    const cmd2: ConversationToolView = { ...base, toolCallId: 'cmd-2', name: 'bash', arguments: { command: 'echo two' }, status: 'running' }
    const cmd3: ConversationToolView = { ...base, toolCallId: 'cmd-3', name: 'powershell', arguments: { command: 'Get-Location' }, status: 'running' }

    const snapshots: Array<{ label: string; target: string | null }> = []
    const controller = createToolGroupDisplayController({ tools: [edit1], allTools: [edit1], active: true })
    controller.subscribe(() => {
      const current = controller.getSnapshot()
      snapshots.push({ label: current.label, target: current.target })
    })

    // 首个操作立即可见
    expect(controller.getSnapshot()).toMatchObject({ label: '编辑文件', target: 'config.ts', current: edit1 })

    // 50ms 时并发启动 cmd1，edit1 仍在运行，不被抢占
    vi.advanceTimersByTime(50)
    controller.update({ tools: [edit1, cmd1], allTools: [edit1, cmd1], active: true })
    expect(controller.getSnapshot()).toMatchObject({ label: '编辑文件', target: 'config.ts', current: edit1 })
    expect(snapshots).toHaveLength(0)

    // 80ms 时 edit1 完成、cmd1 成为候选，但在 250ms 窗口内暂缓切换
    vi.advanceTimersByTime(30)
    const edit1Done: ConversationToolView = { ...edit1, status: 'succeeded' }
    controller.update({ tools: [edit1Done, cmd1], allTools: [edit1Done, cmd1], active: true })
    expect(controller.getSnapshot()).toMatchObject({ label: '编辑文件', target: 'config.ts' })

    // 130ms 时短暂空档不跳回汇总
    vi.advanceTimersByTime(50)
    const cmd1Done: ConversationToolView = { ...cmd1, status: 'succeeded' }
    controller.update({ tools: [edit1Done, cmd1Done], allTools: [edit1Done, cmd1Done], active: true })
    expect(controller.getSnapshot()).toMatchObject({ label: '编辑文件', target: 'config.ts' })

    // 180ms、210ms 连续新命令不推迟 250ms 截止时间
    vi.advanceTimersByTime(50)
    controller.update({ tools: [edit1Done, cmd1Done, cmd2], allTools: [edit1Done, cmd1Done, cmd2], active: true })
    vi.advanceTimersByTime(30)
    const cmd2Done: ConversationToolView = { ...cmd2, status: 'succeeded' }
    controller.update({ tools: [edit1Done, cmd1Done, cmd2Done, cmd3], allTools: [edit1Done, cmd1Done, cmd2Done, cmd3], active: true })
    expect(controller.getSnapshot()).toMatchObject({ label: '编辑文件', target: 'config.ts' })

    // 到达首个 250ms 边界（t = 1250），动作、行内目标与悬停原文同步切到 cmd3
    vi.advanceTimersByTime(TOOL_GROUP_SWITCH_WINDOW_MS - 210)
    expect(controller.getSnapshot()).toMatchObject({
      label: '执行命令',
      target: 'Get-Location',
      targetTooltip: 'Get-Location',
      current: cmd3,
    })
    expect(snapshots).toEqual([{ label: '执行命令', target: 'Get-Location' }])
  })

  it('审批、提问、风险变化与终态立即更新，取消控制器后旧定时器不回写', () => {
    vi.useFakeTimers()
    vi.setSystemTime(2_000)

    const edit1: ConversationToolView = { ...base, toolCallId: 'edit-1', name: 'edit', arguments: { path: 'a.ts' }, status: 'running' }
    const cmd1: ConversationToolView = { ...base, toolCallId: 'cmd-1', name: 'bash', arguments: { command: 'rm -rf tmp' }, status: 'running' }
    const controller = createToolGroupDisplayController({ tools: [edit1], allTools: [edit1], active: true })
    let notifications = 0
    controller.subscribe(() => { notifications += 1 })

    // 40ms 时启动审批请求：不等 250ms，立即提示审批
    vi.advanceTimersByTime(40)
    const waiting: ConversationToolView = { ...cmd1, status: 'waiting_approval' }
    controller.update({ tools: [edit1, waiting], allTools: [edit1, waiting], active: true })
    expect(controller.getSnapshot()).toMatchObject({ label: '等待审批 · 命令执行', target: 'rm -rf tmp', current: waiting })

    // 提问同样不延迟
    vi.advanceTimersByTime(20)
    const question: ConversationToolView = { ...base, toolCallId: 'q-1', name: 'question', arguments: {}, status: 'waiting_input' }
    controller.update({ tools: [edit1, question], allTools: [edit1, question], active: true })
    expect(controller.getSnapshot()).toMatchObject({ label: '等待你的回答', target: null, current: question })

    // 回到运行并排队一次普通切换，随后立即进入终态：终态直接结算，旧定时器不得回跳
    vi.advanceTimersByTime(20)
    const editDone: ConversationToolView = { ...edit1, status: 'succeeded' }
    controller.update({ tools: [editDone, cmd1], allTools: [editDone, cmd1], active: true })
    vi.advanceTimersByTime(20)
    const cmdDone: ConversationToolView = { ...cmd1, status: 'succeeded' }
    controller.update({ tools: [editDone, cmdDone], allTools: [editDone, cmdDone], active: false })
    expect(controller.getSnapshot()).toMatchObject({ label: '编辑文件，执行命令', target: null, current: undefined })
    const afterTerminal = notifications
    vi.advanceTimersByTime(500)
    expect(notifications).toBe(afterTerminal)
    expect(controller.getSnapshot()).toMatchObject({ label: '编辑文件，执行命令', current: undefined })

    // 模拟切换会话 / 卸载取消待更新定时器
    const nextController = createToolGroupDisplayController({ tools: [edit1], allTools: [edit1], active: true })
    let staleCalled = false
    nextController.subscribe(() => { staleCalled = true })
    vi.advanceTimersByTime(50)
    nextController.update({ tools: [editDone, cmd1], allTools: [editDone, cmd1], active: true })
    nextController.cancel()
    vi.advanceTimersByTime(500)
    expect(staleCalled).toBe(false)
  })
})
