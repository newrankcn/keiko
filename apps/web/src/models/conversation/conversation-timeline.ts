import type { RunQuestion } from '@keiko/protocol/domain'
import type { ConversationBlock, ConversationRunView, ConversationToolView } from '@keiko/protocol/gateway'
import type { LocalConversationMessage } from './conversation-submission.js'

type VisibleLocalMessage = Exclude<LocalConversationMessage, { status: 'linked' }>

/** 不改变正式历史顺序；仅凭回执 Run ID 合并，同一气泡保留 React 键和滚动锚点。 */
export function buildConversationTimeline(runs: readonly ConversationRunView[], messages: readonly LocalConversationMessage[]) {
  const runIds = new Set(runs.map(({ run }) => run.id))
  const aliases = new Map<string, string>()
  const localByAnchor = new Map<string | null, VisibleLocalMessage[]>()
  const unanchored: VisibleLocalMessage[] = []
  const linked: { id: string; runId: string }[] = []
  for (const message of messages) {
    if (message.status === 'linked') { aliases.set(message.runId, message.id); continue }
    if (message.status === 'accepted' && runIds.has(message.runId)) {
      aliases.set(message.runId, message.id)
      linked.push({ id: message.id, runId: message.runId })
      continue
    }
    // 该锚点可能还在未加载的历史页；先显示在末尾，不把新消息插到历史顶部。
    if (message.afterRunId !== null && !runIds.has(message.afterRunId)) { unanchored.push(message); continue }
    const entries = localByAnchor.get(message.afterRunId) ?? []
    entries.push(message)
    localByAnchor.set(message.afterRunId, entries)
  }
  type Row = { key: string; view: ConversationRunView } | { key: string; message: VisibleLocalMessage }
  const rows: Row[] = []
  const appendLocal = (entries: readonly VisibleLocalMessage[] = []) => {
    for (const message of entries) rows.push({ key: message.id, message })
  }
  appendLocal(localByAnchor.get(null))
  for (const view of runs) {
    rows.push({ key: aliases.get(view.run.id) ?? view.run.id, view })
    appendLocal(localByAnchor.get(view.run.id))
  }
  appendLocal(unanchored)
  return { rows, linked }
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
export function buildConversationRenderItems({ blocks, tools, questions }: Pick<ConversationRunView, 'blocks' | 'tools' | 'questions'>): ConversationRenderItem[] {
  const result: ConversationRenderItem[] = []
  let process: ConversationProcessItem[] = []
  const toolById = new Map(tools.map((tool) => [tool.toolCallId, tool]))
  const questionByTool = new Map(questions?.map((question) => [question.toolCallId, question]))
  const flush = () => {
    if (process.length) result.push({ type: 'process', id: process[0].id, items: process })
    process = []
  }
  for (const block of blocks) {
    if (block.type === 'reasoning') {
      if (/\S/.test(block.text)) process.push({ type: 'reasoning', id: block.id, text: block.text })
    } else if (block.type === 'tool') {
      const tool = toolById.get(block.toolCallId)
      const question = questionByTool.get(block.toolCallId)
      if (question) { flush(); result.push({ type: 'question', id: block.id, question }) }
      else if (tool && !tool.parentToolCallId) process.push({ type: 'tool', id: block.id, tool })
    } else if (block.type === 'text') {
      if (!/\S/.test(block.text)) continue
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
