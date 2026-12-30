import type { FileAttachment, RunQuestion } from '@keiko/protocol/domain'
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

/** 只交付 Python 工具持久化结果中的报告；重复事件不生成重复卡片，不解析模型文本链接。 */
export function collectRunReports(tools: readonly ConversationToolView[]): readonly FileAttachment[] {
  const reports = new Map<string, FileAttachment>()
  for (const tool of tools) {
    if (tool.name !== 'sandbox_python') continue
    for (const file of tool.result?.attachments ?? []) {
      if (file.kind === 'file' && 'category' in file && file.category === 'report') reports.set(file.id, file as FileAttachment)
    }
  }
  return [...reports.values()]
}

/** 连续思考、工具和技能共用折叠组；正文和用户交互仍是独立边界。 */
export type ConversationRenderItem =
  | { type: 'text'; block: Extract<ConversationBlock, { type: 'text' | 'reasoning' }> }
  | { type: 'question'; id: string; question: RunQuestion }
  | { type: 'process'; id: string; items: readonly ConversationProcessItem[] }
  | Extract<ConversationBlock, { type: 'user' }>

/** 过程组保留原有步骤；有对应工具的技能只为原读取行提供名称。 */
export type ConversationProcessItem =
  | { type: 'reasoning'; id: string; text: string }
  | { type: 'tool'; id: string; tool: ConversationToolView }
  | Extract<ConversationBlock, { type: 'skill' }>

/** 仅按宿主记录的调用 ID 关联技能，不从文件路径或工具输出猜测。 */
export function buildConversationRenderItems({ blocks, tools, questions }: Pick<ConversationRunView, 'blocks' | 'tools' | 'questions'>) {
  const items: ConversationRenderItem[] = []
  let process: ConversationProcessItem[] = []
  const toolById = new Map(tools.map((tool) => [tool.toolCallId, tool]))
  const questionByTool = new Map(questions?.map((question) => [question.toolCallId, question]))
  const skillReads = new Map<string, string>()
  for (const block of blocks) {
    if (block.type !== 'skill' || !block.toolCallId) continue
    const tool = toolById.get(block.toolCallId)
    if (tool?.name === 'read' && tool.status === 'succeeded') skillReads.set(tool.toolCallId, block.name)
  }
  const flush = () => {
    if (process.length) items.push({ type: 'process', id: process[0].id, items: process })
    process = []
  }
  for (const block of blocks) {
    if (block.type === 'reasoning') {
      if (/\S/.test(block.text)) process.push({ type: 'reasoning', id: block.id, text: block.text })
    } else if (block.type === 'tool') {
      const tool = toolById.get(block.toolCallId)
      const question = questionByTool.get(block.toolCallId)
      if (question) { flush(); items.push({ type: 'question', id: block.id, question }) }
      else if (tool && !tool.parentToolCallId) process.push({ type: 'tool', id: block.id, tool })
    } else if (block.type === 'skill') {
      // 无关联（显式、旧记录或无法定位工具）保留事件位置，但不打断过程组。
      if (!block.toolCallId || !skillReads.has(block.toolCallId)) process.push(block)
    } else if (block.type === 'text') {
      if (!/\S/.test(block.text)) continue
      flush()
      items.push({ type: 'text', block })
    } else if (block.type === 'user') {
      flush()
      items.push(block)
    }
  }
  flush()
  return { items, skillReads }
}
