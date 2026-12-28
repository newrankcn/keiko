import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConversationRunView, ConversationSnapshot, SessionListItem } from '@keiko/protocol/gateway'

vi.mock('../src/models/gateway/api.js', () => ({
  getGatewayInstanceId: () => undefined,
}))

import { isSameConversationRunView } from '../src/models/conversation/run-slice.js'
import { appStore } from '../src/models/workspace/app-store.js'

const sessionKey = 'agent:main:keiko:desktop:local:slice'

function makeSession(id: string): SessionListItem {
  return {
    id,
    sessionKey,
    agentId: 'main',
    projectId: null,
    workDirectory: null,
    modelId: null,
    thinkingLevel: null,
    title: null,
    mode: 'normal',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'active',
    permissionMode: null,
    revision: '1',
    activeRunStatus: null,
    capabilities: { canStartRun: true },
  }
}

function makeRunView(id: string, createdAt: string, status: ConversationRunView['run']['status'] = 'completed', text = 'done'): ConversationRunView {
  return {
    run: {
      id,
      sessionId: 'sess-slice',
      agentId: 'main',
      input: `prompt ${id}`,
      status,
      modelTurns: 1,
      execution: { version: 1, baseSessionKey: sessionKey, runtimeKey: sessionKey, origin: { kind: 'local' } },
      createdAt,
      updatedAt: createdAt,
      result: status === 'completed' ? text : null,
      errorReason: null,
    },
    origin: { kind: 'local' },
    messages: [],
    blocks: [{ id: `${id}:text`, type: 'text', text, provisional: status === 'running' }],
    tools: [],
    questions: [],
    pendingQuestion: null,
    pendingApproval: null,
    compactionAttemptId: null,
    lastEventSeq: 3,
  }
}

function makeSnapshot(runs: ConversationRunView[], nextCursor: string | null = null): ConversationSnapshot {
  return {
    sessionId: 'sess-slice',
    mode: 'normal',
    latestRecordId: '10',
    activeRunId: runs.find((item) => item.run.status === 'running')?.run.id ?? null,
    nextCursor,
    capabilities: { canStartRun: true },
    contextUsage: {
      contextTokens: null, contextWindow: null, measurement: null,
      inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
      totalInputTokens: null, totalCacheReadTokens: null, modelCalls: 0,
    },
    performance: { averageFirstTokenMs: null, tokensPerSecond: null },
    inputQueue: { sessionId: 'sess-slice', revision: 1, pausedReason: null, activeRunId: null, inputs: [] },
    currentTaskGroup: null,
    runs,
  }
}

afterEach(() => {
  appStore.setState({ sessions: [], currentSessionId: null, isDraftSession: true })
  appStore.getState().resetRunState()
})

describe('run-slice 零 JSON.stringify 合并与增量更新引用稳定性', () => {
  it('终态服务端投影复用等价视图，reply 变化时生成新视图', () => {
    const sess = makeSession('sess-slice')
    appStore.getState().setSessions([sess])
    appStore.getState().selectSession(sess.id)

    const run1a = makeRunView('run-1', '2026-01-01T00:01:00.000Z', 'completed', '答案一')
    const run2a = makeRunView('run-2', '2026-01-01T00:02:00.000Z', 'completed', '答案二')
    appStore.getState().applyConversationSnapshot(makeSnapshot([run1a, run2a], 'cursor-old'))

    const initialRuns = appStore.getState().conversationRuns
    expect(initialRuns[0]).toBe(run1a)
    expect(initialRuns[1]).toBe(run2a)

    // 增量刷新返回 [run-2, run-3]：run-2 等价应复用旧引用，run-1 和旧 nextCursor 必须保留
    const run2b = makeRunView('run-2', '2026-01-01T00:02:00.000Z', 'completed', '答案二')
    const run3 = makeRunView('run-3', '2026-01-01T00:03:00.000Z', 'running', '生成中')
    appStore.getState().applyConversationSnapshot(makeSnapshot([run2b, run3], 'cursor-incremental'))

    const afterIncremental = appStore.getState().conversationRuns
    expect(afterIncremental.map((item) => item.run.id)).toEqual(['run-1', 'run-2', 'run-3'])
    expect(afterIncremental[0]).toBe(run1a)
    expect(afterIncremental[1]).toBe(run2a)
    expect(afterIncremental[2]).toBe(run3)
    expect(appStore.getState().conversationCursor).toBe('cursor-old')

    // 若终态 Run 的 reply 投递状态变化，必须更新引用
    const run2WithReply: ConversationRunView = {
      ...makeRunView('run-2', '2026-01-01T00:02:00.000Z', 'completed', '答案二'),
      reply: {
        runId: 'run-2',
        inboxId: 'in-1',
        channelType: 'wecom',
        accountId: 'acc-1',
        peer: { kind: 'direct', id: 'peer-1' },
        status: 'sent',
      },
    }
    expect(isSameConversationRunView(run2a, run2WithReply)).toBe(false)
    appStore.getState().applyConversationSnapshot(makeSnapshot([run2WithReply, run3], 'cursor-incremental'))
    expect(appStore.getState().conversationRuns[1]).toBe(run2WithReply)
    expect(appStore.getState().conversationRuns[0]).toBe(run1a)
  })

  it.each(['running', 'completed'] as const)('相同事件水位的 %s 快照仍检查 Run 和引导消息的引用位置及批注', (status) => {
    const session = makeSession('sess-slice')
    appStore.getState().setSessions([session])
    appStore.getState().selectSession(session.id)
    const view = makeRunView('run-1', '2026-01-01T00:01:00.000Z', status)
    const ref = { id: 'ref', content: '原文', offset: 1 }
    const message = { id: 'm', role: 'user' as const, sessionId: session.id, runId: view.run.id, recordId: '2',
      createdAt: view.run.createdAt, content: '引导', references: [ref] }
    const prior = { ...view, run: { ...view.run, references: [ref] }, messages: [message] }
    appStore.getState().applyConversationSnapshot(makeSnapshot([prior]))
    expect(isSameConversationRunView(prior, structuredClone(prior))).toBe(true)
    for (const changed of [{ ...ref, offset: 0 }, { ...ref, comment: '新的批注' }]) {
      expect(isSameConversationRunView(prior, { ...prior, run: { ...prior.run, references: [changed] } })).toBe(false)
      expect(isSameConversationRunView(prior, { ...prior, messages: [{ ...message, references: [changed] }] })).toBe(false)
    }
  })

  it('同一事件水位的技能调用关联变化不会复用旧活动视图', () => {
    const view = makeRunView('run-1', '2026-01-01T00:01:00.000Z', 'running')
    const skill = { id: 'skill', type: 'skill', name: 'keiko-guide', bundleId: 'bundle' } as const
    const prior = { ...view, blocks: [skill] }
    const linked = { ...view, blocks: [{ ...skill, toolCallId: 'read-guide' }] }
    expect(isSameConversationRunView(prior, linked)).toBe(false)
    expect(isSameConversationRunView(linked, { ...linked })).toBe(true)
  })

  it('applyRunEvents 只更新目标 Run 引用，未受影响的历史 Run 保持引用不变', () => {
    const sess = makeSession('sess-slice')
    appStore.getState().setSessions([sess])
    appStore.getState().selectSession(sess.id)

    const run1 = makeRunView('run-1', '2026-01-01T00:01:00.000Z', 'completed', '历史')
    const run2 = makeRunView('run-2', '2026-01-01T00:02:00.000Z', 'running', '初始')
    appStore.getState().applyConversationSnapshot(makeSnapshot([run1, run2]))

    appStore.getState().applyRunEvents([
      {
        runId: 'run-2',
        seq: 4,
        type: 'model.text_delta',
        timestamp: '2026-01-01T00:02:01.000Z',
        data: { delta: '增量' },
      },
    ])

    const nextRuns = appStore.getState().conversationRuns
    expect(nextRuns[0]).toBe(run1)
    expect(nextRuns[1]).not.toBe(run2)
    expect(nextRuns[1]?.blocks[0]).toMatchObject({ type: 'text', text: '初始增量' })
  })
})
