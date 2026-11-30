import { parseTodoWriteInput, TODO_WRITE_TOOL_NAME } from '@keiko/protocol/domain'
import type { Run, TodoItem } from '@keiko/protocol/domain'
import type { ConversationRunView } from '@keiko/protocol/gateway'

/**
 * 从最新任务读取最后一次成功提交的规划，空列表也会覆盖旧规划。
 * SSE 成功确认与历史快照共用确定性的参数规范化，不提前展示未执行或失败的更新。
 */
export function latestConversationTodos(runs: readonly ConversationRunView[]): { run: Run; todos: readonly TodoItem[] } | null {
  const latest = runs.at(-1)
  if (!latest) return null
  const view = latest
  // 展示工具数组可能先排列顶层再补入子调用；完成事件序号才是更新顺序。
  const updates = view.tools.filter((tool) => tool.name === TODO_WRITE_TOOL_NAME &&
    tool.status === 'succeeded' && tool.result?.status !== 'failed')
    .sort((a, b) => a.finishedEventSeq !== undefined && b.finishedEventSeq !== undefined
      ? b.finishedEventSeq - a.finishedEventSeq : b.updatedAt.localeCompare(a.updatedAt))
  for (const tool of updates) {
    try {
      return { run: latest.run, todos: parseTodoWriteInput(tool.arguments) }
    } catch { /* 损坏或不兼容的历史参数不能成为页面规划。 */ }
  }
  return null
}
