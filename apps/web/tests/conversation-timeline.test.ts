import { afterEach, describe, expect, it } from 'vitest'
import type { ConversationRunView, ConversationToolView } from '@keiko/protocol/gateway'
import type { LocalConversationInput } from '../src/models/conversation/conversation-submission.js'
import { buildConversationRenderItems, buildConversationTimeline } from '../src/models/conversation/conversation-timeline.js'
import { getNewSessionDraftKey, promptDraftStore } from '../src/models/conversation/prompt-draft-store.js'

const createdAt = '2026-01-01T00:00:00.000Z'
const sessionKey = 'agent:main:keiko:desktop:local:route-1'
const message: LocalConversationInput = {
  id: 'local:1', afterRunId: 'previous', createdAt, input: '同一段正文', images: [], references: [], queued: false,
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
  const before = buildConversationRenderItems({ ...view, tools: [tool], blocks: [toolBlock, draft] })
  const next = { ...draft, text: '第一段还在继续' }
  const after = buildConversationRenderItems({ ...view, tools: [tool], blocks: [toolBlock, next] })

  expect(after[0]).toEqual({ type: 'process', id: 'tool', items: [{ type: 'tool', id: 'tool', tool }] })
  expect(after[0]).toEqual(before[0])
  expect(after[1]).toEqual({ type: 'text', block: next })
})
