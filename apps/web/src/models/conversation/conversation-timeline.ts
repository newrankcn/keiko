import type { RunQuestion } from '@keiko/protocol/domain'
import type { ConversationBlock, ConversationResponseView, ConversationRunView, ConversationToolView } from '@keiko/protocol/gateway'

/** 每个 Run 独立展示一轮回复，继续执行直接更新同一视图。 */
export function groupConversationRuns(runs: readonly ConversationRunView[]): ConversationResponseView[] {
  return runs.map((view) => ({ id: view.run.id, runs: [view] }))
}

/** 连续思考及工具共用折叠组；正文打断分组，保持实际执行顺序。 */
export type ConversationRenderItem =
  | { type: 'text'; block: Extract<ConversationBlock, { type: 'text' | 'reasoning' }> }
  | { type: 'question'; id: string; question: RunQuestion }
  | { type: 'process'; id: string; items: readonly ConversationProcessItem[] }
  | Extract<ConversationBlock, { type: 'skill' | 'user' }>

/** 过程组的展示内容；Code Mode 子步骤仅在父工具详情中显示。 */
export type ConversationProcessItem =
  | { type: 'reasoning'; id: string; text: string }
  | { type: 'tool'; id: string; tool: ConversationToolView }

/** 将同一 Run 的可信展示块投影为正文和折叠过程组，不解析工具参数来推断运行状态。 */
export function buildConversationRenderItems(view: ConversationRunView): ConversationRenderItem[] {
  const result: ConversationRenderItem[] = []
  let process: ConversationProcessItem[] = []
  const tools = new Map(view.tools.map((tool) => [tool.toolCallId, tool]))
  const flush = () => {
    if (process.length) result.push({ type: 'process', id: process[0].id, items: process })
    process = []
  }
  for (const block of view.blocks) {
    if (block.type === 'reasoning') {
      if (block.text.trim()) process.push({ type: 'reasoning', id: block.id, text: block.text })
    } else if (block.type === 'tool') {
      const tool = tools.get(block.toolCallId)
      const question = view.questions?.find((question) => question.toolCallId === block.toolCallId)
      if (question) { flush(); result.push({ type: 'question', id: block.id, question }) }
      else if (tool && !tool.parentToolCallId) process.push({ type: 'tool', id: block.id, tool })
    } else if (block.type === 'text') {
      if (!block.text.trim()) continue
      flush()
      result.push({ type: 'text', block })
    } else if (block.type === 'skill' || block.type === 'user') {
      flush()
      result.push(block)
    }
  }
  flush()
  return result
}
