import { describe, expect, it } from 'vitest'
import {
  computeNextRunAt,
  isHighFrequencySchedule,
  normalizeAutomationScheduleInput,
  previewAutomationSchedule,
  resolveAutomationTimeZone,
} from '../src/infrastructure/automations/schedule-calculator.js'

describe('Automation schedule calculator', () => {
  it('supports once schedule, rejects past time on enable, and handles DST gap/ambiguity', () => {
    const nowMs = Date.parse('2026-03-08T05:00:00.000Z') // America/New_York 00:00 EST

    // 未来时间点（上海时区 2026-06-01 09:30 -> UTC 01:30）
    const ok = normalizeAutomationScheduleInput(
      { kind: 'once', dateTime: '2026-06-01T09:30' },
      'Asia/Shanghai',
      nowMs,
      true,
    )
    expect(ok.scheduleKind).toBe('once')
    expect(ok.scheduleConfig).toEqual({ runAt: '2026-06-01T01:30:00.000Z' })
    expect(computeNextRunAt(ok.scheduleKind, ok.scheduleConfig, 'Asia/Shanghai', nowMs)).toBe('2026-06-01T01:30:00.000Z')
    expect(ok.highFrequency).toBe(false)

    // 过去时间点在启用时拒绝
    expect(() => normalizeAutomationScheduleInput(
      { kind: 'once', dateTime: '2026-01-01T09:00' },
      'Asia/Shanghai',
      nowMs,
      true,
    )).toThrow()

    // 夏令时春季跳空不存在时刻（America/New_York 2026-03-08 02:30 不存在）
    expect(() => normalizeAutomationScheduleInput(
      { kind: 'once', dateTime: '2026-03-08T02:30' },
      'America/New_York',
      nowMs,
      true,
    )).toThrow()

    // 夏令时秋季重复时刻（America/New_York 2026-11-01 01:30 出现两次，取第一次 EDT = UTC 05:30）
    const fallBack = normalizeAutomationScheduleInput(
      { kind: 'once', dateTime: '2026-11-01T01:30' },
      'America/New_York',
      nowMs,
      true,
    )
    expect(fallBack.scheduleConfig).toEqual({ runAt: '2026-11-01T05:30:00.000Z' })
  })

  it('supports interval schedules including non-divisible minutes like every 45m and detects high frequency', () => {
    const baseMs = Date.parse('2026-04-01T10:00:15.000Z')

    const every1m = normalizeAutomationScheduleInput(
      { kind: 'interval', every: 1, unit: 'minute' },
      'Asia/Shanghai',
      baseMs,
      true,
    )
    expect(every1m.highFrequency).toBe(true)
    expect(computeNextRunAt(every1m.scheduleKind, every1m.scheduleConfig, 'Asia/Shanghai', baseMs)).toBe('2026-04-01T10:01:00.000Z')

    const every45m = normalizeAutomationScheduleInput(
      { kind: 'interval', every: 45, unit: 'minute' },
      'UTC',
      baseMs,
      true,
    )
    expect(every45m.highFrequency).toBe(false)
    // 10:00:15 后按 45 分钟步进，跨小时不对齐 60 分钟也能连续递增
    const preview = previewAutomationSchedule({ kind: 'interval', every: 45, unit: 'minute' }, 'UTC', baseMs, 3)
    expect(preview.nextRunTimes).toHaveLength(3)
    const diff1 = Date.parse(preview.nextRunTimes[1]!) - Date.parse(preview.nextRunTimes[0]!)
    const diff2 = Date.parse(preview.nextRunTimes[2]!) - Date.parse(preview.nextRunTimes[1]!)
    expect(diff1).toBe(45 * 60_000)
    expect(diff2).toBe(45 * 60_000)
  })

  it('parses standard 5-field cron, rejects 6-field seconds, and skips DST gap / picks first repeat', () => {
    const baseMs = Date.parse('2026-03-07T12:00:00.000Z')

    // 拒绝 6 段含秒 Cron 和非标准宏
    expect(() => normalizeAutomationScheduleInput({ kind: 'cron', expression: '0 0 9 * * *' }, 'UTC', baseMs, true)).toThrow()
    expect(() => normalizeAutomationScheduleInput({ kind: 'cron', expression: '@daily' }, 'UTC', baseMs, true)).toThrow()

    // 每分钟识别为高频
    expect(isHighFrequencySchedule('cron', { expression: '* * * * *' })).toBe(true)
    expect(isHighFrequencySchedule('cron', { expression: '*/4 * * * *' })).toBe(true)
    expect(isHighFrequencySchedule('cron', { expression: '*/5 * * * *' })).toBe(false)
    expect(isHighFrequencySchedule('cron', { expression: '0 9 * * 1-5' })).toBe(false)

    // America/New_York 每天 02:30：2026-03-08 缺失跳过，直接落到 2026-03-09 02:30 EDT (UTC 06:30)
    const afterSpring = computeNextRunAt(
      'cron',
      { expression: '30 2 * * *' },
      'America/New_York',
      Date.parse('2026-03-08T05:00:00.000Z'),
    )
    expect(afterSpring).toBe('2026-03-09T06:30:00.000Z')

    // America/New_York 每天 01:30：2026-11-01 重复时刻只取第一次 EDT (UTC 05:30)，下一次为次日 EST (UTC 06:30)
    const firstFall = computeNextRunAt(
      'cron',
      { expression: '30 1 * * *' },
      'America/New_York',
      Date.parse('2026-11-01T04:00:00.000Z'),
    )
    expect(firstFall).toBe('2026-11-01T05:30:00.000Z')
    const secondFall = computeNextRunAt(
      'cron',
      { expression: '30 1 * * *' },
      'America/New_York',
      Date.parse(firstFall!),
    )
    expect(secondFall).toBe('2026-11-02T06:30:00.000Z')
  })

  it('jumps over a 1-year offline gap in a single computation without minute-by-minute catch-up', () => {
    const start = performance.now()
    const nextAfterYear = computeNextRunAt(
      'cron',
      { expression: '* * * * *' },
      'Asia/Shanghai',
      Date.parse('2027-06-15T12:34:20.000Z'),
    )
    const elapsedMs = performance.now() - start
    expect(nextAfterYear).toBe('2027-06-15T12:35:00.000Z')
    expect(elapsedMs).toBeLessThan(100)
  })

  it('validates IANA timezones and falls back to UTC or host IANA timezone', () => {
    expect(resolveAutomationTimeZone('Asia/Shanghai', 'UTC')).toBe('Asia/Shanghai')
    expect(resolveAutomationTimeZone(undefined, 'UTC')).toBe('UTC')
    expect(() => resolveAutomationTimeZone('Invalid/Zone', 'UTC')).toThrow()
  })
})
