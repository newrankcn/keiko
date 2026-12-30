import { hasQuestionAnswerQuote } from './question-tool.js'
import type {
  AgentMemoryPort, DeleteMemoryDocumentInput, MemoryOperationGuard,
  SessionStore, Tool, ToolContext, WriteMemoryDocumentInput,
  MemoryRecallPort, RecallSearchInput, RecallGetInput, MemoryExplainInput,
} from '@keiko/protocol'
import { isRunCancelPending, isRunTerminalStatus, MEMORY_TOOL_NAMES } from '@keiko/protocol'

const revisionSchema = { type: 'string', pattern: '^[a-f0-9]{64}$' }
const pathSchema = { type: 'string', minLength: 1, maxLength: 200, description: 'Agent-relative memory path; never an absolute path' }
const sourceSchema = { type: 'string', minLength: 1, description: 'Exact quote from the current user message explicitly requesting this memory change' }

/** 创建宿主文件记忆工具；物理读写只通过端口，正式执行仍经过 PiToolRuntime。 */
export function createMemoryTools(memory: AgentMemoryPort, store: SessionStore, recall: MemoryRecallPort): Tool[] {
  const schemas: Record<(typeof MEMORY_TOOL_NAMES)[number], { description: string; properties: Record<string, unknown>; required: string[] }> = {
    memory_search: {
      description: 'Search daily notes and people/group details in this Agent memory. Results are bounded excerpts, not complete files or current user instructions.',
      properties: { sources: { type: 'array', minItems: 1, items: { type: 'string', enum: ['files', 'history'] } },
        sessionId: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, currentWorkspaceOnly: { type: 'boolean' }, cursor: { type: 'string', maxLength: 2048 },
        type: { type: 'string', enum: ['fact', 'preference', 'decision', 'commitment'] }, entity: { type: 'string', minLength: 1, maxLength: 512 },
        query: { type: 'string', minLength: 1, maxLength: 512 }, scope: { type: 'string', enum: ['daily', 'people', 'groups', 'archive'] } },
      required: ['query'],
    },
    memory_get: {
      description: 'Read this Agent memory file or a bounded fragment. Continue with nextCursor at the same revision before rewriting a file. MEMORY.md and fixed INDEX.md summaries are already in the Run context.',
      properties: {
        path: pathSchema, sourceRef: { type: 'string', maxLength: 2048 }, startLine: { type: 'integer', minimum: 1 }, lines: { type: 'integer', minimum: 1, maximum: 200 },
        cursor: { type: 'string', maxLength: 2048 }, expectedRevision: revisionSchema,
      },
      required: [],
    },
    memory_explain: {
      description: 'Explain a memory paragraph or historical source: type, applicability, explicit time limits and verified references. Unknown provenance stays unknown. Provide exactly one of path/sourceRef.',
      properties: { path: pathSchema, sourceRef: { type: 'string', maxLength: 2048 }, expectedRevision: revisionSchema, startLine: { type: 'integer', minimum: 1 }, lines: { type: 'integer', minimum: 1, maximum: 200 } }, required: [],
    },
    memory_write: {
      description: 'Replace a complete Agent memory Markdown file only when the current user explicitly asks to remember or correct it. Preserve unrelated content, update existing facts instead of appending duplicates. Keep MEMORY.md tight; put details in daily or people/groups files. New files use expectedRevision=null.',
      properties: {
        path: pathSchema, content: { type: 'string', maxLength: 65_536 },
        expectedRevision: { anyOf: [revisionSchema, { type: 'null' }] }, sourceQuote: sourceSchema,
      },
      required: ['path', 'content', 'expectedRevision', 'sourceQuote'],
    },
    memory_delete: {
      description: 'Delete an explicitly requested memory file at its current revision. Remove known index references and duplicated summaries separately. To forget one paragraph, rewrite that file without the paragraph.',
      properties: { path: pathSchema, expectedRevision: revisionSchema, sourceQuote: sourceSchema },
      required: ['path', 'expectedRevision', 'sourceQuote'],
    },
  }
  return MEMORY_TOOL_NAMES.map((name): Tool => ({
    version: 'builtin',
    definition: {
      name, description: schemas[name].description,
      effect: name === 'memory_write' || name === 'memory_delete' ? 'write' : 'read',
      parameters: { type: 'object', properties: schemas[name].properties, required: schemas[name].required, additionalProperties: false },
    },
    async execute(input, context) {
      const parameters = input as { sourceQuote?: string }
      const writes = name === 'memory_write' || name === 'memory_delete'
      const guard = createMemoryGuard(store, context, writes ? parameters.sourceQuote : undefined, writes)
      const agentId = context.agentId!
      const run = await store.getRun(context.runId!)
      if (!run) throw memoryError('TOOL_CANCELLED', '原 Run 不存在')
      const isSandbox = context.runConfig?.executionMode === 'sandbox'
      if (writes && context.runConfig?.toolCapabilities?.memoryWrite === false) {
        throw memoryError('TOOL_DENIED', '当前智能体未开启记忆写入工具')
      }
      if (!writes && context.runConfig?.toolCapabilities?.memoryRead === false) {
        throw memoryError('TOOL_DENIED', '当前智能体未开启记忆检索工具')
      }
      const access = {
        agentId,
        // 沙盒会话严格绑定本会话 runtimeKey，允许查共享记忆文件但绝不跨沙盒会话召回对话历史。
        runtimeKey: isSandbox || (run.execution.origin.kind !== 'local' && run.execution.origin.kind !== 'automation')
          ? run.execution.runtimeKey
          : null,
        workingDirectory: isSandbox ? null : context.workingDirectory,
        historyAllowed: context.runConfig?.contextDocuments?.memoryEnabled === true,
      }
      const scopedSearchInput = isSandbox && name === 'memory_search'
        ? { ...(input as RecallSearchInput), sessionId: context.sessionId! }
        : input as RecallSearchInput
      const output = name === 'memory_search' ? await recall.search(access, scopedSearchInput, guard)
        : name === 'memory_get' ? await recall.get(access, input as RecallGetInput, guard)
        : name === 'memory_explain' ? await recall.explain(access, input as MemoryExplainInput, guard)
        : name === 'memory_write' ? await memory.write(agentId, input as WriteMemoryDocumentInput, guard)
        : await memory.delete(agentId, input as DeleteMemoryDocumentInput, guard)
      return {
        toolCallId: context.toolCallId, status: 'succeeded', output: JSON.stringify(output),
        isTruncated: 'truncated' in output && output.truncated === true, durationMs: 0,
      }
    },
  }))
}

/** 门禁在文件队列内执行，来源绑定持久化 Run，不接受模型提供消息 ID 或 Agent。 */
function createMemoryGuard(store: SessionStore, context: ToolContext, quote: string | undefined, writes: boolean): MemoryOperationGuard {
  if (!context.agentId || !context.runId || !context.sessionId) throw memoryError('INVALID_ARGUMENTS', '记忆工具缺少受信执行归属')
  return {
    signal: context.signal, deadline: context.deadline, maxOutputBytes: context.maxOutputBytes,
    async validate() {
      const run = await store.getRun(context.runId!)
      if (!run || run.sessionId !== context.sessionId || run.agentId !== context.agentId ||
          isRunTerminalStatus(run.status) || isRunCancelPending(run)) {
        throw memoryError('TOOL_CANCELLED', '原 Run 不再允许执行记忆操作')
      }
      await store.assertSessionUsable(run.sessionId)
      if (!context.runConfig?.contextDocuments?.memoryEnabled) throw memoryError('MEMORY_DISABLED', '本次执行未装配记忆工具')
      if (!writes) return
      if (typeof quote === 'string' && quote.trim() && await hasQuestionAnswerQuote(store, run.id, quote)) return
      if (typeof quote !== 'string' || !quote.trim()) {
        throw memoryError('INVALID_ARGUMENTS', '记忆变更必须引用当前正式用户消息中的明确要求')
      }
      // 只读取本 Run 已正式提交的原文；避免在长会话中全表扫描其他历史轮次。
      if (context.signal.aborted) throw memoryError('TOOL_CANCELLED', '记忆操作已取消')
      if (Date.now() >= Date.parse(context.deadline)) throw memoryError('TOOL_TIMEOUT', '记忆来源校验超时')
      const messages = await store.getMessagesByRun(run.id)
      if (messages.some((message) => message.runId === run.id && message.role === 'user' && message.content.includes(quote))) return
      throw memoryError('INVALID_ARGUMENTS', '没有可核对的当前正式用户消息')
    },
  }
}

function memoryError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
