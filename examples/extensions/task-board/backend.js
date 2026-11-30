import { randomUUID } from 'node:crypto'
import { openState } from './state.js'

/** 扩展自管任务文件；按清单 ID 注册处理器，不访问 Gateway 或驱动 Run。 */
export function activate(context) {
  if (context.runtime !== 'host') throw new Error('需要后台 Extension Host')
  const state = openState(context.dataDirectory, (task) => task && typeof task.id === 'string' && typeof task.title === 'string' && ['todo', 'doing', 'done'].includes(task.status) && Number.isSafeInteger(task.revision) && task.revision > 0)
  const list = async () => state.list()
  const update = async (input, call) => {
    call.signal.throwIfAborted()
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('参数无效')
    const { id, expectedRevision, status } = input
    if (typeof id !== 'string' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !['todo', 'doing', 'done'].includes(status)) {
      throw new Error('任务更新参数无效')
    }
    return state.update((tasks) => {
      const task = tasks.find((item) => item.id === id)
      if (!task) throw new Error('任务不存在')
      if (task.revision !== expectedRevision) throw new Error('任务已变化，请重新读取')
      task.status = status; task.revision++
      return task
    })
  }
  const handlers = {
    commands: {
      list,
      create: async (input, call) => {
        call.signal.throwIfAborted()
        const title = input && typeof input === 'object' && !Array.isArray(input) ? input.title : undefined
        if (typeof title !== 'string' || title.length < 1 || title.length > 200) throw new Error('任务标题需为 1-200 字文本')
        return state.update((tasks) => {
          if (tasks.length >= 200) throw new Error('示例最多保存 200 个任务')
          const task = { id: randomUUID(), title, status: 'todo', revision: 1 }
          tasks.push(task); return task
        })
      },
      update,
    },
  }
  for (const [id, handler] of Object.entries(handlers.commands)) context.subscriptions.push(context.commands.register(id, handler))
}
