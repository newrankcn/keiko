import { describe, expect, it } from 'vitest'
import {
  GATEWAY_HTTP_ERRORS,
  TASK_GROUP_STATE_RECORD_TYPE,
  assertSessionRecord,
  isTaskGroupId,
  parseReadTaskGroupInput,
  parseTaskGroupStateRecord,
  parseWriteTaskGroupInput,
} from '../src/index.js'

const SAMPLE_GROUP_ID = 'tg_12345678-1234-4234-8234-123456789abc'

function captureCode(action: () => unknown): string | undefined {
  try {
    action()
    return undefined
  } catch (error) {
    return (error as { code?: string }).code
  }
}

describe('@keiko/protocol session task group contracts', () => {
  it('validates create and update payloads with immutable title semantics', () => {
    const created = parseWriteTaskGroupInput({
      groupId: null,
      title: '  实现资源网关 MVP  ',
      status: 'active',
      todos: [
        { content: 'Phase 1 Setup', status: 'completed' },
        { content: 'Phase 2 Core', status: 'in_progress' },
      ],
    })
    expect(created).toEqual({
      groupId: null,
      title: '实现资源网关 MVP',
      status: 'active',
      todos: [
        { content: 'Phase 1 Setup', status: 'completed' },
        { content: 'Phase 2 Core', status: 'in_progress' },
      ],
    })

    const updated = parseWriteTaskGroupInput({
      groupId: SAMPLE_GROUP_ID,
      title: null,
      status: 'paused',
      todos: [
        { content: 'Phase 1 Setup', status: 'completed' },
        { content: 'Phase 2 Core', status: 'pending' },
      ],
    })
    expect(updated.groupId).toBe(SAMPLE_GROUP_ID)
    expect(updated.title).toBeNull()

    // 创建缺少标题或更新试图改名均拒绝
    expect(captureCode(() => parseWriteTaskGroupInput({
      groupId: null,
      title: null,
      status: 'active',
      todos: [{ content: 'Step 1', status: 'pending' }],
    }))).toBe('TOOL_ARGUMENT_INVALID')

    expect(captureCode(() => parseWriteTaskGroupInput({
      groupId: SAMPLE_GROUP_ID,
      title: '新标题',
      status: 'active',
      todos: [{ content: 'Step 1', status: 'pending' }],
    }))).toBe('TOOL_ARGUMENT_INVALID')
  })

  it('enforces todo list constraints and Unicode truncation', () => {
    // 多个 in_progress 拒绝
    expect(captureCode(() => parseWriteTaskGroupInput({
      groupId: null,
      title: '测试',
      status: 'active',
      todos: [
        { content: 'A', status: 'in_progress' },
        { content: 'B', status: 'in_progress' },
      ],
    }))).toBe('TOOL_ARGUMENT_INVALID')

    // 未完成步骤不能标记组为 completed
    expect(captureCode(() => parseWriteTaskGroupInput({
      groupId: SAMPLE_GROUP_ID,
      title: null,
      status: 'completed',
      todos: [{ content: 'A', status: 'pending' }],
    }))).toBe('TOOL_ARGUMENT_INVALID')

    // 超出 150 码点截断，截断后重复拒绝
    const longPrefix = '🚀'.repeat(150)
    const truncated = parseWriteTaskGroupInput({
      groupId: null,
      title: `${longPrefix}extra`,
      status: 'active',
      todos: [{ content: `${longPrefix}tail`, status: 'pending' }],
    })
    expect(Array.from(truncated.title!).length).toBe(150)
    expect(Array.from(truncated.todos[0]!.content).length).toBe(150)

    expect(captureCode(() => parseWriteTaskGroupInput({
      groupId: null,
      title: '重复检测',
      status: 'active',
      todos: [
        { content: `${longPrefix}1`, status: 'pending' },
        { content: `${longPrefix}2`, status: 'pending' },
      ],
    }))).toBe('TOOL_ARGUMENT_INVALID')
  })

  it('validates read input, task group IDs, state records, and HTTP error codes', () => {
    expect(isTaskGroupId(SAMPLE_GROUP_ID)).toBe(true)
    expect(isTaskGroupId('invalid-id')).toBe(false)

    expect(parseReadTaskGroupInput({ groupId: null, cursor: null })).toEqual({ groupId: null, cursor: null })
    expect(parseReadTaskGroupInput({ groupId: SAMPLE_GROUP_ID, cursor: null })).toEqual({ groupId: SAMPLE_GROUP_ID, cursor: null })
    expect(captureCode(() => parseReadTaskGroupInput({ groupId: SAMPLE_GROUP_ID, cursor: 'abc' }))).toBe('TOOL_ARGUMENT_INVALID')

    const state = parseTaskGroupStateRecord({
      version: 1,
      reason: 'write',
      group: {
        groupId: SAMPLE_GROUP_ID,
        title: '核心目标',
        status: 'active',
        todos: [{ content: '第一步', status: 'in_progress' }],
        lastRunId: 'run_1',
        revision: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    })
    expect(() => assertSessionRecord({
      sessionId: 'sess_1',
      runId: 'run_1',
      seq: null,
      type: TASK_GROUP_STATE_RECORD_TYPE,
      timestamp: '2026-01-01T00:00:00.000Z',
      data: state,
    })).not.toThrow()

    expect(GATEWAY_HTTP_ERRORS.TASK_GROUP_NOT_FOUND.code).toBe(52201)
    expect(GATEWAY_HTTP_ERRORS.TASK_GROUP_CONFLICT.code).toBe(52202)
    expect(GATEWAY_HTTP_ERRORS.TASK_GROUP_CURSOR_INVALID.code).toBe(52203)
  })
})
