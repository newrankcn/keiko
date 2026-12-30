import { describe, expect, it } from 'vitest'
import {
  assertAutomationDescription,
  assertRunExecutionSessionBinding,
  assertRunExecutionSnapshot,
  buildAutomationSessionKey,
  buildKeikoSessionKey,
  canManualRunAutomation,
  normalizeAutomationTitle,
  parseSessionKey,
  type Automation,
  type RunExecutionSnapshot,
  type Session,
} from '../src/domain/index.js'
import {
  GATEWAY_ERROR_CODES,
  GATEWAY_HTTP_ERRORS,
  getGatewayHttpError,
  getGatewayHttpErrorName,
} from '../src/gateway/index.js'

describe('Automation protocol contracts', () => {
  it('builds and parses canonical 6-segment automation SessionKeys for reuse and isolated modes', () => {
    const reuseKey = buildAutomationSessionKey('Main', 'auto_abc123')
    expect(reuseKey).toBe('agent:main:keiko:automation:automation:auto_abc123')
    expect(parseSessionKey(reuseKey)).toEqual({
      kind: 'automation',
      agentId: 'main',
      routeId: 'auto_abc123',
    })

    const isolatedKey = buildAutomationSessionKey('ops', 'alog_xyz789')
    expect(isolatedKey).toBe('agent:ops:keiko:automation:automation:alog_xyz789')
    expect(parseSessionKey(isolatedKey).kind).toBe('automation')
  })

  it('validates automation RunExecutionSnapshot and enforces strict session binding', () => {
    const automationKey = buildAutomationSessionKey('main', 'auto_1')
    const localKey = buildKeikoSessionKey('main', 'local_1')

    const snapshot: RunExecutionSnapshot = {
      version: 1,
      baseSessionKey: automationKey,
      runtimeKey: automationKey,
      origin: {
        kind: 'automation',
        automationId: 'auto_1',
        triggerId: 'alog_1',
        source: 'schedule',
      },
    }
    expect(() => assertRunExecutionSnapshot(snapshot)).not.toThrow()

    const autoSession = { id: 's1', sessionKey: automationKey, agentId: 'main' } as Session
    const localSession = { id: 's2', sessionKey: localKey, agentId: 'main' } as Session

    expect(() => assertRunExecutionSessionBinding(snapshot, autoSession)).not.toThrow()
    // 禁止伪造自动化来源落到普通本地会话
    expect(() => assertRunExecutionSessionBinding(snapshot, localSession)).toThrow()

    // 结构允许人工续聊绑定同一自动化键；只有宿主才能根据日志、回执和操作者授权受理。
    const localSnapshot: RunExecutionSnapshot = {
      version: 1,
      baseSessionKey: automationKey,
      runtimeKey: automationKey,
      origin: { kind: 'local' },
    }
    expect(() => assertRunExecutionSessionBinding(localSnapshot, autoSession)).not.toThrow()
    expect(() => assertRunExecutionSessionBinding(localSnapshot, localSession)).toThrow()
    expect(() => assertRunExecutionSessionBinding({ ...localSnapshot, runtimeKey: localKey }, autoSession)).toThrow()
  })

  it('validates title/description helpers and manual run eligibility rules', () => {
    expect(normalizeAutomationTitle('  每日   巡检  ')).toBe('每日 巡检')
    expect(normalizeAutomationTitle('   ')).toBeNull()
    expect(assertAutomationDescription('  检查提交  ')).toBe('检查提交')
    expect(() => assertAutomationDescription('   ')).toThrow()

    const base: Automation = {
      id: 'auto_1',
      title: 'T',
      description: 'D',
      agentId: 'main',
      projectId: null,
      sessionMode: 'reuse',
      scheduleKind: 'cron',
      scheduleConfig: { expression: '0 9 * * *' },
      timeZone: 'Asia/Shanghai',
      status: 'paused',
      statusReason: 'MANUAL_PAUSE',
      statusMessage: null,
      sessionId: null,
      nextRunAt: null,
      createdBy: 'usr_1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      revision: '1',
    }

    expect(canManualRunAutomation({ ...base, status: 'enabled', statusReason: null })).toBe(true)
    expect(canManualRunAutomation({ ...base, status: 'paused', statusReason: 'MANUAL_PAUSE' })).toBe(true)
    expect(canManualRunAutomation({ ...base, status: 'completed', statusReason: 'ONE_SHOT_COMPLETED' })).toBe(true)
    expect(canManualRunAutomation({ ...base, status: 'archived', statusReason: null })).toBe(false)
    expect(canManualRunAutomation({ ...base, status: 'paused', statusReason: 'TOOL_OUTCOME_UNKNOWN' })).toBe(false)
    expect(canManualRunAutomation({ ...base, status: 'paused', statusReason: 'AUTH_REVOKED' })).toBe(false)
    expect(canManualRunAutomation({ ...base, status: 'paused', statusReason: 'SESSION_DELETED' })).toBe(false)
    expect(canManualRunAutomation({ ...base, status: 'paused', statusReason: 'BACKUP_RESTORED' })).toBe(false)
  })

  it('registers unique automation error codes 52701–52715', () => {
    const names = [
      'AUTOMATION_NOT_FOUND',
      'AUTOMATION_LOG_NOT_FOUND',
      'AUTOMATION_SCHEDULE_INVALID',
      'AUTOMATION_TIMEZONE_INVALID',
      'AUTOMATION_ONE_SHOT_IN_PAST',
      'AUTOMATION_DST_NONEXISTENT',
      'AUTOMATION_STATE_CONFLICT',
      'AUTOMATION_BUSY',
      'AUTOMATION_TARGET_LOCKED',
      'AUTOMATION_SESSION_UNAVAILABLE',
      'AUTOMATION_FORBIDDEN',
      'AUTOMATION_REAL_USER_REQUIRED',
      'AUTOMATION_OPTIMIZE_BUSY',
      'AUTOMATION_OPTIMIZE_TIMEOUT',
      'AUTOMATION_HIGH_FREQUENCY_CONFIRMATION_REQUIRED',
    ] as const
    const seen = new Set<number>()
    for (const name of names) {
      expect(GATEWAY_ERROR_CODES[name]).toBe(name)
      const def = getGatewayHttpError(name)
      expect(def.code).toBeGreaterThanOrEqual(52701)
      expect(def.code).toBeLessThanOrEqual(52715)
      expect(seen.has(def.code)).toBe(false)
      seen.add(def.code)
      expect(getGatewayHttpErrorName(def.code)).toBe(name)
      expect(GATEWAY_HTTP_ERRORS[name]).toEqual(def)
    }
  })
})
