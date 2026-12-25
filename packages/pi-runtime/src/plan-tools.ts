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
        description: 'List Markdown plans managed by Keiko for the current session, independent of the project or working directory. Plans are removed with their session.',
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
        description: 'Read a complete current-session plan and its revision. Use the plan ID returned by plan_list or plan_write. Oversized output fails explicitly without returning partial content.',
        parameters: { type: 'object', properties: { planId: planIdSchema }, required: ['planId'], additionalProperties: false },
      },
      async execute(input, context) {
        const planId = (input as { planId: string }).planId
        const guard = createGuard(store, channels, context, 'plan_get')
        const output = await plans.get(context.sessionId!, planId, guard)
        // 文件可能在准入后变化，不将新修订作为本次授权的正文交给模型。
        if (guard.target?.planId === planId && output.revision !== guard.target.revision) {
          throw failure('PLAN_VERSION_CONFLICT', '目标方案已变化，停止实施并说明，不能改用其他修订')
        }
        return result(context, output)
      },
    },
    {
      version: PLAN_TOOL_VERSION, defaultPolicy: 'allow',
      definition: {
        name: 'plan_write', effect: 'write',
        description: [
          'Create or update a Markdown plan managed by Keiko for the current session.',
          'To create a plan, set planId and expectedRevision to null. To update, first call plan_get and use its plan ID and revision as planId and expectedRevision.',
          `Provide a title and the complete UTF-8 Markdown content, at most ${PLAN_LIMITS.contentBytes / 1024} KiB.`,
          'Keiko assigns a fixed filename; no filesystem path is accepted. Returns plan metadata including href, and a result of created, updated, or unchanged.',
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
function createGuard(store: SessionStore, channels: ChannelMessageStore, context: ToolContext, toolName: string) {
  if (!context.agentId || !context.runId || !context.sessionId) throw failure('INVALID_ARGUMENTS', '计划工具缺少受信执行归属')
  const guard: PlanOperationGuard & { target?: import('@keiko/protocol').PlanImplementationTarget } = {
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
      if (run.planImplementation) {
        if (session.mode !== 'normal') throw failure('PLAN_FORBIDDEN', '仅普通模式可以实施方案')
        guard.target = run.planImplementation
      }
      const execution = run.execution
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
  return guard
}
function result(context: ToolContext, output: unknown) {
  return { toolCallId: context.toolCallId, status: 'succeeded' as const, output: JSON.stringify(output), isTruncated: false, durationMs: 0 }
}
function failure(code: string, message: string): Error & { code: string } { return Object.assign(new Error(message), { code }) }
