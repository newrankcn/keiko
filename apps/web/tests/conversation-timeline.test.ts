import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Message, RunEvent, RunQuestion, Session } from '@keiko/protocol/domain'
import { projectConversationRun, reduceConversationEvent, type ConversationRunView, type ConversationToolView } from '@keiko/protocol/gateway'
import { ConversationRun } from '../src/features/conversation/ConversationRun.js'
import type { LocalConversationInput } from '../src/models/conversation/conversation-submission.js'
import { buildConversationRenderItems, buildConversationTimeline } from '../src/models/conversation/conversation-timeline.js'
import { presentTool, presentToolGroup } from '../src/models/conversation/tool-presentation.js'
import { getNewSessionDraftKey, promptDraftStore } from '../src/models/conversation/prompt-draft-store.js'
import { TooltipProvider } from '../src/ui/tooltip.js'

vi.mock('../src/models/gateway/api.js', () => ({ gatewayClient: {}, getVault: vi.fn(), resolveApproval: vi.fn() }))
vi.mock('../src/ui/MarkdownContent.js', () => ({ MarkdownContent: ({ text }: { text: string }) => text }))

const createdAt = '2026-01-01T00:00:00.000Z'
const sessionKey = 'agent:main:keiko:desktop:local:route-1'
const message: LocalConversationInput = {
  id: 'local:1', afterRunId: 'previous', createdAt, input: '同一段正文', attachments: [], references: [], queued: false,
}

function makeView(id: string): ConversationRunView {
  const origin = { kind: 'local' } as const
  return {
    run: { id, sessionId: 's1', agentId: 'main', input: message.input, status: 'running', modelTurns: 0,
      execution: { version: 1, baseSessionKey: sessionKey, runtimeKey: sessionKey, origin },
      createdAt, updatedAt: createdAt, result: null, errorReason: null },
    origin, lastEventSeq: 1, compactionAttemptId: null, tools: [], blocks: [], questions: [],
    pendingQuestion: null, pendingApproval: null, messages: [],
  }
}

describe('本地消息与正式时间线', () => {
  it('等待受理时展示本地消息，不能用相同正文猜测正式 Run', () => {
    const unrelated = makeView('previous')
    const sending = { ...message, status: 'sending' } as const
    const { rows } = buildConversationTimeline([unrelated], [sending])

    expect(rows).toEqual([{ key: 'previous', view: unrelated }, { key: message.id, message: sending }])
    const first = rows[0]
    expect('view' in first && first.view).toBe(unrelated)
  })

  it('Run ID 确认前后气泡使用同一键，正式视图接管后不重复展示', () => {
    const previous = makeView('previous')
    const confirmed = makeView('confirmed')
    const accepted = { ...message, status: 'accepted', runId: 'confirmed' } as const
    expect(buildConversationTimeline([previous], [accepted]).rows.at(-1)).toEqual({ key: message.id, message: accepted })

    const { rows, linked } = buildConversationTimeline([previous, confirmed], [accepted])
    expect(rows).toEqual([{ key: 'previous', view: previous }, { key: message.id, view: confirmed }])
    expect(linked).toEqual([{ id: message.id, runId: confirmed.run.id }])
    expect(buildConversationTimeline([previous, confirmed], [{ ...linked[0], status: 'linked' }]).rows).toEqual(rows)
  })

  it('失败留在原锚点；后续正式回复和前插历史不会把失败消息移到末尾', () => {
    const failed = { ...message, status: 'failed', error: '网络断开' } as const
    const views = [makeView('older'), makeView('previous'), makeView('later')]
    const { rows } = buildConversationTimeline(views, [failed])

    expect(rows.map((row) => row.key)).toEqual(['older', 'previous', message.id, 'later'])
    expect(rows[2]).toEqual({ key: message.id, message: failed })
    expect(buildConversationTimeline([views[2]], [failed]).rows.map((row) => row.key)).toEqual(['later', message.id])
  })
})

describe('本地消息生命周期', () => {
  afterEach(() => promptDraftStore.getState().clearDrafts())

  it('清空已发草稿不清除气泡；创建会话后只转移当前提交和新写的草稿', () => {
    const key = getNewSessionDraftKey(null)
    const session = 'session:s1'
    const store = promptDraftStore.getState()
    store.updateDraft(key, (current) => ({ ...current, input: message.input }))
    const submitted = promptDraftStore.getState().drafts[key]
    const failed = { ...message, id: 'local:previous', status: 'failed', error: '未发送' } as const
    const sending = { ...message, status: 'sending' } as const
    store.addLocalMessage(key, failed)
    store.addLocalMessage(key, sending)
    store.completeDraft(key, submitted)
    expect(promptDraftStore.getState().drafts[key]).toBeUndefined()
    expect(promptDraftStore.getState().localMessages[key]).toEqual([failed, sending])

    store.updateDraft(key, (current) => ({ ...current, input: '下一条' }))
    store.moveDraft(key, session)
    store.updateLocalMessage(key, sending.id, (current) => current, session)
    expect(promptDraftStore.getState().drafts[session]?.input).toBe('下一条')
    expect(promptDraftStore.getState().localMessages[key]).toEqual([failed])
    expect(promptDraftStore.getState().localMessages[session]).toEqual([sending])
  })

  it('标签与正文同修订，旧发送完成不清理新草稿中的标签', () => {
    const store = promptDraftStore.getState()
    const key = getNewSessionDraftKey(null)
    const session = 'session:s-command'
    store.updateDraft(key, (current) => ({ ...current, input: '排查 /plan' }))
    const plain = promptDraftStore.getState().drafts[key]!
    const tags = [{ start: 3, end: 8, description: '制定计划' }]
    store.updateDraft(key, (current) => ({ ...current, tags }))
    const tagged = promptDraftStore.getState().drafts[key]!
    expect(tagged.revision).toBeGreaterThan(plain.revision)
    store.moveDraft(key, session)
    store.completeDraft(session, plain)
    expect(promptDraftStore.getState().drafts[session]).toMatchObject({ input: plain.input, tags })
    store.completeDraft(session, promptDraftStore.getState().drafts[session]!)
    expect(promptDraftStore.getState().drafts[session]).toBeUndefined()
  })

  it('丢弃会话后，导航前发出的迟到回执不能复活本地气泡', () => {
    const store = promptDraftStore.getState()
    const key = 'session:s1'
    store.addLocalMessage(key, { ...message, status: 'sending' })
    store.discardDraft(key)
    store.updateLocalMessage(key, message.id, (current) => ({ id: current.id, status: 'linked', runId: 'confirmed' }))

    expect(promptDraftStore.getState().localMessages).toEqual({})
  })
})

it('正文增量只改变对应文本的投影，已完成的工具保持原记录', () => {
  const tool: ConversationToolView = { toolCallId: 'tool_1', name: 'read', arguments: {}, status: 'succeeded', createdAt, updatedAt: createdAt }
  const view = makeView('confirmed')
  const toolBlock = { id: 'tool', type: 'tool', toolCallId: tool.toolCallId } as const
  const draft = { id: 'draft', type: 'text', text: '第一段', provisional: true } as const
  const before = buildConversationRenderItems({ ...view, tools: [tool], blocks: [toolBlock, draft] }).items
  const next = { ...draft, text: '第一段还在继续' }
  const after = buildConversationRenderItems({ ...view, tools: [tool], blocks: [toolBlock, next] }).items

  expect(after[0]).toEqual({ type: 'process', id: 'tool', items: [{ type: 'tool', id: 'tool', tool }] })
  expect(after[0]).toEqual(before[0])
  expect(after[1]).toEqual({ type: 'text', block: next })
})

it('Run 尾部按实际启动计时，正文出现后继续显示，非运行状态不计时', () => {
  const view = makeView('elapsed')
  const executionStartedAt = '2026-01-02T00:00:00.000Z'
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(executionStartedAt) + 3_723_000)
  const render = (status: ConversationRunView['run']['status'], blocks: ConversationRunView['blocks'] = []) => renderToStaticMarkup(createElement(ConversationRun, {
    view: { ...view, run: { ...view.run, status }, blocks, executionStartedAt }, agentName: 'Keiko', hideApproval: true,
    onApprovalResolved: vi.fn(), onOpenFile: vi.fn(), onOpenFileChange: vi.fn(),
  }))
  try {
    expect(render('running')).toMatch(/role="timer"[^>]*>已运行 1时2分3秒</)
    now.mockReturnValue(Date.parse(executionStartedAt) + 62_000)
    expect(render('running')).toContain('已运行 1分2秒')
    now.mockReturnValue(Date.parse(executionStartedAt) + 2_000)
    expect(render('running')).toContain('已运行 2秒')
    const reply = { type: 'text', id: 'reply', text: '首段回复', provisional: true } as const
    expect(render('running', [reply])).toMatch(/首段回复[\s\S]*已运行 2秒/)
    expect(render('completed', [{ ...reply, provisional: false }])).not.toContain('已运行')
    expect(render('pending')).toContain('等待执行')
    expect(render('cancelling')).toContain('正在停止')
    for (const status of ['pending', 'cancelling', 'waiting_approval', 'waiting_input', 'completed'] as const) {
      expect(render(status)).not.toContain('role="timer"')
    }
  } finally {
    now.mockRestore()
  }
})

it('单条调用与折叠组的运行文案一致，执行中展示动作与目标，完成后按成功动作汇总', () => {
  const view = makeView('tool-activity')
  const read: ConversationToolView = { toolCallId: 'read', name: 'read', arguments: { path: 'notes.md' },
    status: 'succeeded', createdAt, updatedAt: createdAt }
  const search: ConversationToolView = { ...read, toolCallId: 'search', name: 'grep', arguments: { pattern: 'orderedRef' }, status: 'running' }
  const longCmd = `git status --short && echo ${'x'.repeat(220)}`
  const longCmdHtml = longCmd.replaceAll('&', '&amp;')
  const bash: ConversationToolView = { ...read, toolCallId: 'bash', name: 'bash', arguments: { command: longCmd }, status: 'running' }
  const render = (status: ConversationRunView['run']['status'], tools: readonly ConversationToolView[]) => renderToStaticMarkup(
    createElement(TooltipProvider, {}, createElement(ConversationRun, {
      view: { ...view, run: { ...view.run, status }, tools, blocks: tools.map(({ toolCallId }) => ({ type: 'tool' as const, id: toolCallId, toolCallId })) },
      agentName: 'Keiko', hideApproval: true,
      onApprovalResolved: vi.fn(), onOpenFile: vi.fn(), onOpenFileChange: vi.fn(),
    })),
  )

  const singleRunning = render('running', [search])
  const groupRunning = render('running', [read, search])
  for (const html of [singleRunning, groupRunning]) {
    expect(html).toContain('title="搜索代码"')
    expect(html).toContain('orderedRef')
    expect(html).not.toContain('正在搜索代码')
    expect(html).toContain('aria-expanded="false"')
  }

  const singleCmd = render('running', [bash])
  const groupCmd = render('running', [read, bash])
  for (const html of [singleCmd, groupCmd]) {
    expect(html).toContain('title="执行命令"')
    expect(html).toContain(longCmdHtml)
    expect(html).not.toContain('正在执行命令')
  }

  const history = render('completed', [read, { ...search, status: 'unknown' }])
  expect(history).toContain('title="读取文件"')
  expect(history).toContain('结果未知')
  expect(history).toContain('aria-expanded="false"')
  expect(history).not.toMatch(/次调用|已读取文件|notes\.md|orderedRef/)
})

it.each([
  { scenario: '顶层调用', nested: false, scriptError: undefined },
  { scenario: '脚本成功', nested: true, scriptError: undefined },
  { scenario: '脚本失败', nested: true, scriptError: 'CODEMODE_EXECUTION_FAILED' },
  { scenario: '脚本结果未知', nested: true, scriptError: 'TOOL_OUTCOME_UNKNOWN' },
])('白屏排查实时回放、途中刷新和历史回放均将技能和命令保留在同组（$scenario）', ({ nested, scriptError }) => {
  const initial = makeView('startup')
  const { run } = initial
  const session: Session = { id: run.sessionId, sessionKey, agentId: run.agentId, projectId: null,
    mode: 'normal', status: 'active', createdAt }
  const calls = [
    { toolCallId: 'read-skill', name: 'read', arguments: { path: '/bundles/skill/SKILL.md' } },
    { toolCallId: 'cmd-1', name: 'bash', arguments: { command: 'rg startup' } },
    { toolCallId: 'cmd-2', name: 'bash', arguments: { command: 'rg renderer' } },
  ]
  const script = { toolCallId: 'script', name: 'codemode', arguments: {} }
  const intro: Message = { id: 'intro', runId: run.id, sessionId: session.id, recordId: '2', role: 'assistant', createdAt,
    content: '我先检查桌面端的启动流程和日志。',
    toolCalls: (nested ? [script] : calls).map((call) => ({ ...call, arguments: JSON.stringify(call.arguments) })) }
  const finding: Message = { ...intro, id: 'finding', recordId: '3', toolCalls: undefined,
    content: '前端资源已打包，下一步检查后端连接。' }
  const events: RunEvent[] = []
  const emit = (type: RunEvent['type'], data: unknown) => events.push({ runId: run.id, seq: events.length + 1, timestamp: createdAt, type, data })
  emit('run.status_changed', { from: 'pending', to: 'running' })
  emit('model.text_delta', { delta: intro.content })
  emit('message.committed', { messageId: intro.id, message: intro })
  if (nested) emit('tool.started', script)
  for (const call of calls) emit('tool.started', { ...call, ...(nested ? { parentToolCallId: script.toolCallId } : {}) })
  emit('tool.finished', { toolCallId: 'read-skill', status: 'succeeded',
    result: { toolCallId: 'read-skill', status: 'succeeded', output: '技能原始正文', durationMs: 4, isTruncated: false } })
  emit('skill.loaded', { name: 'karpathy-guidelines', source: 'user', bundleId: 'bundle-skill', trigger: 'model', toolCallId: 'read-skill' })
  const refreshAt = events.length
  for (const call of calls.slice(1)) emit('tool.finished', { toolCallId: call.toolCallId, status: 'succeeded' })
  if (nested) emit('tool.finished', { toolCallId: script.toolCallId, status: scriptError ? 'failed' : 'succeeded', errorCode: scriptError })
  emit('model.text_delta', { delta: finding.content })
  emit('message.committed', { messageId: finding.id, message: finding })
  emit('run.completed', { result: finding.content })

  const live = events.reduce(reduceConversationEvent, { ...initial, lastEventSeq: 0 })
  const snapshot = projectConversationRun({ run, events: events.slice(0, refreshAt), messages: [intro], tools: [], pendingApproval: null }, session)
  const refreshed = events.slice(refreshAt).reduce(reduceConversationEvent, snapshot)
  const history = projectConversationRun({ run: { ...run, status: 'completed', result: finding.content },
    events, messages: [intro, finding], tools: [], pendingApproval: null }, session)
  for (const view of [live, refreshed, history]) {
    const { items, skillReads } = buildConversationRenderItems(view)
    expect(items.map((item) => item.type)).toEqual(['text', 'process', 'text'])
    expect(items[0]).toMatchObject({ block: { text: intro.content } })
    expect(items[2]).toMatchObject({ block: { text: finding.content } })
    const group = items[1]
    if (group?.type !== 'process') throw new Error('缺少工具过程组')
    expect(group.items.every((item) => item.type === 'tool')).toBe(true)
    const roots = group.items.flatMap((item) => item.type === 'tool' ? [item.tool] : [])
    const summary = presentToolGroup(roots, view.tools, false, { skillReads })
    expect(summary.label).toBe('读取技能，执行命令 ×2')
    expect(summary.visible.map((tool) => tool.toolCallId)).toEqual([
      ...(scriptError ? [script.toolCallId] : []), ...calls.map((call) => call.toolCallId),
    ])
    expect(summary.risk).toBe(scriptError === 'TOOL_OUTCOME_UNKNOWN' ? 'unknown' : scriptError ? 'failed' : null)
    expect(skillReads.size).toBe(1)
    const read = summary.visible.find((tool) => tool.toolCallId === 'read-skill')!
    expect(presentTool(read, false, [], skillReads.get(read.toolCallId))).toMatchObject({
      label: '已读取 Karpathy Guidelines 技能', target: '/bundles/skill/SKILL.md',
    })
    expect(read.result?.output).toBe('技能原始正文')
  }
  if (nested) expect(history.tools.some((tool) => tool.toolCallId === script.toolCallId)).toBe(Boolean(scriptError))
})

it('显式和旧技能保留事件位次，不猜测对应文件；提问和用户引导保留独立边界', () => {
  const view = makeView('boundaries')
  const read: ConversationToolView = { toolCallId: 'read', name: 'read', arguments: { path: '/bundles/skill/SKILL.md' },
    status: 'succeeded', createdAt, updatedAt: createdAt }
  const cmd: ConversationToolView = { ...read, toolCallId: 'cmd', name: 'bash' }
  const question: RunQuestion = { id: 'q', runId: view.run.id, toolCallId: 'question',
    questions: [{ id: 'platform', type: 'text', prompt: '请提供系统版本' }], status: 'pending',
    answers: null, createdAt, resolvedAt: null }
  const { items, skillReads } = buildConversationRenderItems({ ...view, tools: [read, cmd], questions: [question], blocks: [
    { id: 'read', type: 'tool', toolCallId: read.toolCallId },
    { id: 'explicit', type: 'skill', name: 'karpathy-guidelines', bundleId: 'skill' },
    { id: 'cmd', type: 'tool', toolCallId: cmd.toolCallId },
    { id: 'question', type: 'tool', toolCallId: question.toolCallId },
    { id: 'legacy', type: 'skill', name: 'legacy-skill', bundleId: 'legacy' },
    { id: 'steer', type: 'user', messageId: 'steer' },
  ] })
  expect(skillReads.size).toBe(0)
  expect(items.map((item) => item.type)).toEqual(['process', 'question', 'process', 'user'])
  expect(items[0]).toMatchObject({ items: [{ id: 'read' }, { id: 'explicit' }, { id: 'cmd' }] })
  expect(items[2]).toMatchObject({ items: [{ id: 'legacy' }] })
})

it('实时结束与重载历史对同文件多次编辑、脚本子调用和异常记录展示一致的完成汇总', () => {
  const initial = makeView('summary-parity')
  const { run } = initial
  const session: Session = { id: run.sessionId, sessionKey, agentId: run.agentId, projectId: null,
    mode: 'normal', status: 'active', createdAt }
  const editTop = { toolCallId: 'edit-1', name: 'edit', arguments: { path: 'src/app.ts', edits: [{ oldText: 'a', newText: 'b' }] } }
  const script = { toolCallId: 'script', name: 'codemode', arguments: {} }
  const editChild = { toolCallId: 'edit-2', parentToolCallId: script.toolCallId, name: 'edit', arguments: { path: 'src/app.ts', edits: [{ oldText: 'b', newText: 'c' }] } }
  const cmd1 = { toolCallId: 'cmd-1', name: 'bash', arguments: { command: 'pnpm test' } }
  const cmd2 = { toolCallId: 'cmd-2', parentToolCallId: script.toolCallId, name: 'powershell', arguments: { command: 'Get-Date' } }
  const failedCmd = { toolCallId: 'cmd-fail', parentToolCallId: script.toolCallId, name: 'bash', arguments: { command: 'exit 1' } }
  const unknownCmd = { toolCallId: 'cmd-unknown', parentToolCallId: script.toolCallId, name: 'bash', arguments: { command: 'sleep 10' } }

  const intro: Message = {
    id: 'intro', runId: run.id, sessionId: session.id, recordId: '2', role: 'assistant', createdAt,
    content: '',
    toolCalls: [editTop, script, cmd1].map((call) => ({ ...call, arguments: JSON.stringify(call.arguments) })),
  }
  const done: Message = { ...intro, id: 'done', recordId: '3', toolCalls: undefined, content: '已完成。' }
  const events: RunEvent[] = []
  const emit = (type: RunEvent['type'], data: unknown) => events.push({ runId: run.id, seq: events.length + 1, timestamp: createdAt, type, data })
  emit('run.status_changed', { from: 'pending', to: 'running' })
  emit('message.committed', { messageId: intro.id, message: intro })
  for (const call of [editTop, script, editChild, cmd1, cmd2, failedCmd, unknownCmd]) emit('tool.started', call)
  for (const id of [editTop.toolCallId, editChild.toolCallId, cmd1.toolCallId, cmd2.toolCallId, script.toolCallId]) {
    emit('tool.finished', { toolCallId: id, status: 'succeeded' })
  }
  emit('tool.finished', { toolCallId: failedCmd.toolCallId, status: 'failed', errorCode: 'TOOL_EXECUTION_FAILED' })
  emit('tool.finished', { toolCallId: unknownCmd.toolCallId, status: 'unknown', errorCode: 'TOOL_OUTCOME_UNKNOWN' })
  emit('message.committed', { messageId: done.id, message: done })
  emit('run.completed', { result: done.content })

  const live = events.reduce(reduceConversationEvent, { ...initial, lastEventSeq: 0 })
  const history = projectConversationRun({
    run: { ...run, status: 'completed', result: done.content },
    events,
    messages: [intro, done],
    tools: [],
    pendingApproval: null,
  }, session)

  for (const view of [live, history]) {
    const html = renderToStaticMarkup(createElement(TooltipProvider, {}, createElement(ConversationRun, {
      view, agentName: 'Keiko', hideApproval: true,
      onApprovalResolved: vi.fn(), onOpenFile: vi.fn(), onOpenFileChange: vi.fn(),
    })))
    expect(html).toContain('title="编辑文件 ×2，执行命令 ×2"')
    expect(html).toContain('结果未知')
    expect(html).not.toContain('已编辑文件')
    expect(html).not.toContain('运行了')
  }
})
