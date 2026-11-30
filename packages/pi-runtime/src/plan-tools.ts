import {
  assertRunExecutionSessionBinding, isRunCancelPending, isRunTerminalStatus, matchesChannelExecutionSnapshot,
  PLAN_LIMITS, PLAN_TOOL_VERSION,
  type ChannelMessageStore, type PlanOperationGuard, type SessionPlanPort,
  type SessionStore, type Tool, type ToolContext, type WriteSessionPlanInput,
} from '@keiko/protocol'

const planIdSchema = { type: 'string', pattern: '^plan_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' }

/** 当前会话的受控计划工具；所有调用沿用统一策略、意图持久化和结果审计。 */
export function createPlanTools(plans: SessionPlanPort, store: SessionStore, channels: ChannelMessageStore): Tool[] {
  return [
    {
      version: PLAN_TOOL_VERSION, defaultPolicy: 'allow',
      definition: {
        name: 'plan_list', effect: 'read',
        description: 'List Markdown plans managed by Keiko for the current session, independent of the project or working directory. Reuse the existing plan for the same requirement. Plans are removed with their session.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
      async execute(_input, context) {
        const output = await plans.list(context.sessionId!, createGuard(store, channels, context, 'plan_list'))
        return result(context, output)
      },
    },
    {
      version: PLAN_TOOL_VERSION, defaultPolicy: 'allow',
      definition: {
        name: 'plan_get', effect: 'read',
        description: 'Read a complete current-session plan and its revision before updating or implementing it. Use the plan ID returned by plan_list or plan_write. Oversized output fails explicitly without returning partial content.',
        parameters: { type: 'object', properties: { planId: planIdSchema }, required: ['planId'], additionalProperties: false },
      },
      async execute(input, context) {
        const output = await plans.get(context.sessionId!, (input as { planId: string }).planId, createGuard(store, channels, context, 'plan_get'))
        return result(context, output)
      },
    },
    {
      version: PLAN_TOOL_VERSION, defaultPolicy: 'allow',
      definition: {
        name: 'plan_write', effect: 'write',
        description: [
          'Create or update a Markdown plan managed by Keiko for the current session. This is the only permitted file mutation in plan mode.',
          'For creation, set planId and expectedRevision to null. For updates, read plan_get first and supply its ID and revision with the complete revised content; preserve valid material.',
          'Maintain one document per requirement and update it as discussion changes the plan. Use a new document for a distinct requirement.',
          'Keiko generates a fixed <topic>-<6 random lowercase letters/digits>.md filename and returns the document link; do not choose a filesystem path or write into the project.',
          `Content is UTF-8 Markdown, at most ${PLAN_LIMITS.contentBytes / 1024} KiB. Include goals, scope, current findings, decisions, implementation steps, acceptance criteria and open questions as appropriate.`,
          'After successful saving, link to the returned href in the final reply. If saving fails, report it and do not claim that the document was saved. Saving a plan does not start implementation or switch session mode.',
        ].join('\n'),
        parameters: {
          type: 'object', properties: {
            planId: { anyOf: [planIdSchema, { type: 'null' }] },
            title: { type: 'string', minLength: 1, maxLength: PLAN_LIMITS.titleLength },
            content: { type: 'string', minLength: 1, maxLength: PLAN_LIMITS.contentBytes },
            expectedRevision: { anyOf: [{ type: 'string', pattern: '^[a-f0-9]{64}$' }, { type: 'null' }] },
          },
          required: ['planId', 'title', 'content', 'expectedRevision'], additionalProperties: false,
        },
      },
      async execute(input, context) {
        const guard = createGuard(store, channels, context, 'plan_write')
        const output = await plans.write(context.sessionId!, input as WriteSessionPlanInput, `${context.runId}:${context.toolCallId}`, guard)
        return result(context, output)
      },
    },
  ]
}

/** 在宿主文件队列内核对持久 Run、Session 和渠道来源，不信任模型提供的会话身份。 */
function createGuard(store: SessionStore, channels: ChannelMessageStore, context: ToolContext, toolName: string): PlanOperationGuard {
  if (!context.agentId || !context.runId || !context.sessionId) throw failure('INVALID_ARGUMENTS', '计划工具缺少受信执行归属')
  return {
    signal: context.signal, deadline: context.deadline, maxOutputBytes: context.maxOutputBytes,
    async validate() {
      const run = await store.getRun(context.runId!)
      if (!run || run.sessionId !== context.sessionId || run.agentId !== context.agentId ||
          isRunTerminalStatus(run.status) || isRunCancelPending(run)) throw failure('TOOL_CANCELLED', '原 Run 不再允许计划操作')
      if (!context.runConfig?.resourceAccess.enabledTools.includes(toolName) || context.runConfig?.toolVersions[toolName] !== PLAN_TOOL_VERSION) {
        throw failure('PLAN_FORBIDDEN', '本次 Run 未装配该计划工具')
      }
      const session = await store.getSession(run.sessionId)
      if (!session || session.agentId !== context.agentId) throw failure('TOOL_CANCELLED', '原会话不存在或归属不符')
      await store.assertSessionUsable(run.sessionId)
      assertRunExecutionSessionBinding(run.execution, session)
      const execution = run.execution
      if (execution.origin.kind !== 'local' && execution.origin.kind !== 'channel') throw failure('PLAN_FORBIDDEN', '该任务来源不能访问会话计划')
      if (execution.origin.kind === 'channel') {
        const inbound = await channels.getInboundByRunId(run.id)
        if (!inbound || !matchesChannelExecutionSnapshot(execution, inbound) || inbound.runId !== run.id ||
            inbound.status !== 'processed' || inbound.sessionId !== session.id ||
            inbound.sessionKey !== session.sessionKey || inbound.agentId !== session.agentId) {
          throw failure('PLAN_FORBIDDEN', '渠道来源与原 Run 不一致')
        }
      }
    },
  }
}
function result(context: ToolContext, output: unknown) {
  return { toolCallId: context.toolCallId, status: 'succeeded' as const, output: JSON.stringify(output), isTruncated: false, durationMs: 0 }
}
function failure(code: string, message: string): Error & { code: string } { return Object.assign(new Error(message), { code }) }
