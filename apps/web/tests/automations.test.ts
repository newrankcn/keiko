import { describe, expect, it, vi } from 'vitest'
import { buildAutomationSessionKey, buildKeikoSessionKey, type Session } from '@keiko/protocol/domain'
import type { ConversationRunView, ConversationSnapshotResponse } from '@keiko/protocol/gateway'

vi.mock('../src/models/gateway/api.js', () => ({
  getGatewayInstanceId: () => undefined,
}))

import { getSessionChannelLabel, getSessionSource } from '../src/models/workspace/session-source.js'
import {
  formatAutomationScheduleSummary,
  formStateToScheduleInput,
  scheduleConfigToFormState,
  createDefaultScheduleFormState,
} from '../src/models/automations/format.js'
import { appStore } from '../src/models/workspace/app-store.js'

function makeRunView(id: string, createdAt: string): ConversationRunView {
  return {
    run: {
      id,
      sessionId: 'sess_auto_1',
      agentId: 'main',
      status: 'completed',
      input: `run ${id}`,
      modelTurns: 1,
      createdAt,
      updatedAt: createdAt,
      result: `ok ${id}`,
      errorReason: null,
      execution: {
        version: 1,
        baseSessionKey: buildAutomationSessionKey('main', 'auto_1'),
        runtimeKey: buildAutomationSessionKey('main', 'auto_1'),
        origin: { kind: 'automation', automationId: 'auto_1', triggerId: `alog_${id}`, source: 'schedule' },
      },
    },
    origin: { kind: 'automation', automationId: 'auto_1', triggerId: `alog_${id}`, source: 'schedule' },
    messages: [],
    blocks: [],
    tools: [],
    questions: [],
    pendingApproval: null,
    pendingQuestion: null,
    lastEventSeq: 1,
  }
}

describe('Web automation session badge, schedule helpers, and anchored paging state', () => {
  it('identifies automation sessions and renders the "自动化" sidebar badge without external channel flag', () => {
    const autoKey = buildAutomationSessionKey('main', 'auto_weekly')
    const localKey = buildKeikoSessionKey('main', 'local_1')

    expect(getSessionSource(autoKey)).toEqual({
      channel: 'automation',
      isExternal: false,
      isAutomation: true,
    })
    expect(getSessionSource(localKey)).toEqual({
      channel: 'keiko',
      isExternal: false,
      isAutomation: false,
    })

    const autoSession = { sessionKey: autoKey, channel: 'automation' } as Pick<Session, 'sessionKey' | 'channel'>
    const localSession = { sessionKey: localKey, channel: null } as Pick<Session, 'sessionKey' | 'channel'>
    expect(getSessionChannelLabel(autoSession)).toBe('自动化')
    expect(getSessionChannelLabel(localSession)).toBeNull()
  })

  it('round-trips schedule presets (once, interval, hourly, daily, weekly, custom_cron) cleanly', () => {
    const base = createDefaultScheduleFormState()

    expect(formStateToScheduleInput({ ...base, preset: 'once', runAtLocal: '2026-08-01T10:30' })).toEqual({
      kind: 'once',
      dateTime: '2026-08-01T10:30',
    })
    expect(formStateToScheduleInput({ ...base, preset: 'interval', intervalEvery: 45, intervalUnit: 'minute' })).toEqual({
      kind: 'interval',
      every: 45,
      unit: 'minute',
    })
    expect(formStateToScheduleInput({ ...base, preset: 'hourly', hourlyMinute: 15 })).toEqual({
      kind: 'cron',
      expression: '15 * * * *',
    })
    expect(formStateToScheduleInput({ ...base, preset: 'daily', timeOfDay: '09:05' })).toEqual({
      kind: 'cron',
      expression: '5 9 * * *',
    })
    expect(formStateToScheduleInput({ ...base, preset: 'weekly', weekdays: [5, 1], timeOfDay: '16:05' })).toEqual({
      kind: 'cron',
      expression: '5 16 * * 1,5',
    })
    expect(formStateToScheduleInput({ ...base, preset: 'custom_cron', customCron: '*/10 9-18 * * 1-5' })).toEqual({
      kind: 'cron',
      expression: '*/10 9-18 * * 1-5',
    })

    const parsedWeekly = scheduleConfigToFormState('cron', { expression: '5 16 * * 1,5' }, 'Asia/Shanghai')
    expect(parsedWeekly.preset).toBe('weekly')
    expect(parsedWeekly.weekdays).toEqual([1, 5])
    expect(parsedWeekly.timeOfDay).toBe('16:05')

    expect(formatAutomationScheduleSummary('interval', { every: 1, unit: 'minute' }, 'Asia/Shanghai')).toBe('每分钟')
    expect(formatAutomationScheduleSummary('cron', { expression: '5 16 * * 5' }, 'Asia/Shanghai')).toBe('每周五 16:05')
  })

  it('tracks anchored historical windows, bidirectional cursors, and jump-back-to-latest in runSlice', () => {
    appStore.setState({ currentSessionId: 'sess_auto_1' })
    appStore.getState().resetRunState()

    const anchoredSnapshot: ConversationSnapshotResponse = {
      sessionId: 'sess_auto_1',
      mode: 'normal',
      runs: [makeRunView('run_10', '2026-01-01T00:10:00.000Z'), makeRunView('run_11', '2026-01-01T00:11:00.000Z')],
      activeRunId: null,
      latestRecordId: '100',
      nextCursor: 'older_cur',
      prevCursor: 'newer_cur',
      isLatestPage: false,
      contextUsage: null,
      performance: null,
      capabilities: { canStartRun: false, isAutomation: true, automationId: 'auto_1' },
    }
    appStore.getState().applyConversationSnapshot(anchoredSnapshot, [], 'replace')
    expect(appStore.getState().conversationIsLatestPage).toBe(false)
    expect(appStore.getState().conversationCursor).toBe('older_cur')
    expect(appStore.getState().conversationPrevCursor).toBe('newer_cur')
    expect(appStore.getState().conversationRuns.map((r) => r.run.id)).toEqual(['run_10', 'run_11'])

    // 向更新方向翻页（append）到达最新页
    appStore.getState().applyConversationSnapshot({
      ...anchoredSnapshot,
      runs: [makeRunView('run_12', '2026-01-01T00:12:00.000Z')],
      nextCursor: 'ignored_on_append',
      prevCursor: null,
      isLatestPage: true,
    }, [], 'append')
    expect(appStore.getState().conversationIsLatestPage).toBe(true)
    expect(appStore.getState().conversationPrevCursor).toBeNull()
    expect(appStore.getState().conversationCursor).toBe('older_cur')
    expect(appStore.getState().conversationRuns.map((r) => r.run.id)).toEqual(['run_10', 'run_11', 'run_12'])

    appStore.getState().resetRunState()
  })
})
