import { hasQuestionAnswerQuote } from './question-tool.js'
import type {
  AgentProfileKind, AgentProfilePort, ChannelMessageStore, ProfileOperationGuard,
  SessionStore, Tool, ToolContext, UpdateAgentProfileInput,
} from '@keiko/protocol'
import {
  assertRunExecutionSessionBinding, isRunCancelPending, isRunTerminalStatus, matchesChannelExecutionSnapshot,
} from '@keiko/protocol'

const kindSchema = { type: 'string', enum: ['identity', 'soul', 'user'] }

/** 装配当前 Agent 的档案工具；正式执行经过 PiToolRuntime，不扩大通用文件访问范围。 */
export function createProfileTools(profiles: AgentProfilePort, store: SessionStore, channels: ChannelMessageStore): Tool[] {
  return [
    {
      version: 'agent-profile-v1',
      defaultPolicy: 'allow',
      definition: {
        name: 'profile_get', effect: 'read',
        description: 'Read the current Agent’s complete identity, soul or user profile and revision. Profiles are shared by its sessions. For Keiko setup guidance, consult keiko-guide.',
        parameters: { type: 'object', properties: { kind: kindSchema }, required: ['kind'], additionalProperties: false },
      },
      async execute(input, context) {
        const guard = createProfileGuard(store, channels, context)
        const output = await profiles.get(context.agentId!, (input as { kind: AgentProfileKind }).kind, guard)
        return { toolCallId: context.toolCallId, status: 'succeeded', output: JSON.stringify(output), isTruncated: false, durationMs: 0 }
      },
    },
    {
      version: 'agent-profile-v1',
      defaultPolicy: 'allow',
      definition: {
        name: 'profile_update', effect: 'write',
        description: 'Save a complete current-Agent profile for an explicit user setup request or answer. Read profile_get first; preserve unrelated content and supply its revision and an exact current-user sourceQuote. Changes apply to subsequent new or resumed executions. See keiko-guide for setup workflow.',
        parameters: {
          type: 'object', properties: {
            kind: kindSchema, content: { type: 'string', maxLength: 65_536 },
            expectedRevision: { type: 'string', pattern: '^[a-f0-9]{64}$' },
            sourceQuote: { type: 'string', minLength: 1, description: 'Exact quote from the current formal user input expressing this setup request or answer' },
          },
          required: ['kind', 'content', 'expectedRevision', 'sourceQuote'], additionalProperties: false,
        },
      },
      async execute(input, context) {
        const parameters = input as UpdateAgentProfileInput & { sourceQuote: string }
        const guard = createProfileGuard(store, channels, context, parameters.sourceQuote, true)
        const output = await profiles.update(context.agentId!, parameters, guard)
        return { toolCallId: context.toolCallId, status: 'succeeded', output: JSON.stringify(output), isTruncated: false, durationMs: 0 }
      },
    },
  ]
}

/** 门禁在文件队列中重验持久来源；模型不能指定 Agent、用户身份或借用旧 Run 的要求。 */
function createProfileGuard(
  store: SessionStore, channels: ChannelMessageStore, context: ToolContext, quote?: string, writes = false,
): ProfileOperationGuard {
  if (!context.agentId || !context.runId || !context.sessionId) throw profileError('INVALID_ARGUMENTS', '档案工具缺少受信执行归属')
  const guard: ProfileOperationGuard = {
    signal: context.signal, deadline: context.deadline, maxOutputBytes: context.maxOutputBytes,
    workspaceInstructionsBytes: 0,
    async validate() {
      const run = await store.getRun(context.runId!)
      if (!run || run.sessionId !== context.sessionId || run.agentId !== context.agentId ||
          isRunTerminalStatus(run.status) || isRunCancelPending(run)) throw profileError('TOOL_CANCELLED', '原 Run 不再允许档案操作')
      const toolName = writes ? 'profile_update' : 'profile_get'
      if (!context.runConfig?.resourceAccess.enabledTools.includes(toolName) ||
          context.runConfig?.toolVersions[toolName] !== 'agent-profile-v1') {
        throw profileError('PROFILE_UNAVAILABLE', '本次 Run 未装配档案工具')
      }
      const session = await store.getSession(run.sessionId)
      if (!session) throw profileError('TOOL_CANCELLED', '原 Session 不存在')
      await store.assertSessionUsable(run.sessionId)
      assertRunExecutionSessionBinding(run.execution, session)
      const execution = run.execution
      if (execution.origin.kind === 'channel') {
        const inbound = await channels.getInboundByRunId(run.id)
        if (!inbound || !matchesChannelExecutionSnapshot(execution, inbound) || inbound.runId !== run.id ||
            inbound.status !== 'processed' || inbound.sessionId !== session.id ||
            inbound.sessionKey !== session.sessionKey || inbound.agentId !== session.agentId) {
          throw profileError('PROFILE_FORBIDDEN', '渠道来源与原 Run 不一致')
        }
      }
      guard.workspaceInstructionsBytes = context.runConfig?.contextDocuments?.documents
        .filter((document) => document.kind === 'workspace-instructions')
        .reduce((sum, document) => sum + Buffer.byteLength(document.content, 'utf8'), 0) ?? 0
      if (!writes) return
      if (typeof quote === 'string' && quote.trim() && await hasQuestionAnswerQuote(store, run.id, quote)) return
      if (typeof quote !== 'string' || !quote.trim()) {
        throw profileError('INVALID_ARGUMENTS', '档案修改必须引用当前正式用户输入')
      }
      let after = '0'
      while (true) {
        if (context.signal.aborted) throw profileError('TOOL_CANCELLED', '档案来源校验已取消')
        if (Date.now() >= Date.parse(context.deadline)) throw profileError('TOOL_TIMEOUT', '档案来源校验超时')
        const messages = await store.getMessagesBySession(run.sessionId, after, 200)
        if (messages.some((message) => message.runId === run.id && message.role === 'user' && message.content.includes(quote))) return
        if (messages.length < 200) break
        const next = messages[messages.length - 1].recordId
        if (BigInt(next) <= BigInt(after)) break
        after = next
      }
      throw profileError('INVALID_ARGUMENTS', '没有可核对的当前正式用户消息')
    },
  }
  return guard
}

function profileError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
