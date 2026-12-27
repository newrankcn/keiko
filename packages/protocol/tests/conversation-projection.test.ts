import { describe, expect, it } from 'vitest'
import {
  buildKeikoSessionKey,
  type ConversationRunSource,
  type Message,
  type Run,
  type RunEvent,
  type Session,
} from '../src/index.js'
import { projectConversationRun, reduceConversationEvent } from '../src/gateway/conversation.js'

const createdAt = '2026-01-01T00:00:00.000Z'

function createFixture(status: Run['status'] = 'running') {
  const sessionKey = buildKeikoSessionKey('main', 'route-proj')
  const session: Session = {
    id: 'sess-proj',
    sessionKey,
    agentId: 'main',
    projectId: null,
    workDirectory: null,
    modelId: null,
    thinkingLevel: null,
    title: null,
    mode: 'normal',
    createdAt,
    status: 'active',
    permissionMode: null,
    revision: '1',
  }
  const run: Run = {
    id: 'run-proj',
    sessionId: session.id,
    agentId: session.agentId,
    input: '你好',
    status,
    modelTurns: 1,
    execution: { version: 1, baseSessionKey: sessionKey, runtimeKey: sessionKey, origin: { kind: 'local' } },
    createdAt,
    updatedAt: createdAt,
    result: null,
    errorReason: null,
  }
  return { session, run }
}

describe('projectConversationRun 计时起点', () => {
  it.each(['continue', 'edit'])('显式重开后以本次启动为起点，审批后不重置（%s）', (kind) => {
    const { session, run } = createFixture()
    const startedAt = '2026-01-01T00:00:05.000Z'
    const restartedAt = '2026-01-02T00:00:10.000Z'
    const event = { runId: run.id, timestamp: createdAt }
    const events: RunEvent[] = [
      { ...event, seq: 1, type: 'run.status_changed', timestamp: startedAt, data: { from: 'pending', to: 'running' } },
      { ...event, seq: 2, type: 'run.completed', timestamp: '2026-01-01T00:00:06.000Z', data: {} },
      { ...event, seq: 3, type: 'run.reopened', timestamp: '2026-01-02T00:00:00.000Z', data: { kind, idempotencyKey: 'reopen' } },
      { ...event, seq: 4, type: 'run.status_changed', timestamp: restartedAt, data: { from: 'pending', to: 'running' } },
      { ...event, seq: 5, type: 'run.status_changed', timestamp: '2026-01-02T00:00:20.000Z', data: { from: 'running', to: 'waiting_approval' } },
      { ...event, seq: 6, type: 'run.status_changed', timestamp: '2026-01-02T00:10:30.000Z', data: { from: 'waiting_approval', to: 'running' } },
    ]
    const source: ConversationRunSource = { run, events, messages: [], tools: [], pendingApproval: null }
    const initial = projectConversationRun({ ...source, events: events.slice(0, 1) }, session)
    expect(initial.executionStartedAt).toBe(startedAt)
    const pending = events.slice(1, 3).reduce(reduceConversationEvent, initial)
    expect(pending.executionStartedAt).toBeUndefined()
    const live = events.slice(3).reduce(reduceConversationEvent, pending)
    const snapshot = projectConversationRun(source, session)
    expect(live.executionStartedAt).toBe(restartedAt)
    expect(snapshot.executionStartedAt).toBe(restartedAt)
  })
})

describe('projectConversationRun 流式增量合并投影', () => {
  it('实施首条真实引导在流式与历史中均留在助手进度之后，不投影为初始输入', () => {
    const { session, run } = createFixture()
    const target = { planId: 'plan_abcd1234-1234-4567-8abc-0123456789ab', revision: 'a'.repeat(64) }
    const promptless = { ...run, input: '', planImplementation: target }
    const steer: Message = { id: 'msg-steer', runId: run.id, sessionId: session.id, recordId: '9',
      role: 'user', content: '先保留现有单测', createdAt: createdAt }
    const progress: RunEvent = { runId: run.id, seq: 1, timestamp: createdAt, type: 'model.text_delta', data: { delta: '正在处理' } }
    const commit: RunEvent = { runId: run.id, seq: 2, timestamp: createdAt, type: 'message.committed',
      data: { messageId: steer.id, message: steer } }
    const source: ConversationRunSource = { run: promptless, events: [progress], messages: [], tools: [], pendingApproval: null }
    const initial = projectConversationRun(source, session)
    expect(initial.messages).toEqual([])
    const live = reduceConversationEvent(initial, commit)
    const history = projectConversationRun({ ...source, messages: [steer], events: [progress, commit] }, session)
    for (const view of [live, history]) {
      expect(view.messages).toEqual([steer])
      expect(view.blocks.map(({ type }) => type)).toEqual(['text', 'user'])
      expect(view.blocks.at(-1)).toMatchObject({ messageId: steer.id })
    }
    const ordinary = projectConversationRun({ ...source, run, messages: [steer], events: [commit] }, session)
    expect(ordinary.blocks).toEqual([])
  })

  it('合并相邻同类型 text/reasoning delta 后与逐事件 reduce 结果完全一致（含空增量与交替块）', () => {
    const { session, run } = createFixture('running')
    const events: RunEvent[] = [
      { runId: run.id, seq: 1, type: 'run.created', timestamp: createdAt, data: { runId: run.id, sessionId: session.id } },
      { runId: run.id, seq: 2, type: 'model.reasoning_delta', timestamp: createdAt, data: { delta: '' } },
      { runId: run.id, seq: 3, type: 'model.reasoning_delta', timestamp: createdAt, data: { delta: '先分析' } },
      { runId: run.id, seq: 4, type: 'model.reasoning_delta', timestamp: createdAt, data: { delta: '问题' } },
      { runId: run.id, seq: 5, type: 'model.text_delta', timestamp: createdAt, data: { delta: '' } },
      { runId: run.id, seq: 6, type: 'model.text_delta', timestamp: createdAt, data: { delta: '第一段' } },
      { runId: run.id, seq: 7, type: 'model.text_delta', timestamp: createdAt, data: { delta: '正文' } },
      { runId: run.id, seq: 8, type: 'model.text_delta', timestamp: createdAt, data: { delta: '' } },
      // 跳过乱序/重复序号的事件
      { runId: run.id, seq: 7, type: 'model.text_delta', timestamp: createdAt, data: { delta: '重复' } },
      { runId: run.id, seq: 9, type: 'model.reasoning_delta', timestamp: createdAt, data: { delta: '再核对' } },
      { runId: run.id, seq: 10, type: 'model.text_delta', timestamp: createdAt, data: { delta: '结论' } },
    ]
    const source: ConversationRunSource = {
      run,
      messages: [],
      events,
      tools: [],
      pendingApproval: null,
    }

    const projected = projectConversationRun(source, session)

    // 对照逐事件 reduce 的基线结果
    let reduced = {
      run: { ...run, status: 'pending' as Run['status'] },
      messages: [] as readonly Message[],
      origin: run.execution.origin,
      blocks: [],
      tools: [],
      questions: [],
      pendingQuestion: null,
      pendingApproval: null,
      compactionAttemptId: null,
      lastEventSeq: 0,
    } as ReturnType<typeof projectConversationRun>
    for (const event of events) {
      reduced = reduceConversationEvent(reduced, event)
    }

    expect(projected.lastEventSeq).toBe(10)
    expect(projected.blocks).toEqual(reduced.blocks)
    expect(projected.blocks).toEqual([
      { id: 'run-proj:delta:3', type: 'reasoning', text: '先分析问题', provisional: true },
      { id: 'run-proj:delta:6', type: 'text', text: '第一段正文', provisional: true },
      { id: 'run-proj:delta:9', type: 'reasoning', text: '再核对', provisional: true },
      { id: 'run-proj:delta:10', type: 'text', text: '结论', provisional: true },
    ])
  })

  it('大量连续 text_delta 在 message.committed 与 model.output_discarded 边界正确收口', () => {
    const { session, run } = createFixture('running')
    const assistantMessage: Message = {
      id: 'msg-a1',
      sessionId: session.id,
      runId: run.id,
      role: 'assistant',
      content: '完整回答',
      createdAt,
    }
    const deltaEvents: RunEvent[] = Array.from({ length: 200 }, (_, i) => ({
      runId: run.id,
      seq: i + 2,
      type: 'model.text_delta',
      timestamp: createdAt,
      data: { delta: 'a' },
    }))
    const events: RunEvent[] = [
      { runId: run.id, seq: 1, type: 'run.created', timestamp: createdAt, data: { runId: run.id, sessionId: session.id } },
      ...deltaEvents,
      { runId: run.id, seq: 202, type: 'message.committed', timestamp: createdAt, data: { messageId: assistantMessage.id } },
      { runId: run.id, seq: 203, type: 'model.text_delta', timestamp: createdAt, data: { delta: '未完成' } },
      { runId: run.id, seq: 204, type: 'model.text_delta', timestamp: createdAt, data: { delta: '草稿' } },
      { runId: run.id, seq: 205, type: 'model.output_discarded', timestamp: createdAt, data: {} },
    ]

    const projected = projectConversationRun({
      run,
      messages: [assistantMessage],
      events,
      tools: [],
      pendingApproval: null,
    }, session)

    expect(projected.lastEventSeq).toBe(205)
    expect(projected.interruptedText).toBe('未完成草稿')
    expect(projected.blocks).toEqual([
      { id: 'msg-a1', type: 'text', text: '完整回答', messageId: 'msg-a1', provisional: false },
    ])
  })
})
