import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { TASK_GROUP_STATE_RECORD_TYPE } from '@keiko/protocol'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { SqliteTaskGroups } from '../src/infrastructure/database/sqlite-task-groups.js'

function createMigratedAgentDb(): Database.Database {
  const db = new Database(':memory:')
  migrateStorage(db, 'agent')
  db.pragma('foreign_keys = ON')
  db.prepare(`INSERT INTO sessions (id, session_key, agent_id, created_at) VALUES (?, ?, ?, ?)`)
    .run('sess_1', 'agent:main:keiko:desktop:local:test', 'main', '2026-01-01T00:00:00.000Z')
  db.prepare(`INSERT INTO runs (id, session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .run('run_1', 'sess_1', 'completed', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z')
  db.prepare(`INSERT INTO runs (id, session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .run('run_2', 'sess_1', 'running', '2026-01-01T00:10:00.000Z', '2026-01-01T00:10:00.000Z')
  return db
}

describe('SqliteTaskGroups storage & migration 0003', () => {
  const dbs: Database.Database[] = []

  afterEach(() => {
    while (dbs.length) dbs.pop()!.close()
  })

  it('creates, updates with immutable title, switches active, auto-completes, and rejects terminal edits', () => {
    const db = createMigratedAgentDb()
    dbs.push(db)
    const taskGroups = new SqliteTaskGroups(db)

    // 新建任务组 1
    const first = db.transaction(() => taskGroups.applyWrite({
      sessionId: 'sess_1',
      runId: 'run_1',
      input: {
        groupId: null,
        title: '目标一',
        status: 'active',
        todos: [
          { content: '步骤 1', status: 'in_progress' },
          { content: '步骤 2', status: 'pending' },
        ],
      },
      now: '2026-01-01T00:01:00.000Z',
    }))()
    expect(first.group.revision).toBe(1)
    expect(first.group.title).toBe('目标一')
    expect(taskGroups.current('sess_1')?.groupId).toBe(first.group.groupId)

    // 更新任务组 1，标题保持不变
    const updated = db.transaction(() => taskGroups.applyWrite({
      sessionId: 'sess_1',
      runId: 'run_1',
      input: {
        groupId: first.group.groupId,
        title: null,
        status: 'active',
        todos: [
          { content: '步骤 1', status: 'completed' },
          { content: '步骤 2', status: 'in_progress' },
        ],
      },
      now: '2026-01-01T00:02:00.000Z',
    }))()
    expect(updated.group.revision).toBe(2)
    expect(updated.group.title).toBe('目标一')

    // 新建第二个 active 组时同事务自动暂停第一个组
    const second = db.transaction(() => taskGroups.applyWrite({
      sessionId: 'sess_1',
      runId: 'run_2',
      input: {
        groupId: null,
        title: '目标二',
        status: 'active',
        todos: [{ content: 'A', status: 'in_progress' }],
      },
      now: '2026-01-01T00:11:00.000Z',
    }))()
    expect(second.switchedGroup?.groupId).toBe(first.group.groupId)
    expect(second.switchedGroup?.status).toBe('paused')
    expect(taskGroups.get('sess_1', first.group.groupId)?.status).toBe('paused')
    expect(taskGroups.current('sess_1')?.groupId).toBe(second.group.groupId)

    // 所有步骤完成后自动推导为 completed，随后拒绝继续修改
    const completed = db.transaction(() => taskGroups.applyWrite({
      sessionId: 'sess_1',
      runId: 'run_2',
      input: {
        groupId: second.group.groupId,
        title: null,
        status: 'active',
        todos: [{ content: 'A', status: 'completed' }],
      },
      now: '2026-01-01T00:12:00.000Z',
    }))()
    expect(completed.group.status).toBe('completed')
    // 当前无 active 组，自动回落到最近的 paused 组（目标一）
    expect(taskGroups.current('sess_1')?.groupId).toBe(first.group.groupId)

    expect(() => db.transaction(() => taskGroups.applyWrite({
      sessionId: 'sess_1',
      runId: 'run_2',
      input: {
        groupId: second.group.groupId,
        title: null,
        status: 'active',
        todos: [{ content: 'B', status: 'pending' }],
      },
      now: '2026-01-01T00:13:00.000Z',
    }))()).toThrow(/已结束的任务组/)
  })

  it('pauses active group only for owning run and rebuilds accurately on edit rollback', () => {
    const db = createMigratedAgentDb()
    dbs.push(db)
    const taskGroups = new SqliteTaskGroups(db)

    const g1 = db.transaction(() => taskGroups.applyWrite({
      sessionId: 'sess_1',
      runId: 'run_1',
      input: {
        groupId: null,
        title: '阶段目标',
        status: 'active',
        todos: [
          { content: 'Phase 1', status: 'completed' },
          { content: 'Phase 2', status: 'in_progress' },
        ],
      },
      now: '2026-01-01T00:01:00.000Z',
    }))()

    // 无关 Run 不暂停目标
    expect(db.transaction(() => taskGroups.pauseForRun({
      sessionId: 'sess_1',
      runId: 'run_2',
      reason: 'run_ended',
      now: '2026-01-01T00:02:00.000Z',
    }))()).toBeNull()

    // 所属 Run 结束自动暂停并保留中断步骤
    const paused = db.transaction(() => taskGroups.pauseForRun({
      sessionId: 'sess_1',
      runId: 'run_1',
      reason: 'run_ended',
      now: '2026-01-01T00:03:00.000Z',
    }))()
    expect(paused?.group.status).toBe('paused')
    expect(paused?.group.todos[1]?.status).toBe('in_progress')

    // run_2 接管并推进该组，随后模拟 edit 回滚 run_2
    db.transaction(() => taskGroups.applyWrite({
      sessionId: 'sess_1',
      runId: 'run_2',
      input: {
        groupId: g1.group.groupId,
        title: null,
        status: 'active',
        todos: [
          { content: 'Phase 1', status: 'completed' },
          { content: 'Phase 2', status: 'completed' },
        ],
      },
      now: '2026-01-01T00:12:00.000Z',
    }))()
    expect(taskGroups.get('sess_1', g1.group.groupId)?.status).toBe('completed')

    db.transaction(() => {
      db.prepare('DELETE FROM run_events WHERE session_id = ? AND run_id = ? AND type = ?')
        .run('sess_1', 'run_2', TASK_GROUP_STATE_RECORD_TYPE)
      taskGroups.rebuildForSession('sess_1')
    })()

    const restored = taskGroups.get('sess_1', g1.group.groupId)
    expect(restored?.status).toBe('paused')
    expect(restored?.todos[1]?.status).toBe('in_progress')
    expect(restored?.lastRunId).toBe('run_1')
  })

  it('paginates with watermark invalidation and cascades on session deletion', () => {
    const db = createMigratedAgentDb()
    dbs.push(db)
    const taskGroups = new SqliteTaskGroups(db)

    db.transaction(() => {
      for (let i = 1; i <= 21; i++) {
        taskGroups.applyWrite({
          sessionId: 'sess_1',
          runId: 'run_1',
          input: {
            groupId: null,
            title: `任务 ${i}`,
            status: 'paused',
            todos: [{ content: `步骤 ${i}`, status: 'pending' }],
          },
          now: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
        })
      }
    })()

    const page1 = taskGroups.page('sess_1')
    expect(page1.taskGroups).toHaveLength(20)
    expect(page1.nextCursor).toBeTruthy()
    expect(page1.taskGroups[0]?.title).toBe('任务 21')

    const page2 = taskGroups.page('sess_1', page1.nextCursor!)
    expect(page2.taskGroups).toHaveLength(1)
    expect(page2.taskGroups[0]?.title).toBe('任务 1')
    expect(page2.nextCursor).toBeNull()

    // 新写入后旧游标立即失效
    db.transaction(() => taskGroups.applyWrite({
      sessionId: 'sess_1',
      runId: 'run_1',
      input: {
        groupId: null,
        title: '任务 22',
        status: 'paused',
        todos: [{ content: '步骤 22', status: 'pending' }],
      },
      now: '2026-01-01T00:59:00.000Z',
    }))()

    expect(() => taskGroups.page('sess_1', page1.nextCursor!)).toThrow(/重新读取第一页/)

    // 会话级联删除自动清理 session_task_groups
    db.prepare('DELETE FROM sessions WHERE id = ?').run('sess_1')
    const count = (db.prepare('SELECT count(*) AS count FROM session_task_groups').get() as { count: number }).count
    expect(count).toBe(0)
  })
})
