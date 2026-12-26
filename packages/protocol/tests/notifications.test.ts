import { describe, expect, it } from 'vitest'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  compactNotificationText,
  formatNotificationMessage,
  isNotificationEventEnabled,
  normalizeNotificationPreferences,
} from '../src/gateway/notifications.js'

describe('notifications gateway contracts', () => {
  it('normalizes partial and invalid notification preferences safely', () => {
    const merged = normalizeNotificationPreferences({
      soundEnabled: false,
      triggerPolicy: 'background_only',
      events: { runCompleted: false },
    })
    expect(merged).toEqual({
      enabled: true,
      triggerPolicy: 'background_only',
      soundEnabled: false,
      showPreview: true,
      events: {
        approvalRequested: true,
        questionRequested: true,
        runCompleted: false,
        runFailed: true,
        runInterrupted: true,
      },
    })

    const fallback = normalizeNotificationPreferences({
      enabled: 'yes' as unknown as boolean,
      triggerPolicy: 'invalid' as 'always',
      events: { approvalRequested: 1 as unknown as boolean },
    }, DEFAULT_NOTIFICATION_PREFERENCES)
    expect(fallback).toEqual(DEFAULT_NOTIFICATION_PREFERENCES)
  })

  it('respects master switch and per-event toggles', () => {
    const muted = normalizeNotificationPreferences({ enabled: false })
    expect(isNotificationEventEnabled(muted, 'approval_requested')).toBe(false)
    expect(isNotificationEventEnabled(muted, 'run_completed')).toBe(false)

    const partial = normalizeNotificationPreferences({
      events: { runCompleted: false, runFailed: true },
    })
    expect(isNotificationEventEnabled(partial, 'run_completed')).toBe(false)
    expect(isNotificationEventEnabled(partial, 'run_failed')).toBe(true)
    expect(isNotificationEventEnabled(partial, 'question_requested')).toBe(true)
  })

  it('formats notification copy with preview and privacy masking', () => {
    const approval = formatNotificationMessage({
      id: 'approval:a1',
      kind: 'approval_requested',
      sessionId: 's1',
      agentId: 'main',
      runId: 'r1',
      sessionTitle: '重构认证模块',
      timestamp: '2026-01-01T00:00:00.000Z',
      toolName: 'bash',
      summary: 'pnpm test',
      approvalId: 'a1',
    })
    expect(approval).toEqual({
      title: '需要审批 · 重构认证模块',
      body: '工具 bash：pnpm test',
      urgency: 'critical',
    })

    const maskedApproval = formatNotificationMessage({
      id: 'approval:a1',
      kind: 'approval_requested',
      sessionId: 's1',
      agentId: 'main',
      runId: 'r1',
      sessionTitle: '重构认证模块',
      timestamp: '2026-01-01T00:00:00.000Z',
      toolName: 'bash',
      summary: 'pnpm test',
    }, { showPreview: false })
    expect(maskedApproval.body).toBe('有工具调用等待你的确认')

    const multiQuestion = formatNotificationMessage({
      id: 'question:q1',
      kind: 'question_requested',
      sessionId: 's1',
      agentId: 'main',
      runId: 'r1',
      sessionTitle: null,
      timestamp: '2026-01-01T00:00:00.000Z',
      summary: '是否迁移旧数据？',
      questionCount: 3,
    })
    expect(multiQuestion.title).toBe('等待回答 · 未命名会话')
    expect(multiQuestion.body).toBe('是否迁移旧数据？（共 3 题）')
    expect(multiQuestion.urgency).toBe('critical')

    const failed = formatNotificationMessage({
      id: 'failed:r1:9',
      kind: 'run_failed',
      sessionId: 's1',
      agentId: 'main',
      runId: 'r1',
      sessionTitle: '构建流水线',
      timestamp: '2026-01-01T00:00:00.000Z',
      errorReason: 'MODEL_TIMEOUT',
    })
    expect(failed.body).toBe('模型请求超时')
    expect(failed.urgency).toBe('normal')

    const interrupted = formatNotificationMessage({
      id: 'interrupted:r1:10',
      kind: 'run_interrupted',
      sessionId: 's1',
      agentId: 'main',
      runId: 'r1',
      sessionTitle: '部署任务',
      timestamp: '2026-01-01T00:00:00.000Z',
    }, { showPreview: false })
    expect(interrupted.urgency).toBe('critical')
    expect(interrupted.body).toBe('任务执行已中断，点击确认是否恢复')
  })

  it('truncates text safely without splitting surrogate pairs', () => {
    expect(compactNotificationText('  第一行\n\t第二行  ', 20)).toBe('第一行 第二行')
    expect(compactNotificationText('🎉🚀🔥✨💡', 4)).toBe('🎉🚀🔥…')
  })
})
