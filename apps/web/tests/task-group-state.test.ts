import { describe, expect, it } from 'vitest'
import { createStore } from 'zustand/vanilla'
import type { Run, RunEvent, SessionTaskGroup } from '@keiko/protocol/domain'
import type { ConversationRunView, ConversationSnapshot } from '@keiko/protocol/gateway'
import { createRunSlice, type RunSlice } from '../src/models/conversation/run-slice.js'
import type { AppStore } from '../src/models/workspace/app-store.js'

const GROUP_ID = 'tg_12345678-1234-4234-8234-123456789abc'

type TestStore = RunSlice & { currentSessionId: string | null; sessions: AppStore['sessions'] }

function createTestStore() {
  return createStore<TestStore>()((set, get, api) => ({
    currentSessionId: 'sess_1',
    sessions: [],
    ...createRunSlice(
      set as unknown as Parameters<typeof createRunSlice>[0],
      get as unknown as Parameters<typeof createRunSlice>[1],
      api as unknown as Parameters<typeof createRunSlice>[2],
    ),
  }))
}

function makeRun(status: Run['status'] = 'running'): Run {
  return {
    id: 'run_1',
    sessionId: 'sess_1',
    agentId: 'main',
    input: 'implement feature',
    status,
    execution: {
      origin: { kind: 'local' },
      sessionKey: 'agent:main:keiko:desktop:local:route-1',
    },
    modelTurns: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function makeView(status: Run['status'] = 'running'): ConversationRunView {
  return {
    run: makeRun(status),
    messages: [],
    origin: { kind: 'local' },
    blocks: [],
    tools: [],
    pendingApproval: null,
    questions: [],
    pendingQuestion: null,
    compactionAttemptId: null,
    lastEventSeq: 1,
  }
}

function makeGroup(overrides: Partial<SessionTaskGroup> = {}): SessionTaskGroup {
  return {
    groupId: GROUP_ID,
    sessionId: 'sess_1',
    title: '阶段目标',
    status: 'active',
    todos: [
      { content: 'Phase 1', status: 'completed' },
      { content: 'Phase 2', status: 'in_progress' },
    ],
    lastRunId: 'run_1',
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    ...overrides,
  }
}

function makeSnapshot(currentTaskGroup: SessionTaskGroup | null): ConversationSnapshot {
  return {
    sessionId: 'sess_1',
    mode: 'normal',
    runs: [makeView('running')],
    activeRunId: 'run_1',
    nextCursor: null,
    capabilities: { canStartRun: true },
    contextUsage: {
      contextTokens: null,
      contextWindow: null,
      measurement: null,
      inputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      totalInputTokens: null,
      totalCacheReadTokens: null,
      modelCalls: 0,
    },
    performance: { averageFirstTokenMs: null, tokensPerSecond: null },
    inputQueue: { sessionId: 'sess_1', state: 'idle', pauseReason: null, items: [] },
    currentTaskGroup,
  }
}

describe('Web RunSlice task group synchronization', () => {
  it('hydrates currentTaskGroup from snapshot and applies task_group.updated SSE events in real time', () => {
    const store = createTestStore()
    const initial = makeGroup()
    store.getState().applyConversationSnapshot(makeSnapshot(initial))
    expect(store.getState().currentTaskGroup?.revision).toBe(1)

    const updated = makeGroup({
      revision: 2,
      status: 'paused',
      todos: [
        { content: 'Phase 1', status: 'completed' },
        { content: 'Phase 2', status: 'completed' },
      ],
    })
    const event: RunEvent = {
      runId: 'run_1',
      seq: 2,
      type: 'task_group.updated',
      timestamp: '2026-01-01T00:02:00.000Z',
      data: { reason: 'run_ended', group: updated, currentTaskGroup: updated },
    }
    store.getState().applyRunEvents([event])
    expect(store.getState().currentTaskGroup).toEqual(updated)

    // 快照加载期间重放水位之后的事件也同步推进 currentTaskGroup
    const replayGroup = makeGroup({ revision: 3, status: 'active' })
    const replayEvent: RunEvent = {
      runId: 'run_1',
      seq: 3,
      type: 'task_group.updated',
      timestamp: '2026-01-01T00:03:00.000Z',
      data: { reason: 'write', group: replayGroup, currentTaskGroup: replayGroup },
    }
    store.getState().applyConversationSnapshot(makeSnapshot(initial), [replayEvent])
    expect(store.getState().currentTaskGroup).toEqual(replayGroup)

    store.getState().resetRunState()
    expect(store.getState().currentTaskGroup).toBeNull()
  })
})
