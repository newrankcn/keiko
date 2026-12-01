/** 模型用于提交会话任务组的内置工具名。 */
export const TODO_WRITE_TOOL_NAME = 'todowrite'

/** 模型用于读取当前会话任务组列表或详情的内置工具名。 */
export const TODO_READ_TOOL_NAME = 'todoread'

/** 会话任务组工具全集。 */
export const TASK_GROUP_TOOL_NAMES = [TODO_WRITE_TOOL_NAME, TODO_READ_TOOL_NAME] as const

/** 任务组工具契约版本；与旧无状态 todo-v2 隔离，恢复时按调用记录固定版本核验。 */
export const TASK_GROUP_TOOL_VERSION = 'task-group-v1'

/** 内部任务组状态快照记录类型（写入 run_events，seq 为 null，不进入 SSE）。 */
export const TASK_GROUP_STATE_RECORD_TYPE = 'session.task_group.state'

export const TODO_STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'] as const
export const TASK_GROUP_STATUSES = ['active', 'paused', 'completed', 'cancelled'] as const
export const TASK_GROUP_CHANGE_REASONS = ['write', 'switched', 'run_ended', 'stopped', 'failed', 'restarted'] as const
export const TODO_CONTENT_MAX_LENGTH = 150
export const TASK_GROUP_TITLE_MAX_LENGTH = 150
export const TASK_GROUP_PAGE_SIZE = 20

export type TodoStatus = (typeof TODO_STATUSES)[number]
export type TaskGroupStatus = (typeof TASK_GROUP_STATUSES)[number]
export type TaskGroupChangeReason = (typeof TASK_GROUP_CHANGE_REASONS)[number]

/** 按实施流程排列的规划步骤；每次更新保留完整顺序，最多一步正在进行。 */
export interface TodoItem {
  content: string
  status: TodoStatus
}

/** 会话级持久化任务组；跨消息与跨 Run 追踪同一目标，标题在创建时固定。 */
export interface SessionTaskGroup {
  groupId: string
  sessionId: string
  title: string
  status: TaskGroupStatus
  todos: readonly TodoItem[]
  lastRunId: string | null
  /** 后端内部单调递增版本号，用于变更追踪与审计，不由模型在入参中传入。 */
  revision: number
  createdAt: string
  updatedAt: string
}

/** 分页列表返回的任务组摘要，不含步骤正文。 */
export type SessionTaskGroupSummary = Omit<SessionTaskGroup, 'todos'>

/** 任务组有界分页结果；游标绑定会话与任务变更水位。 */
export interface SessionTaskGroupPage {
  sessionId: string
  taskGroups: readonly SessionTaskGroupSummary[]
  nextCursor: string | null
}

/**
 * 任务组写入入参。
 * 新建时 groupId 为 null 且 title 必填；更新时提供 groupId，title 传 null 并沿用创建时标题。
 */
export interface WriteTaskGroupInput {
  groupId: string | null
  title: string | null
  status: TaskGroupStatus
  todos: readonly TodoItem[]
}

/** 任务组读取入参；groupId 与 cursor 不能同时非空。 */
export interface ReadTaskGroupInput {
  groupId: string | null
  cursor: string | null
}

/** 写入 run_events 的不可变任务组状态事实，用于 edit 重开精确重建投影与水位追踪。 */
export interface TaskGroupStateRecord {
  version: 1
  reason: TaskGroupChangeReason
  group: Omit<SessionTaskGroup, 'sessionId'>
}

const TASK_GROUP_ID_PATTERN = /^tg_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/

/** 校验任务组业务 ID 格式。 */
export function isTaskGroupId(value: unknown): value is string {
  return typeof value === 'string' && TASK_GROUP_ID_PATTERN.test(value)
}

/**
 * 校验并规范化步骤列表；按输入顺序返回，描述按 Unicode 码点截断，截断后仍须唯一。
 * @throws TOOL_ARGUMENT_INVALID
 */
export function parseTodoItems(rawTodos: unknown, options: { allowEmpty?: boolean } = {}): TodoItem[] {
  if (!Array.isArray(rawTodos)) throw invalidTodo('todos 必须是数组。')
  if (!options.allowEmpty && rawTodos.length === 0) throw invalidTodo('todos 至少包含一条步骤。')
  const contents = new Set<string>()
  let inProgress = false
  return rawTodos.map((item: unknown, index: number): TodoItem => {
    if (!isRecord(item) || typeof item.content !== 'string' || !item.content.trim()) {
      throw invalidTodo(`todos[${index}].content 必须是非空字符串。`)
    }
    if (!isOneOf(item.status, TODO_STATUSES)) throw invalidTodo(`todos[${index}].status 无效。`)
    const content = truncateUnicode(item.content.trim(), TODO_CONTENT_MAX_LENGTH)
    if (contents.has(content)) throw invalidTodo(`todos[${index}].content 不能与其他任务重复。`)
    contents.add(content)
    if (item.status === 'in_progress') {
      if (inProgress) throw invalidTodo('只能有一条 in_progress 任务。')
      inProgress = true
    }
    return { content, status: item.status }
  })
}

/**
 * 校验并规范化任务组写入入参。
 * 新建时 groupId 为 null 且 title 必须为非空字符串；更新时 groupId 须合法且 title 必须为 null（创建后标题固定不变）。
 * @throws TOOL_ARGUMENT_INVALID
 */
export function parseWriteTaskGroupInput(input: unknown): WriteTaskGroupInput {
  if (!isRecord(input)) throw invalidTodo('任务组写入参数必须是对象。')
  const { groupId, title, status, todos } = input
  if (groupId !== null && !isTaskGroupId(groupId)) {
    throw invalidTodo('groupId 必须为 null 或有效的任务组 ID。')
  }
  let normalizedTitle: string | null
  if (groupId === null) {
    if (typeof title !== 'string' || !title.trim()) {
      throw invalidTodo('新建任务组时 title 必须是非空字符串。')
    }
    normalizedTitle = truncateUnicode(title.trim(), TASK_GROUP_TITLE_MAX_LENGTH)
  } else {
    if (title !== null) {
      throw invalidTodo('更新已有任务组时 title 必须为 null，任务组标题在创建后不可修改。')
    }
    normalizedTitle = null
  }
  if (!isOneOf(status, TASK_GROUP_STATUSES)) {
    throw invalidTodo('status 必须是 active、paused、completed 或 cancelled。')
  }
  const parsedTodos = parseTodoItems(todos, { allowEmpty: false })
  if (
    status === 'completed' &&
    parsedTodos.some((todo) => todo.status === 'pending' || todo.status === 'in_progress')
  ) {
    throw invalidTodo('存在未完成步骤时不能将任务组标记为 completed。')
  }
  return {
    groupId,
    title: normalizedTitle,
    status,
    todos: parsedTodos,
  }
}

/**
 * 校验任务组读取入参；读取指定 groupId 时 cursor 必须为 null。
 * @throws TOOL_ARGUMENT_INVALID
 */
export function parseReadTaskGroupInput(input: unknown): ReadTaskGroupInput {
  if (!isRecord(input)) throw invalidTodo('任务组读取参数必须是对象。')
  const { groupId, cursor } = input
  if (groupId !== null && !isTaskGroupId(groupId)) {
    throw invalidTodo('groupId 必须为 null 或有效的任务组 ID。')
  }
  if (cursor !== null && (typeof cursor !== 'string' || !cursor.trim() || cursor.length > 2048)) {
    throw invalidTodo('cursor 必须为 null 或有效的分页游标字符串。')
  }
  if (groupId !== null && cursor !== null) {
    throw invalidTodo('读取指定任务组时不能同时传入 cursor。')
  }
  return { groupId, cursor: cursor === null ? null : cursor.trim() }
}

/**
 * 校验持久化在 run_events 中的任务组状态快照记录。
 * @throws STORAGE_CONSISTENCY_ERROR
 */
export function parseTaskGroupStateRecord(input: unknown): TaskGroupStateRecord {
  const fail = (detail: string): never => {
    throw Object.assign(new Error(`Invalid task group state record: ${detail}`), {
      code: 'STORAGE_CONSISTENCY_ERROR',
    })
  }
  if (!isRecord(input) || input.version !== 1) throw fail('version')
  if (!isOneOf(input.reason, TASK_GROUP_CHANGE_REASONS)) throw fail('reason')
  const group = input.group
  if (!isRecord(group)) throw fail('group')
  if (!isTaskGroupId(group.groupId)) throw fail('group.groupId')
  if (typeof group.title !== 'string' || !group.title.trim() || Array.from(group.title).length > TASK_GROUP_TITLE_MAX_LENGTH) {
    throw fail('group.title')
  }
  if (!isOneOf(group.status, TASK_GROUP_STATUSES)) throw fail('group.status')
  if (group.lastRunId !== null && (typeof group.lastRunId !== 'string' || !group.lastRunId)) throw fail('group.lastRunId')
  if (typeof group.revision !== 'number' || !Number.isSafeInteger(group.revision) || group.revision <= 0) {
    throw fail('group.revision')
  }
  if (typeof group.createdAt !== 'string' || !Number.isFinite(Date.parse(group.createdAt))) throw fail('group.createdAt')
  if (typeof group.updatedAt !== 'string' || !Number.isFinite(Date.parse(group.updatedAt))) throw fail('group.updatedAt')
  let todos: TodoItem[]
  try {
    todos = parseTodoItems(group.todos, { allowEmpty: false })
  } catch {
    throw fail('group.todos')
  }
  return {
    version: 1,
    reason: input.reason,
    group: {
      groupId: group.groupId,
      title: group.title,
      status: group.status,
      todos,
      lastRunId: group.lastRunId,
      revision: group.revision,
      createdAt: group.createdAt,
      updatedAt: group.updatedAt,
    },
  }
}

/** 兼容旧调用的纯数组校验入口。 */
export function parseTodoWriteInput(input: unknown): TodoItem[] {
  if (!isRecord(input)) throw invalidTodo('todos 必须是数组。')
  return parseTodoItems(input.todos, { allowEmpty: true })
}

function truncateUnicode(text: string, maxLength: number): string {
  return Array.from(text).slice(0, maxLength).join('')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isOneOf<const Values extends readonly string[]>(value: unknown, values: Values): value is Values[number] {
  return typeof value === 'string' && values.some((candidate) => candidate === value)
}

function invalidTodo(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'TOOL_ARGUMENT_INVALID' })
}
