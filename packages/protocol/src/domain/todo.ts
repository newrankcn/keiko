/** 模型用于提交完整任务规划的内置工具名。 */
export const TODO_WRITE_TOOL_NAME = 'todowrite'

export const TODO_STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'] as const
export const TODO_CONTENT_MAX_LENGTH = 150

/** 按实施流程排列的规划步骤；每次更新保留完整顺序，最多一步正在进行。 */
export interface TodoItem {
  content: string
  status: (typeof TODO_STATUSES)[number]
}

/**
 * 校验并规范化完整任务列表，供工具执行与成功调用的页面投影共用。
 * 按输入顺序返回步骤，描述按 Unicode 码点截断，截断后仍须唯一；非法输入抛出 TOOL_ARGUMENT_INVALID。
 */
export function parseTodoWriteInput(input: unknown): TodoItem[] {
  if (!isRecord(input) || !Array.isArray(input.todos)) throw invalidTodo('todos 必须是数组。')
  const contents = new Set<string>()
  let inProgress = false
  return input.todos.map((item: unknown, index: number): TodoItem => {
    if (!isRecord(item) || typeof item.content !== 'string' || !item.content.trim()) {
      throw invalidTodo(`todos[${index}].content 必须是非空字符串。`)
    }
    if (!isOneOf(item.status, TODO_STATUSES)) throw invalidTodo(`todos[${index}].status 无效。`)
    const content = Array.from(item.content.trim()).slice(0, TODO_CONTENT_MAX_LENGTH).join('')
    if (contents.has(content)) throw invalidTodo(`todos[${index}].content 不能与其他任务重复。`)
    contents.add(content)
    if (item.status === 'in_progress') {
      if (inProgress) throw invalidTodo('只能有一条 in_progress 任务。')
      inProgress = true
    }
    return { content, status: item.status }
  })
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
