import { describe, expect, it, vi } from 'vitest'
import {
  AUTOMATION_APPROVAL_REQUIRED,
  AUTOMATION_RUN_BLOCKED,
  AUTOMATION_RUN_TIMEOUT,
  AUTOMATION_RUN_TIMEOUT_MS,
  buildAutomationSessionKey,
  DEFAULT_AGENT_LIMITS,
  QUESTION_TOOL_NAME,
  VAULT_WRITE_TOOL_NAMES,
  type McpRunSnapshot,
  type McpToolHandle,
  type RunContext,
  type Tool,
  type AgentConfig,
  type Run,
  type RunStatusChangedEventData,
  type RunExecutionConfig,
  type RunExecutionSnapshot,
  type Session,
  type SessionStore,
  type TaskRuntime,
} from '@keiko/protocol'
import { PiAutomationDraftOptimizer } from '../src/automation-draft-optimizer.js'
import { PiRecoveryService } from '../src/recovery.js'
import { PiToolRuntime } from '../src/tool-runtime.js'
import { PiTaskRuntime } from '../src/task-runtime.js'
import type { RunConcurrencyGate } from '../src/run-concurrency-gate.js'
import type { SessionAccessPolicies, SessionAccessState } from '../src/access-policy.js'
import { AUTOMATION_BLOCK_TOOL, createAutomationDeadlineExtension } from '../src/automation-run.js'
import { createQuestionTool } from '../src/question-tool.js'
import type { PiModelResolver } from '../src/model-catalog.js'

const AUTO_KEY = buildAutomationSessionKey('main', 'auto_test_1')
const AUTO_EXECUTION: RunExecutionSnapshot = {
  version: 1,
  baseSessionKey: AUTO_KEY,
  runtimeKey: AUTO_KEY,
  origin: {
    kind: 'automation',
    automationId: 'auto_test_1',
    triggerId: 'alog_test_1',
    source: 'schedule',
  },
}

function unattendedToolConfig(toolVersions: RunExecutionConfig['toolVersions'] = {}): RunExecutionConfig {
  return {
    agentId: 'main', execution: AUTO_EXECUTION, modelId: 'mock/model', modelConfigFingerprint: 'fp', systemPrompt: '',
    accessPolicy: { version: 1, mode: 'auto', rulesVersion: '1' }, workingDirectory: { path: null, workDirectory: null },
    resourceAccess: { version: 2, allowedRoots: [], autoAllowedRoots: [], excludedRoots: [], excludedRootExceptions: [],
      enabledTools: Object.keys(toolVersions), toolPolicy: {} }, toolVersions, limits: DEFAULT_AGENT_LIMITS,
  }
}

describe('Pi Runtime unattended automation', () => {
  it.each([
    { step: 'paused rule', status: 'running', deadline: 1_000, nowMs: 100, denied: true, expected: 'BACKUP_RESTORED' },
    { step: 'expired wall clock', status: 'running', deadline: 1_000, nowMs: 1_000, expected: AUTOMATION_RUN_TIMEOUT },
    { step: 'legacy pending approval', status: 'waiting_approval', deadline: null, nowMs: 100, expected: AUTOMATION_RUN_BLOCKED },
    { step: 'legacy pending question', status: 'waiting_input', deadline: null, nowMs: 100, expected: AUTOMATION_RUN_BLOCKED },
    { step: 'unknown first start', status: 'interrupted', deadline: null, nowMs: 100, expected: 'RUN_DEPENDENCY_CHANGED' },
    { step: 'safe checkpoint within budget', status: 'interrupted', deadline: 1_000, nowMs: 100, expected: null },
  ] as const)('reconciles $step without granting a fresh budget', async (scenario) => {
    const now = '2026-06-01T00:00:00.000Z'
    const run: Run = {
      id: 'run_auto_blocked',
      sessionId: 'sess_auto_1',
      agentId: 'main',
      status: scenario.status,
      input: '检查系统状态',
      execution: AUTO_EXECUTION,
      effectiveAccessPolicy: { version: 1, mode: 'auto', rulesVersion: '1' },
      modelTurns: 1,
      createdAt: now,
      updatedAt: now,
      result: null,
      errorReason: null,
    }
    const session: Session = {
      id: 'sess_auto_1',
      sessionKey: AUTO_KEY,
      agentId: 'main',
      projectId: null,
      title: '巡检',
      mode: 'normal',
      createdAt: now,
      status: 'active',
      permissionMode: null,
    }
    const config: RunExecutionConfig = {
      agentId: 'main',
      modelId: 'openai/gpt-5',
      modelConfigFingerprint: 'fp',
      systemPrompt: '',
      accessPolicy: { version: 1, mode: 'auto', rulesVersion: '1' },
      workingDirectory: { path: '/tmp', workDirectory: null },
      resourceAccess: { version: 2, allowedRoots: ['/tmp'], autoAllowedRoots: ['/tmp'], excludedRoots: [], excludedRootExceptions: [], enabledTools: [], toolPolicy: {} },
      toolVersions: {},
      execution: AUTO_EXECUTION,
      limits: DEFAULT_AGENT_LIMITS,
    }

    const transitions: Array<{ toStatus: string; errorReason?: string }> = []
    const store = {
      listActiveRuns: async () => [run],
      assertSessionUsable: async () => undefined,
      getRunReopen: async () => null,
      listToolInvocationsByRun: async () => [],
      listApprovalsByRun: async () => [],
      getRunCancelRequest: async () => null,
      getSession: async () => session,
      getRun: async () => run,
      getMessagesByRun: async () => [],
      getAutomationRunDeadline: async () => scenario.deadline,
      getRunExecution: async () => ({ config, accessRevision: 1 }),
      getPendingApprovalByRun: async () => null,
      getPendingQuestionByRun: async () => null,
      listActiveToolInvocations: async () => [],
      cancelPendingApprovalsAtomic: async () => undefined,
      transitionRunStatus: async (input: { toStatus: string; patch?: { errorReason?: string } }) => {
        transitions.push({ toStatus: input.toStatus, errorReason: input.patch?.errorReason })
        run.status = input.toStatus as Run['status']
        run.errorReason = input.patch?.errorReason ?? null
        return run
      },
    } as unknown as SessionStore

    const resumeSpy = vi.fn()
    const runtime = {
      resume: resumeSpy,
      getActiveWorkSummary: () => ({ sideEffectingTools: 0 }),
    } as unknown as TaskRuntime
    const agents = new Map<string, AgentConfig>([['main', { id: 'main', name: 'Main', modelId: 'openai/gpt-5',
      workspace: '/tmp', accessMode: 'auto', limits: DEFAULT_AGENT_LIMITS }]])

    const recovery = new PiRecoveryService(
      store,
      runtime,
      agents,
      {} as PiToolRuntime,
      undefined,
      undefined,
      () => scenario.nowMs,
      async () => 'denied' in scenario ? {
        allowResume: false,
        errorReason: 'BACKUP_RESTORED',
        errorDetails: '全量备份恢复后已自动暂停，禁止自动接续',
      } : { allowResume: true },
    )

    const prepared = await recovery.prepareStartupRecovery()
    expect(resumeSpy).not.toHaveBeenCalled()
    if (scenario.expected) {
      expect(prepared.resumeQueue).toHaveLength(0)
      expect(transitions).toEqual([{ toStatus: 'failed', errorReason: scenario.expected }])
    } else {
      expect(prepared.resumeQueue).toEqual([run.id])
      expect(transitions).toEqual([{ toStatus: 'pending', errorReason: undefined }])
    }
  })

  it('starts the clock after the first capacity wait, and expires a resumed Run while it waits for capacity', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-11-30T00:00:00.000Z')
    vi.setSystemTime(now)
    const session: Session = { id: 'ses-time-limit', sessionKey: AUTO_KEY, agentId: 'main', projectId: null,
      title: '巡检', status: 'active', mode: 'normal', createdAt: now.toISOString(), permissionMode: null }
    const agent: AgentConfig = { id: 'main', name: 'Main', modelId: 'mock/model', workspace: '/tmp', accessMode: 'auto', limits: DEFAULT_AGENT_LIMITS }
    const run: Run = { id: 'run-time-limit', sessionId: session.id, agentId: agent.id, status: 'pending', input: '巡检',
      execution: AUTO_EXECUTION, modelTurns: 0, result: null, errorReason: null, createdAt: now.toISOString(), updatedAt: now.toISOString() }
    const config: RunExecutionConfig = {
      agentId: agent.id, modelId: agent.modelId, modelConfigFingerprint: 'fp', systemPrompt: '',
      accessPolicy: { version: 1, mode: 'auto', rulesVersion: '1' }, workingDirectory: { path: '/tmp', workDirectory: null },
      resourceAccess: { version: 2, allowedRoots: [], autoAllowedRoots: [], excludedRoots: [], excludedRootExceptions: [], enabledTools: [], toolPolicy: {} },
      toolVersions: {}, execution: AUTO_EXECUTION, limits: DEFAULT_AGENT_LIMITS,
    }
    const starts: RunStatusChangedEventData[] = []
    const store = {
      getRun: async () => ({ ...run }), getSession: async () => session, assertSessionUsable: async () => undefined,
      getRunReopen: async () => null, getMessagesByRun: async () => [], listToolInvocationsByRun: async () => [],
      persistRunExecutionAtomic: async () => true, cancelPendingApprovalsAtomic: async () => undefined,
      getAutomationRunDeadline: async () => starts[0]?.automationDeadlineAt ? Date.parse(starts[0].automationDeadlineAt) : null,
      transitionRunStatus: async (params: Parameters<SessionStore['transitionRunStatus']>[0]) => {
        if (!params.fromStatuses.includes(run.status)) return false
        if (params.toStatus === 'running') starts.push(params.event!.data as RunStatusChangedEventData)
        run.status = params.toStatus
        run.errorReason = params.patch?.errorReason ?? null
        return true
      },
    } as unknown as SessionStore
    const runtimes: PiTaskRuntime[] = []
    const makeRuntime = () => {
      const runtime = new PiTaskRuntime(store, { getNames: () => [], retainExtensions: () => () => undefined } as unknown as PiToolRuntime,
        {} as ConstructorParameters<typeof PiTaskRuntime>[2], new Map([[agent.id, agent]]),
        {} as ConstructorParameters<typeof PiTaskRuntime>[4], {} as PiModelResolver, undefined,
        { concurrency: { maxGlobal: 1, maxPerAgent: 1 }, automationResumeGuard: async () => ({ allowResume: true }) })
      runtimes.push(runtime)
      const internal = runtime as unknown as {
        accessPolicies: SessionAccessPolicies
        concurrencyGate: RunConcurrencyGate
        spawn: (runId: string, sessionId: string, isNew: boolean, prepared: { config: RunExecutionConfig; accessRevision: number }) => Promise<void>
        prepareConfiguration: (...args: [unknown, unknown, unknown, unknown, unknown, SessionAccessState]) => Promise<{ config: RunExecutionConfig; accessRevision: number }>
        openPiSession: (...args: [unknown, unknown, unknown, unknown, unknown, { controller: AbortController }]) => Promise<never>
      }
      vi.spyOn(internal, 'prepareConfiguration').mockImplementation(async (...args) => ({ config, accessRevision: args[5].initialize(config.accessPolicy).revision }))
      const open = vi.spyOn(internal, 'openPiSession').mockImplementation(async (...args) => {
        const { signal } = args[5].controller
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('execution stopped')), { once: true }))
        throw new Error('unexpected PI session opening')
      })
      expect(internal.concurrencyGate.tryReserve('occupies-capacity', agent.id, 'other-session')).toBe(true)
      return { runtime, internal, open }
    }
    try {
      const queued = makeRuntime()
      const access = queued.internal.accessPolicies.retain(session.id)
      const { revision } = access.state.initialize(config.accessPolicy)
      await queued.internal.spawn(run.id, session.id, true, { config, accessRevision: revision })
      access.release()
      await vi.advanceTimersByTimeAsync(AUTOMATION_RUN_TIMEOUT_MS + 1)
      await queued.runtime.stop()
      expect(run.status).toBe('pending')
      expect(starts).toHaveLength(0)
      expect(queued.open).not.toHaveBeenCalled()

      const first = makeRuntime()
      await first.runtime.resume(run.id)
      const deadline = Date.now() + AUTOMATION_RUN_TIMEOUT_MS
      first.internal.concurrencyGate.releaseReservation('occupies-capacity')
      await vi.advanceTimersByTimeAsync(1)
      expect(starts).toEqual([{ from: 'pending', to: 'running', automationDeadlineAt: new Date(deadline).toISOString() }])
      expect(first.open).toHaveBeenCalledTimes(1)
      await first.runtime.stop()
      expect(run.status).toBe('interrupted')

      await vi.advanceTimersByTimeAsync(10 * 60_000)
      const restarted = makeRuntime()
      await restarted.runtime.resume(run.id)
      await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1)
      expect(run.status).toBe('pending')
      await vi.advanceTimersByTimeAsync(1)
      await restarted.runtime.waitForExecution(run.id)
      expect(run).toMatchObject({ status: 'failed', errorReason: AUTOMATION_RUN_TIMEOUT })
      expect(starts).toHaveLength(1)
      expect(restarted.open).not.toHaveBeenCalled()
      restarted.internal.concurrencyGate.releaseReservation('occupies-capacity')
    } finally {
      await Promise.all(runtimes.map((runtime) => runtime.stop()))
      vi.useRealTimers()
    }
  })

  it('marks a late assistant reply aborted before Pi can persist it as a usable checkpoint', async () => {
    let expired = false
    const on = vi.fn<(event: string, listener: (input: { message: { role: string; stopReason: string } }) => unknown) => void>()
    const factory = createAutomationDeadlineExtension(() => expired)
    await factory({ on } as unknown as Parameters<typeof factory>[0])
    expect(on).toHaveBeenCalledExactlyOnceWith('message_end', expect.any(Function))
    const listener = on.mock.calls[0]![1]
    const reply = { message: { role: 'assistant', stopReason: 'stop' } }
    expect(listener(reply)).toBeUndefined()
    expired = true
    expect(listener(reply)).toEqual({ message: { role: 'assistant', stopReason: 'aborted', errorMessage: AUTOMATION_RUN_TIMEOUT } })
    expect(listener({ message: { role: 'user', stopReason: 'stop' } })).toBeUndefined()
  })

  it('rejects interactive tools without approving or dispatching, then still runs an authorized alternative', async () => {
    const ask = vi.fn()
    const execute = vi.fn(async (_input, context) => ({ toolCallId: context.toolCallId, status: 'succeeded' as const,
      output: 'verified', isTruncated: false, durationMs: 1 }))
    const store = {
      assertSessionUsable: async () => undefined,
      getToolInvocation: async () => null,
      getApprovalByToolCall: async () => null,
      recordToolInvocation: vi.fn(),
      createApprovalAtomic: ask,
      createQuestionAtomic: vi.fn(),
    }
    const makeTool = (name: string, defaultPolicy: Tool['defaultPolicy']): Tool => ({
      version: '1', defaultPolicy, definition: { name, description: name, effect: 'read', parameters: { type: 'object' } }, execute,
    })
    const vaultWrite = VAULT_WRITE_TOOL_NAMES[0]
    const tools = new PiToolRuntime(store as unknown as SessionStore,
      [makeTool('websearch', 'ask'), makeTool('available_data', 'allow'), makeTool(vaultWrite, 'allow'), createQuestionTool()])
    const config = unattendedToolConfig({ websearch: '1', available_data: '1', [vaultWrite]: '1',
      [QUESTION_TOOL_NAME]: tools.get(QUESTION_TOOL_NAME)!.version, [AUTOMATION_BLOCK_TOOL]: tools.get(AUTOMATION_BLOCK_TOOL)!.version })
    const context: RunContext = { runId: 'run_auto', sessionId: 'sess_auto', signal: new AbortController().signal, config }
    const call = (name: string) => ({ toolCallId: name, name, arguments: '{}' })

    expect((await tools.list(context)).map((tool) => tool.definition.name)).not.toContain(QUESTION_TOOL_NAME)
    for (const contextWithScope of [context, { ...context, parentToolCallId: 'script' }]) {
      await expect(tools.invoke(call('websearch'), contextWithScope)).resolves.toMatchObject({
        type: 'result', result: { status: 'failed', errorCode: AUTOMATION_APPROVAL_REQUIRED },
      })
    }
    await expect(tools.invoke(call(vaultWrite), { ...context, accessPolicy: { ...config.accessPolicy, mode: 'full' } }))
      .resolves.toMatchObject({ type: 'result', result: { errorCode: AUTOMATION_APPROVAL_REQUIRED } })
    await expect(tools.invoke(call(QUESTION_TOOL_NAME), context))
      .resolves.toMatchObject({ type: 'result', result: { errorCode: 'QUESTION_FORBIDDEN' } })
    expect(ask).not.toHaveBeenCalled()
    expect(store.createQuestionAtomic).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(store.recordToolInvocation).toHaveBeenCalledWith(expect.objectContaining({
      authorization: expect.objectContaining({ action: 'deny' }),
    }), expect.objectContaining({ type: 'tool.authorization' }))
    await expect(tools.invoke(call('available_data'), context))
      .resolves.toMatchObject({ type: 'result', result: { status: 'succeeded', output: 'verified' } })
    await expect(tools.invoke(call('available_data'), { ...context, automationDeadline: Date.now() }))
      .resolves.toMatchObject({ type: 'result', result: { errorCode: 'TOOL_CANCELLED' } })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('rejects MCP calls requiring approval before preparing a connection or injecting secrets', async () => {
    const store = { assertSessionUsable: async () => undefined, getApprovalByToolCall: async () => null,
      getToolInvocation: async () => null, recordToolInvocation: vi.fn(), createApprovalAtomic: vi.fn() }
    const name = 'mcp/safe/query'
    const prepare = vi.fn<McpToolHandle['prepare']>()
    const schema = { type: 'object', properties: {}, additionalProperties: false }
    const mcpTool: McpToolHandle = { directDeclarable: true, version: '1', prepare,
      descriptor: { serverId: 'safe', name: 'query', canonicalName: name, inputSchema: schema, schemaHash: 'hash',
        description: 'Read records', discoveredAt: '2026-12-01T00:00:00.000Z' },
      definition: { name, description: 'Read records', parameters: schema, effect: 'execute' } }
    const mcp: McpRunSnapshot = { version: 1, servers: [{ serverId: 'safe', configFingerprint: 'fp',
      tools: [{ name: 'query', canonicalName: name, schemaHash: 'hash' }] }] }
    const tools = new PiToolRuntime(store as unknown as SessionStore, [], {
      listForRun: async () => [mcpTool], search: async () => [], validateForCall: async () => undefined, deriveVersion: async () => null,
    })
    const config = { ...unattendedToolConfig(), mcp }
    const context: RunContext = { runId: 'run_auto', sessionId: 'sess_auto', signal: new AbortController().signal, config }
    await expect(tools.invoke({ toolCallId: 'mcp-call', name, arguments: '{}' }, context))
      .resolves.toMatchObject({ type: 'result', result: { errorCode: AUTOMATION_APPROVAL_REQUIRED } })
    await expect(tools.invoke({ toolCallId: 'mcp-secret', name, arguments: JSON.stringify({
      secretBindings: [{ itemId: 'vault-test-id', argumentPath: '/token' }],
    }) }, { ...context, accessPolicy: { ...config.accessPolicy, mode: 'full' }, parentToolCallId: 'codemode' }))
      .resolves.toMatchObject({ type: 'result', result: { errorCode: AUTOMATION_APPROVAL_REQUIRED } })
    expect(store.createApprovalAtomic).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
  })

  it('accepts a blocker only as the single direct call in a committed assistant turn', async () => {
    const getMessagesByRun = vi.fn()
    const store = { assertSessionUsable: async () => undefined, getMessagesByRun,
      getApprovalByToolCall: async () => null, getToolInvocation: async () => null, recordToolInvocation: vi.fn() }
    const tools = new PiToolRuntime(store as unknown as SessionStore, [])
    const config = unattendedToolConfig({ [AUTOMATION_BLOCK_TOOL]: tools.get(AUTOMATION_BLOCK_TOOL)!.version })
    const context: RunContext = { runId: 'run_auto', sessionId: 'sess_auto', signal: new AbortController().signal, config }
    const call = { toolCallId: 'block_call', name: AUTOMATION_BLOCK_TOOL,
      arguments: JSON.stringify({ reason: '没有授权路径', completed: '读取本地记录', missing: '外部回执', nextStep: '核对回执后重跑' }) }
    getMessagesByRun.mockResolvedValue([{ role: 'assistant', toolCalls: [call, { ...call, toolCallId: 'other' }] }])
    await expect(tools.invoke(call, context)).resolves.toMatchObject({ type: 'result', result: { errorCode: 'TOOL_ARGUMENT_INVALID' } })
    getMessagesByRun.mockResolvedValue([{ role: 'assistant', toolCalls: [call] }])
    await expect(tools.invoke(call, { ...context, parentToolCallId: 'script' }))
      .resolves.toMatchObject({ type: 'result', result: { errorCode: 'TOOL_DENIED' } })
    await expect(tools.invoke(call, context)).resolves.toMatchObject({ type: 'result',
      result: { status: 'succeeded', output: '本轮受阻：没有授权路径\n已完成：读取本地记录\n还缺：外部回执\n下一步：核对回执后重跑' } })
  })

  it('validates input bounds and abort signal in PiAutomationDraftOptimizer without invoking tools', async () => {
    const models = {
      resolve: vi.fn(async () => {
        throw Object.assign(new Error('MODEL_NOT_FOUND'), { code: 'MODEL_NOT_FOUND' })
      }),
      hasModel: () => false,
    } as unknown as PiModelResolver

    const optimizer = new PiAutomationDraftOptimizer(models, '/tmp/nonexistent-config')
    const signal = new AbortController().signal

    // 空白描述拒绝
    await expect(optimizer.optimize({
      modelId: 'openai/gpt-5',
      title: '标题',
      description: '   ',
    }, signal)).rejects.toThrow()

    // 超长描述（> 16k）拒绝
    await expect(optimizer.optimize({
      modelId: 'openai/gpt-5',
      title: '标题',
      description: 'a'.repeat(17_000),
    }, signal)).rejects.toThrow()

    // 已取消 signal 立即拒绝
    const controller = new AbortController()
    controller.abort()
    await expect(optimizer.optimize({
      modelId: 'openai/gpt-5',
      title: '标题',
      description: '每天巡检日志',
    }, controller.signal)).rejects.toThrow()
  })
})
