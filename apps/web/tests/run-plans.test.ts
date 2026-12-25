import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { sessionPlanHref, type Session, type SessionPlanMutationResult, type SessionPlanSummary, type TypedRunEvent } from '@keiko/protocol/domain'
import { projectConversationRun, reduceConversationEvent, type ConversationRunView, type ConversationToolView } from '@keiko/protocol/gateway'
import { ConversationRun } from '../src/features/conversation/ConversationRun.js'
import { collectRunPlanChanges } from '../src/models/conversation/run-plans.js'

vi.mock('../src/models/gateway/api.js', () => ({ gatewayClient: {}, getVault: vi.fn(), resolveApproval: vi.fn() }))
vi.mock('../src/ui/MarkdownContent.js', () => ({ MarkdownContent: ({ text }: { text: string }) => text }))

const timestamp = '2026-01-01T00:00:00.000Z'
const session: Session = {
  id: 'sess_plans', agentId: 'main', sessionKey: 'agent:main:keiko:desktop:local:plans',
  projectId: null, createdAt: timestamp, mode: 'plan', status: 'active',
}
const planId = 'plan_a1b2c3d4-1234-4567-8abc-0123456789ab'
const otherPlanId = 'plan_b1b2c3d4-1234-4567-8abc-0123456789ab'
const origin = { kind: 'local' } as const

function makePlan(title: string, revision: string, id = planId): SessionPlanSummary {
  return { id, title, revision: revision.repeat(64), fileName: '会话方案-abc123.md', createdAt: timestamp, updatedAt: timestamp,
    href: sessionPlanHref(session.id, id) }
}

function makeWrite(id: string, seq: number, payload: SessionPlanMutationResult): ConversationToolView {
  return { toolCallId: id, name: 'plan_write', arguments: {}, status: 'succeeded', finishedEventSeq: seq,
    createdAt: timestamp, updatedAt: timestamp,
    result: { toolCallId: id, status: 'succeeded', output: JSON.stringify(payload), isTruncated: false, durationMs: 1 } }
}

function makeRun(id: string, tools: readonly ConversationToolView[] = [], status: ConversationRunView['run']['status'] = 'completed'): ConversationRunView {
  return {
    run: { id, sessionId: session.id, agentId: session.agentId, input: '保存方案', status, modelTurns: 1,
      execution: { version: 1, baseSessionKey: session.sessionKey, runtimeKey: session.sessionKey, origin },
      createdAt: timestamp, updatedAt: timestamp, result: null, errorReason: null },
    origin, tools, blocks: [], messages: [], questions: [], pendingQuestion: null, pendingApproval: null,
    compactionAttemptId: null, lastEventSeq: 0,
  }
}

const created = { result: 'created', plan: makePlan('方案初稿', 'a') } as const
const updated = { result: 'updated', plan: makePlan('方案修订', 'b') } as const

describe('回复尾部的计划变更', () => {
  it('新建和后续每次修订各自留在保存的回复，仅讨论或无变化不加卡片', () => {
    const latest = { result: 'updated', plan: makePlan('方案定稿', 'c') } as const
    const rounds = [
      makeRun('create', [makeWrite('w1', 1, created)]),
      makeRun('update', [makeWrite('w2', 1, updated)]),
      makeRun('discuss'),
      makeRun('finalize', [makeWrite('w3', 1, latest)]),
      makeRun('unchanged', [makeWrite('w4', 1, { ...latest, result: 'unchanged' })]),
    ]

    expect(rounds.map(collectRunPlanChanges)).toEqual([[created], [updated], [], [latest], []])
    expect(latest.plan.href).toBe(created.plan.href)
  })

  it('按完成序号收录独立方案及 Code Mode 子调用，同轮同一份方案仅保留最后一次变更', () => {
    const another = { result: 'created', plan: makePlan('独立方案', 'a', otherPlanId) } as const
    const run = makeRun('multiple', [
      { ...makeWrite('updated', 4, updated), parentToolCallId: 'script' },
      makeWrite('created', 2, created),
      makeWrite('other', 3, another),
      makeWrite('unchanged', 5, { ...updated, result: 'unchanged' }),
    ])

    expect(collectRunPlanChanges(run)).toEqual([another, updated])
  })

  it('不从读取、脚本包装、失败、截断、无效输出或跨会话结果生成卡片', () => {
    const full = makeWrite('valid', 1, created)
    const run = makeRun('invalid', [
      { ...full, name: 'plan_get' },
      { ...full, name: 'codemode' },
      { ...full, status: 'failed' },
      { ...full, result: { ...full.result!, status: 'failed' } },
      { ...full, result: { ...full.result!, isTruncated: true } },
      { ...full, result: { ...full.result!, output: '{' } },
      { ...full, result: { ...full.result!, toolCallId: 'different' } },
      makeWrite('wrong-session', 2, { ...created, plan: { ...created.plan, href: sessionPlanHref('other', planId) } }),
      makeWrite('wrong-id', 3, { ...created, plan: { ...created.plan, href: sessionPlanHref(session.id, otherPlanId) } }),
    ])

    expect(collectRunPlanChanges(run)).toEqual([])
  })

  it('实时结束和历史快照都保留已确认的保存，编辑重发不继承原回复的卡片', () => {
    const view = makeRun('run', [], 'running')
    const tool = makeWrite('write', 2, created)
    const event = { runId: view.run.id, timestamp }
    const started: TypedRunEvent = { ...event, seq: 1, type: 'tool.started',
      data: { toolCallId: tool.toolCallId, name: tool.name, arguments: tool.arguments } }
    const saved: TypedRunEvent = { ...event, seq: 2, type: 'tool.finished',
      data: { toolCallId: tool.toolCallId, status: 'succeeded' } }
    const stopped: TypedRunEvent = { ...event, seq: 3, type: 'run.cancelled', data: {} }
    const streaming = reduceConversationEvent(reduceConversationEvent(view, started), { ...saved, data: { ...saved.data, result: tool.result } })
    expect(collectRunPlanChanges(streaming)).toEqual([])
    const terminal = reduceConversationEvent(streaming, stopped)
    expect(collectRunPlanChanges(terminal)).toEqual([created])

    const snapshot = projectConversationRun({
      run: terminal.run, events: [started, saved, stopped], messages: [], pendingApproval: null,
      tools: [{ ...tool, id: 'invocation', runId: view.run.id, eventId: '1', parentInvocationId: null,
        toolVersion: 'session-plan-v1', arguments: '{}' }],
    }, session)
    expect(collectRunPlanChanges(snapshot)).toEqual([created])

    const reopened = reduceConversationEvent(terminal, { ...event, seq: 4, type: 'run.reopened', data: { kind: 'edit', idempotencyKey: 'edit' } })
    const regenerated = reduceConversationEvent(reopened, { ...event, seq: 5, type: 'run.completed', data: {} })
    expect(collectRunPlanChanges(regenerated)).toEqual([])
  })

  it('实施 Run 没有用户气泡或编辑入口，保留助手正文与继续入口', () => {
    const view = makeRun('implementation', [], 'cancelled')
    const html = renderToStaticMarkup(createElement(ConversationRun, {
      view: { ...view, run: { ...view.run, input: '', planImplementation: { planId, revision: created.plan.revision } },
        blocks: [{ type: 'text', id: 'text', text: '开始执行', provisional: false }] },
      agentName: 'Keiko', hideApproval: true, onApprovalResolved: vi.fn(), onContinue: vi.fn(), onResend: vi.fn(), onOpenFile: vi.fn(), onOpenFileChange: vi.fn(),
    }))
    expect(html).toContain('开始执行')
    expect(html).toContain('继续对话')
    expect(html).not.toContain('编辑消息')
    expect(html).not.toContain('data-reference-source=""')
    expect(html).not.toContain(planId)
    expect(html).not.toContain(created.plan.revision)
  })

  it('在回复正文之后渲染卡片，只读回复仍可预览，但不能实施', () => {
    const view = makeRun('read-only', [makeWrite('write', 1, created)])
    const html = renderToStaticMarkup(createElement(ConversationRun, {
      view: { ...view, blocks: [{ type: 'text', id: 'text', text: '方案摘要正文', provisional: false }] },
      agentName: 'Keiko', hideApproval: true, onApprovalResolved: vi.fn(), onOpenFile: vi.fn(), onOpenFileChange: vi.fn(),
    }))
    const [preview, implement] = html.match(/<button\b[^>]*>/g) ?? []
    expect(html).toMatch(/方案摘要正文[\s\S]*本轮保存的方案[\s\S]*复制回复/)
    expect(html).toContain(created.plan.fileName)
    expect(preview).toContain('aria-label="查看方案：方案初稿"')
    expect(preview).not.toContain('disabled=""')
    expect(implement).toContain('disabled=""')
    expect(html).toContain('实施</button>')
  })
})
