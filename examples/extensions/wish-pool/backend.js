import { randomUUID } from 'node:crypto'
import { openState } from './state.js'

/** 愿望由扩展自有文件保存；重建宿主仅初始化处理器，不重放历史业务调用。 */
export function activate(context) {
  if (context.runtime !== 'host') throw new Error('需要后台 Extension Host')
  const state = openState(context.dataDirectory, (wish) => wish && typeof wish.id === 'string' && typeof wish.text === 'string')
  const list = async () => state.list()
  const handlers = {
    commands: {
      list,
      create: async (input, call) => {
        call.signal.throwIfAborted()
        const text = input && typeof input === 'object' && !Array.isArray(input) ? input.text : undefined
        if (typeof text !== 'string' || text.length < 1 || text.length > 500) throw new Error('愿望内容需为 1-500 字文本')
        return state.update((wishes) => {
          if (wishes.length >= 200) throw new Error('示例最多保存 200 个愿望')
          const wish = { id: randomUUID(), text }
          wishes.push(wish); return wish
        })
      },
    },
  }
  for (const [id, handler] of Object.entries(handlers.commands)) context.subscriptions.push(context.commands.register(id, handler))
}
