import { describe, expect, it, vi } from 'vitest'
import type { SessionStore, SessionTaskGroup } from '@keiko/protocol'
import { buildTaskContextInstructions, createTaskContextExtension } from '../src/task-context-extension.js'
import { createTaskGroupTools, getTaskGroupToolPromptMeta } from '../src/todo-write-tool.js'

const GROUP_ID = 'tg_12345678-1234-4234-8234-123456789abc'

function makeGroup(overrides: Partial<SessionTaskGroup> = {}): SessionTaskGroup {
  return {
    groupId: GROUP_ID,
    sessionId: 'sess_1',
    title: '实现资源网关',
    status: 'active',
    todos: [
      { content: 'Phase 1 Setup', status: 'completed' },
      { content: 'Phase 2 Core', status: 'in_progress' },
    ],
    lastRunId: 'run_1',
    revision: 2,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:05:00.000Z',
    ...overrides,
  }
}

describe('@keiko/pi-runtime session task group tools & context extension', () => {
  it('injects currentTaskGroup at the end of messages without mutating leading system prompt', async () => {
    const group = makeGroup()
    const store = {
      getCurrentTaskGroup: vi.fn(async () => group),
    } as unknown as SessionStore

    let handler: ((event: { messages: unknown[] }) => Promise<{ messages: unknown[] }>) | undefined
    const factory = createTaskContextExtension(store, 'sess_1', 'run_1')
    factory({
      on(eventName: string, fn: (event: { messages: unknown[] }) => Promise<{ messages: unknown[] }>) {
        if (eventName === 'context_with_system') handler = fn
      },
    } as never)

    expect(handler).toBeDefined()
    const leadingSystem = { role: 'system', content: 'main-system-prompt', timestamp: 0 }
    const userMessage = { role: 'user', content: 'continue', timestamp: 1 }
    const result = await handler!({ messages: [leadingSystem, userMessage] })

    expect(result.messages).toHaveLength(3)
    expect(result.messages[0]).toBe(leadingSystem)
    expect(result.messages[1]).toBe(userMessage)
    const injected = result.messages[2] as { role: string; sections: { keiko_tasks: string } }
    expect(injected.role).toBe('system')
    expect(injected.sections.keiko_tasks).toContain(GROUP_ID)
    expect(injected.sections.keiko_tasks).toContain('Phase 2 Core')
    expect(injected.sections.keiko_tasks).toContain('title=null')
  })

  it('tailors instructions for paused and empty task group states', () => {
    const pausedText = buildTaskContextInstructions(makeGroup({ status: 'paused', lastRunId: 'run_old' }), 'run_new')
    expect(pausedText).toContain('Do NOT resume it automatically')
    expect(pausedText).toContain(GROUP_ID)

    const emptyText = buildTaskContextInstructions(null, 'run_new')
    expect(emptyText).toContain('No active or paused task group exists')
  })

  it('reads task groups via todoread and validates todowrite inputs', async () => {
    const group = makeGroup()
    const store = {
      listTaskGroups: vi.fn(async () => ({ sessionId: 'sess_1', taskGroups: [], nextCursor: null })),
      getTaskGroup: vi.fn(async (_sid: string, gid: string) => gid === GROUP_ID ? group : null),
    } as unknown as SessionStore

    const [todowrite, todoread] = createTaskGroupTools(store)
    expect(getTaskGroupToolPromptMeta(todowrite!.definition.name)?.promptSnippet).toBeTruthy()
    expect(getTaskGroupToolPromptMeta(todoread!.definition.name)?.promptSnippet).toBeTruthy()

    const context = {
      sessionId: 'sess_1',
      runId: 'run_1',
      toolCallId: 'call_1',
      signal: new AbortController().signal,
      deadline: new Date(Date.now() + 10_000).toISOString(),
      maxOutputBytes: 65536,
    }
    const listResult = await todoread!.execute({ groupId: null, cursor: null }, context)
    expect(listResult.status).toBe('succeeded')
    expect(JSON.parse(listResult.output)).toEqual({ sessionId: 'sess_1', taskGroups: [], nextCursor: null })

    const detailResult = await todoread!.execute({ groupId: GROUP_ID, cursor: null }, context)
    expect(JSON.parse(detailResult.output).taskGroup.title).toBe('实现资源网关')

    await expect(todoread!.execute({
      groupId: 'tg_00000000-0000-4000-8000-000000000000',
      cursor: null,
    }, context)).rejects.toMatchObject({ code: 'TASK_GROUP_NOT_FOUND' })
  })
})
