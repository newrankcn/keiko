import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExtensionToolContext, SessionManager, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type {
  AgentCatalog,
  Approval,
  ConversationEntryStoragePort,
  Run,
  RunContext,
  RunExecutionConfig,
  RunExecutionSnapshot,
  RunFailureDiagnostic,
  RunQuestion,
  Session,
  SessionStore,
  TaskRuntime,
  Tool,
  ToolCall,
  ToolDispatch,
  ToolInvocationRecord,
  ToolResult,
  WorkspaceResolver,
} from '@keiko/protocol'
import { buildKeikoSessionKey, createSessionFileRef, DEFAULT_AGENT_LIMITS, QUESTION_TOOL_NAME } from '@keiko/protocol'
import { ApprovalExpiryScheduler } from '../src/approval-expiry-scheduler.js'
import { PiConversationStore } from '../src/conversation-store.js'
import { PiRecoveryService } from '../src/recovery.js'
import { isRunShutdownSuspendedError, RUN_SHUTDOWN_SUSPENDED_CODE } from '../src/shutdown-signal.js'
import { PiTaskRuntime } from '../src/task-runtime.js'
import { createToolNameMap } from '../src/tool-name-map.js'
import type { PiToolRuntime } from '../src/tool-runtime.js'
import legacyPiSession from './fixtures/pi-1.10-recovery.json' with { type: 'json' }

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const VALID_LOCAL_SESSION_KEY = buildKeikoSessionKey('main', 'keiko', 'desktop', 'local', 'route-1')

const LOCAL_EXECUTION: RunExecutionSnapshot = {
  version: 1,
  runtimeKey: VALID_LOCAL_SESSION_KEY,
  baseSessionKey: VALID_LOCAL_SESSION_KEY,
  origin: { kind: 'local' },
}

function makeRun(overrides: Partial<Run> = {}): Run {
  const now = '2026-12-22T00:00:00.000Z'
  return {
    id: 'run_1',
    sessionId: 'sess_1',
    agentId: 'main',
    input: 'continue task',
    status: 'running',
    execution: LOCAL_EXECUTION,
    effectiveAccessPolicy: { version: 1, mode: 'auto', rulesVersion: '1' },
    modelTurns: 1,
    createdAt: now,
    updatedAt: now,
    result: null,
    errorReason: null,
    ...overrides,
  }
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess_1',
    sessionKey: VALID_LOCAL_SESSION_KEY,
    agentId: 'main',
    projectId: null,
    workDirectory: '/tmp/keiko-test',
    modelId: 'openai/gpt-5',
    thinkingLevel: null,
    title: '恢复测试',
    mode: 'normal',
    createdAt: '2026-12-22T00:00:00.000Z',
    status: 'active',
    permissionMode: 'auto',
    ...overrides,
  }
}

function makeConfig(): RunExecutionConfig {
  return {
    agentId: 'main',
    modelId: 'openai/gpt-5',
    modelConfigFingerprint: 'fp_1',
    systemPrompt: '',
    workingDirectory: { path: '/tmp/keiko-test', workDirectory: '/tmp/keiko-test' },
    resourceAccess: {
      version: 2,
      allowedRoots: ['/tmp/keiko-test'],
      autoAllowedRoots: ['/tmp/keiko-test'],
      excludedRoots: [],
      excludedRootExceptions: [],
      enabledTools: ['read', 'write', 'bash', QUESTION_TOOL_NAME],
      toolPolicy: {},
    },
    accessPolicy: { version: 1, mode: 'auto', rulesVersion: '1' },
    execution: LOCAL_EXECUTION,
    limits: { ...DEFAULT_AGENT_LIMITS, toolTimeoutMs: 10_000 },
    toolVersions: { read: 'builtin', write: 'builtin', bash: 'builtin', [QUESTION_TOOL_NAME]: 'builtin' },
  }
}

function makeTool(name: string, effect: 'read' | 'write' | 'execute'): Tool {
  return {
    version: 'builtin',
    definition: {
      name,
      description: `${name} tool`,
      parameters: { type: 'object', properties: { path: { type: 'string' }, command: { type: 'string' } } },
      effect,
    },
    execute: async () => ({
      toolCallId: 'unused',
      status: 'succeeded',
      output: 'ok',
      isTruncated: false,
      durationMs: 1,
    }),
  }
}

function createRuntimeHarness(options: {
  runOverrides?: Partial<Run>
  invokeTool: (call: ToolCall, context: RunContext) => Promise<ToolDispatch>
  approvals?: Map<string, Approval>
  questions?: Map<string, RunQuestion>
  executionPromise?: Promise<void>
}) {
  const run = makeRun(options.runOverrides)
  const config = makeConfig()
  const invocations = new Map<string, ToolInvocationRecord>()
  const approvals = options.approvals ?? new Map<string, Approval>()
  const questions = options.questions ?? new Map<string, RunQuestion>()
  const transitions: Array<{ fromStatuses: readonly string[]; toStatus: string; eventType?: string; errorReason?: string | null }> = []
  let savedToolResultCalls = 0

  const store = {
    assertSessionUsable: vi.fn(async () => undefined),
    getRun: vi.fn(async (id: string) => (id === run.id ? { ...run } : null)),
    getRunState: vi.fn(async (id: string) => (id === run.id ? { id: run.id, status: run.status, errorReason: run.errorReason } : null)),
    getRunReopen: vi.fn(async () => null),
    getRunCancelRequest: vi.fn(async () => null),
    getToolInvocation: vi.fn(async (_runId: string, toolCallId: string) => invocations.get(toolCallId) ?? null),
    listToolInvocationsByRun: vi.fn(async () => [...invocations.values()]),
    getApproval: vi.fn(async (approvalId: string) => approvals.get(approvalId) ?? null),
    listApprovalsByRun: vi.fn(async () => [...approvals.values()]),
    getQuestion: vi.fn(async (_runId: string, questionId: string) => questions.get(questionId) ?? null),
    subscribeEvents: vi.fn(() => () => undefined),
    recordToolInvocation: vi.fn(async (record: {
      runId: string
      toolCallId: string
      parentToolCallId?: string
      name: string
      arguments: string
      status: ToolInvocationRecord['status']
      effect?: ToolInvocationRecord['effect']
    }) => {
      const now = '2026-12-22T00:00:00.000Z'
      const previous = invocations.get(record.toolCallId)
      invocations.set(record.toolCallId, {
        id: previous?.id ?? `inv_${record.toolCallId}`,
        eventId: previous?.eventId ?? `evt_${record.toolCallId}`,
        parentInvocationId: previous?.parentInvocationId ?? null,
        runId: record.runId,
        toolCallId: record.toolCallId,
        parentToolCallId: record.parentToolCallId ?? previous?.parentToolCallId ?? null,
        name: record.name,
        arguments: record.arguments,
        status: record.status,
        effect: record.effect ?? previous?.effect ?? null,
        toolVersion: 'builtin',
        ...(previous?.result ? { result: previous.result } : {}),
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
        finishedAt: previous?.finishedAt ?? null,
      })
    }),
    saveToolResultAtomic: vi.fn(async (input: { toolCallId: string; result: ToolResult }) => {
      savedToolResultCalls += 1
      const existing = invocations.get(input.toolCallId)
      if (existing) {
        existing.result = input.result
        existing.status = input.result.errorCode === 'TOOL_OUTCOME_UNKNOWN' ? 'unknown' : input.result.status
        existing.finishedAt = '2026-12-22T00:00:01.000Z'
      }
      return input.result
    }),
    cancelPendingApprovalsAtomic: vi.fn(async () => 0),
    transitionRunStatus: vi.fn(async (params: {
      fromStatuses: readonly string[]
      toStatus: Run['status']
      patch?: { errorReason?: string | null }
      event?: { type: string }
    }) => {
      if (!params.fromStatuses.includes(run.status)) return false
      run.status = params.toStatus
      if (params.patch && 'errorReason' in params.patch) run.errorReason = params.patch.errorReason ?? null
      transitions.push({
        fromStatuses: params.fromStatuses,
        toStatus: params.toStatus,
        eventType: params.event?.type,
        errorReason: run.errorReason,
      })
      return true
    }),
  } as unknown as SessionStore

  const readTool = makeTool('read', 'read')
  const writeTool = makeTool('write', 'write')
  const bashTool = makeTool('bash', 'execute')
  const questionTool = makeTool(QUESTION_TOOL_NAME, 'read')
  const toolMap = new Map<string, Tool>([
    ['read', readTool],
    ['write', writeTool],
    ['bash', bashTool],
    [QUESTION_TOOL_NAME, questionTool],
  ])

  const tools = {
    get: vi.fn((name: string) => toolMap.get(name)),
    list: vi.fn(async () => [...toolMap.values()]),
    getNames: vi.fn(() => [...toolMap.keys()]),
    invoke: vi.fn(async (call: ToolCall, context: RunContext) => {
      const def = toolMap.get(call.name)
      await store.recordToolInvocation({
        runId: context.runId,
        toolCallId: call.toolCallId,
        name: call.name,
        arguments: call.arguments,
        status: 'running',
        effect: def?.definition.effect,
      })
      return options.invokeTool(call, context)
    }),
  } as unknown as PiToolRuntime

  const runtime = new PiTaskRuntime(
    store,
    tools,
    {} as WorkspaceResolver,
    {} as AgentCatalog,
    { getSessionDir: () => '/tmp/keiko-test' } as never,
    {} as never,
  )

  const controller = new AbortController()
  let resolveExecution!: () => void
  const executionPromise = options.executionPromise ?? new Promise<void>((resolve) => {
    resolveExecution = resolve
  })
  const execution = {
    access: undefined,
    token: Symbol(run.id),
    handoff: Promise.resolve(),
    confirmHandoff: () => undefined,
    sessionId: run.sessionId,
    controller,
    promise: executionPromise,
    eventProjection: Promise.resolve(),
    inputSubmissions: new Set<Promise<void>>(),
    acceptingInputs: true,
    pendingTools: new Set<Promise<unknown>>(),
    pendingToolCallIds: new Set<string>(),
    activeToolCalls: new Map<string, { name: string; startedAt: number }>(),
    inFlightSideEffectCalls: new Set<string>(),
    waitingHumanCount: 0,
    safePointPending: false,
    nestedCalls: new Map(),
    nestedExecutions: new Set(),
    nestedLifetimes: new Map(),
    codemodeBudgets: new Map(),
    modelAttempts: new Map(),
    toolNames: createToolNameMap([...toolMap.keys()]),
    codemodeOnlyTools: new Set<string>(),
    argumentDefinitions: new Map(),
    turn: 1,
    session: { abort: vi.fn(async () => undefined) },
  }

  const internals = runtime as unknown as {
    active: Map<string, typeof execution>
    executionConfigurations: Map<string, { config: RunExecutionConfig }>
    createTools: (
      context: RunContext,
      toolNames: ReturnType<typeof createToolNameMap>,
      activeExecution: typeof execution,
    ) => Promise<Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>>
    executeCodemode: (
      currentRun: Run, activeExecution: typeof execution, definition: Pick<ToolDefinition, 'parameters' | 'execute'>,
      ...args: Parameters<ToolDefinition['execute']>
    ) => ReturnType<ToolDefinition['execute']>
    handleExecutionAbort: (currentRun: Run, activeExecution: typeof execution) => Promise<void>
    reconcileUncommittedToolResults: (manager: unknown, currentRun: Run) => Promise<void>
    resumePendingToolCalls: (manager: SessionManager, context: RunContext, toolNames: ReturnType<typeof createToolNameMap>) => Promise<void>
  }
  internals.active.set(run.id, execution)
  internals.executionConfigurations.set(run.id, { config })

  const context: RunContext = {
    runId: run.id,
    sessionId: run.sessionId,
    config,
    accessPolicy: config.accessPolicy,
    signal: controller.signal,
  }

  return {
    run,
    store,
    runtime,
    internals,
    execution,
    context,
    invocations,
    transitions,
    resolveExecution: () => resolveExecution?.(),
    getSavedToolResultCalls: () => savedToolResultCalls,
  }
}

describe('方案实施的原生输入与接续', () => {
  const target = { planId: 'plan_abcd1234-1234-4567-8abc-0123456789ab', revision: 'a'.repeat(64) }

  it.each([false, true])('原始 Pi 输入已落盘：%s；只在缺失时补齐，继续边界不会重发', async (persisted) => {
    const { run, store, runtime } = createRuntimeHarness({ invokeTool: vi.fn(), runOverrides: { input: '', planImplementation: target } })
    const internals = runtime as unknown as {
      resolvePromptInput(current: Run, source?: Pick<Run, 'input'>): Promise<string>
      prepareContinuationContext(manager: unknown, current: Run): Promise<string | undefined>
    }
    const prompt = await internals.resolvePromptInput(run)
    expect(prompt).toContain(target.planId)
    expect(prompt).toContain(target.revision)
    expect(prompt).toContain('plan_get')
    expect(await internals.resolvePromptInput(run, { input: '我自己的引导' })).toBe('我自己的引导')
    const branch: unknown[] = [{ type: 'custom', customType: 'keiko.run', data: { runId: run.id } }]
    const manager = {
      getBranch: () => branch,
      appendMessage: vi.fn((message: unknown) => { branch.push({ type: 'message', message }) }),
      appendCustomEntry: vi.fn((customType: string, data: unknown) => { branch.push({ type: 'custom', customType, data }) }),
    }
    if (persisted) branch.push({ type: 'message', message: { role: 'user', content: '原生执行提示' } })
    const saveMessageAtomic = vi.fn()
    Object.assign(store, { saveMessageAtomic, getRunReopen: async () => ({ data: { kind: 'continue', idempotencyKey: 'resume-1' } }), getEvents: async () => [] })
    const continuation = await internals.prepareContinuationContext(manager, run)
    expect(continuation).toBeTruthy()
    expect(manager.appendMessage).toHaveBeenCalledTimes(persisted ? 0 : 1)
    if (!persisted) expect(manager.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ role: 'user', content: [{ type: 'text', text: prompt }] }))
    branch.push({ type: 'custom_message', customType: 'keiko.continuation', content: continuation })
    await expect(internals.prepareContinuationContext(manager, run)).resolves.toBeUndefined()
    expect(manager.appendMessage).toHaveBeenCalledTimes(persisted ? 0 : 1)
    expect(run.input).toBe('')
    expect(saveMessageAtomic).not.toHaveBeenCalled()
  })

  it('恢复时对齐已持久化的原生回答，只补交助手消息', async () => {
    const { run, store, runtime } = createRuntimeHarness({ invokeTool: vi.fn(), runOverrides: { input: '', planImplementation: target } })
    const internals = runtime as unknown as {
      reconcilePersistedCompletion(manager: unknown, current: Run, toolNames: ReturnType<typeof createToolNameMap>): Promise<{ result: string } | null>
    }
    const saveMessageAtomic = vi.fn(async () => undefined)
    Object.assign(store, { getMessagesByRun: async () => [], saveMessageAtomic })
    const marker = { type: 'custom', customType: 'keiko.run', data: { runId: run.id } }
    const input = { type: 'message', message: { role: 'user', content: '原生执行提示' } }
    const answer = { id: 'entry_answer', type: 'message', timestamp: run.createdAt,
      message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '实施完成' }] } }
    const check = (branch: unknown[]) => internals.reconcilePersistedCompletion({ getBranch: () => branch }, run, createToolNameMap([]))
    await expect(check([input, answer, marker])).resolves.toBeNull()
    expect(saveMessageAtomic).not.toHaveBeenCalled()
    await expect(check([marker, input, answer])).resolves.toEqual({ result: '实施完成' })
    expect(saveMessageAtomic).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ role: 'assistant', content: '实施完成' }),
      expect.objectContaining({ type: 'message.committed' }), { requireNative: true })
  })

  it('并发同键共享一次核版；修订变化后同键仍取原 Run，换目标或改发聊天必须冲突', async () => {
    const { runtime, store, run } = createRuntimeHarness({ invokeTool: vi.fn(), runOverrides: { input: '', planImplementation: target } })
    const session = makeSession({ mode: 'plan' })
    const internals = runtime as unknown as {
      options: { plans?: { get: () => Promise<{ id: string; revision: string }> } }
      prepareAndCreateRun: (input: unknown, current: Session) => Promise<{ runId: string; sessionId: string; status: string }>
    }
    Object.assign(store, { getSession: async () => session })
    Object.assign(runtime, { agents: { get: () => ({ id: session.agentId }) } })
    const read = vi.fn(async () => ({ id: target.planId, revision: target.revision }))
    internals.options.plans = { get: read }
    const create = vi.spyOn(internals, 'prepareAndCreateRun').mockResolvedValue({ runId: run.id, sessionId: run.sessionId, status: 'pending' })
    const input = { input: '', sessionId: session.id, execution: run.execution, planImplementation: target, idempotencyKey: 'once' }
    read.mockRejectedValueOnce(Object.assign(new Error('计划不存在'), { code: 'PLAN_NOT_FOUND' }))
    await expect(runtime.start(input)).rejects.toMatchObject({ code: 'PLAN_NOT_FOUND' })
    await expect(runtime.start({ ...input, planImplementation: { ...target, revision: 'b'.repeat(64) } })).rejects.toMatchObject({ code: 'PLAN_VERSION_CONFLICT' })
    expect(create).not.toHaveBeenCalled()
    const results = await Promise.all([runtime.start(input), runtime.start(input)])
    expect(results.map((result) => result.runId)).toEqual([run.id, run.id])
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0]?.[1].mode).toBe('normal')
    expect(session.mode).toBe('plan')
    read.mockRejectedValue(new Error('计划已删除'))
    await expect(runtime.start(input)).resolves.toMatchObject({ runId: run.id })
    await expect(runtime.start({ ...input, planImplementation: { ...target, revision: 'b'.repeat(64) } })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
    await expect(runtime.start({ ...input, planImplementation: undefined, input: '普通聊天' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
    expect(read).toHaveBeenCalledTimes(3)
  })
})

describe('ApprovalExpiryScheduler', () => {
  it('fires on deadline, honors cancel/stop/reset, and segments deadlines beyond 24 days', async () => {
    vi.useFakeTimers()
    let now = Date.parse('2026-12-22T00:00:00.000Z')
    const expired: Array<{ runId: string; approvalId: string }> = []
    const scheduler = new ApprovalExpiryScheduler(async (entry) => {
      expired.push(entry)
    }, () => now)

    scheduler.schedule('run-1', 'appr-1', new Date(now + 5_000).toISOString())
    scheduler.schedule('run-2', 'appr-2', new Date(now + 10_000).toISOString())
    expect(scheduler.size).toBe(2)

    scheduler.cancel('appr-2')
    expect(scheduler.size).toBe(1)

    now += 5_000
    await vi.advanceTimersByTimeAsync(5_000)
    expect(expired).toEqual([{ runId: 'run-1', approvalId: 'appr-1' }])
    expect(scheduler.size).toBe(0)

    // 超过 24 天（2_000_000_000ms）的长有效期分段调度不发生 32-bit 溢出提前触发
    const longMs = 2_500_000_000
    scheduler.schedule('run-long', 'appr-long', new Date(now + longMs).toISOString())
    now += 2_000_000_000
    await vi.advanceTimersByTimeAsync(2_000_000_000)
    expect(expired).toHaveLength(1)
    now += 500_000_000
    await vi.advanceTimersByTimeAsync(500_000_000)
    expect(expired).toEqual([
      { runId: 'run-1', approvalId: 'appr-1' },
      { runId: 'run-long', approvalId: 'appr-long' },
    ])

    // stop 后屏蔽新登记，reset 后可再次使用
    scheduler.stop()
    scheduler.schedule('run-ignored', 'appr-ignored', new Date(now + 100).toISOString())
    expect(scheduler.size).toBe(0)
    scheduler.reset()
    scheduler.schedule('run-after-reset', 'appr-after-reset', new Date(now + 100).toISOString())
    expect(scheduler.size).toBe(1)
    scheduler.stop()
  })
})

describe('PiTaskRuntime 脚本失败后的接续', () => {
  const nativeError = 'Script error:\nSyntaxError: unexpected token\n    at codemode.js:1:23\n\nNo tool calls were made.'

  // 模拟 Pi 返回空调用列表，独立验证宿主对持久子调用的复核和 Run 的收口行为。
  async function scriptFailure(harness: ReturnType<typeof createRuntimeHarness>) {
    const definition = {
      parameters: Type.Object({ code: Type.String() }),
      execute: vi.fn(async () => ({ content: [{ type: 'text' as const, text: nativeError }], details: { calls: [] }, isError: true })),
    }
    const ctx = { sessionManager: { getBranch: () => [] } } as unknown as ExtensionToolContext
    const result = await harness.internals.executeCodemode(harness.run, harness.execution, definition, 'script', { code: 'return )' },
      undefined, undefined, ctx)
    expect(definition.execute).toHaveBeenCalledTimes(1)
    return result
  }

  it('保留原始错误并返回模型，只有收到新的直接调用才补做失败步骤', async () => {
    const invokeTool = vi.fn(async (call: ToolCall): Promise<ToolDispatch> => ({
      type: 'result', result: { toolCallId: call.toolCallId, status: 'succeeded', output: 'ok', isTruncated: false, durationMs: 1 },
    }))
    const harness = createRuntimeHarness({ invokeTool })
    const result = await scriptFailure(harness)
    expect(result.isError).toBe(true)
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining('Prefer a direct tool call') },
      { type: 'text', text: nativeError },
    ])
    expect(harness.invocations.get('script')?.result).toMatchObject({
      errorCode: 'CODEMODE_SYNTAX_ERROR', status: 'failed', output: expect.stringContaining(nativeError),
    })
    expect(invokeTool).not.toHaveBeenCalled()
    expect(harness.run.status).toBe('running')
    expect(harness.execution.controller.signal.aborted).toBe(false)

    const defs = await harness.internals.createTools(harness.context, harness.execution.toolNames, harness.execution)
    await defs.find((item) => item.name === 'read')!.execute('direct', { path: 'a.txt' }, undefined, undefined, undefined)
    expect(invokeTool).toHaveBeenCalledTimes(1)
    expect(harness.invocations.get('direct')).toMatchObject({ runId: harness.run.id, parentToolCallId: null, status: 'succeeded' })
    expect([...harness.invocations.keys()]).toEqual(['script', 'direct'])
  })

  it.each([
    ['succeeded', 'CODEMODE_EXECUTION_FAILED', 'running'],
    ['unknown', 'TOOL_OUTCOME_UNKNOWN', 'failed'],
  ] as const)('已有 %s 子调用时不追加无调用的恢复提示', async (status, errorCode, runStatus) => {
    const harness = createRuntimeHarness({ invokeTool: vi.fn() })
    harness.invocations.set('child', {
      id: 'child', eventId: '1', parentInvocationId: 'inv_script', parentToolCallId: 'script', toolCallId: 'child',
      runId: harness.run.id, name: 'write', arguments: '{}', toolVersion: 'builtin', effect: 'write', status,
      createdAt: harness.run.createdAt, updatedAt: harness.run.createdAt,
      result: { toolCallId: 'child', status: status === 'unknown' ? 'failed' : 'succeeded', output: '',
        errorCode: status === 'unknown' ? 'TOOL_OUTCOME_UNKNOWN' : undefined, isTruncated: false, durationMs: 1 },
    })
    await scriptFailure(harness)
    expect(harness.invocations.get('script')?.result).toMatchObject({ errorCode, output: nativeError })
    expect(harness.run.status).toBe(runStatus)
  })
})

describe('PiTaskRuntime safe-point drain and shutdown preservation', () => {
  it('lets a short in-flight write tool commit within safe-point drain and blocks subsequent tool dispatch', async () => {
    let releaseWrite!: () => void
    const writeStarted = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })
    let finishWrite!: () => void
    const writeDone = new Promise<void>((resolve) => {
      finishWrite = resolve
    })

    const harness = createRuntimeHarness({
      invokeTool: async (call) => {
        if (call.name === 'write') {
          releaseWrite()
          await writeDone
          return {
            type: 'result',
            result: { toolCallId: call.toolCallId, status: 'succeeded', output: 'written', isTruncated: false, durationMs: 20 },
          }
        }
        return {
          type: 'result',
          result: { toolCallId: call.toolCallId, status: 'succeeded', output: 'ok', isTruncated: false, durationMs: 5 },
        }
      },
    })

    const defs = await harness.internals.createTools(harness.context, harness.execution.toolNames, harness.execution)
    const writeDef = defs.find((item) => item.name === 'write')!
    const writePromise = writeDef.execute('call_write_short', { path: 'a.txt' }, undefined, undefined, undefined)
    await writeStarted

    // 工具正在物理写入中：activeWork 准确统计 1 个在途副作用工具
    expect(harness.runtime.getActiveWorkSummary()).toEqual({
      activeExecutions: 1,
      preparingOperations: 0,
      sideEffectingTools: 1,
    })

    // 进入安全检查点软排空：不粗暴中止正在写入的工具，只标记 safePointPending
    const drainPromise = harness.runtime.waitForSafePointDrain(5_000)
    expect(harness.execution.controller.signal.aborted).toBe(false)
    expect(harness.execution.safePointPending).toBe(true)

    // 写入工具在宽限期内自然完成并正式落库
    finishWrite()
    await writePromise
    expect(harness.invocations.get('call_write_short')?.status).toBe('succeeded')
    expect(harness.runtime.getActiveWorkSummary().sideEffectingTools).toBe(0)

    // 软排空状态下后续工具分发会被安全检查点哨兵拦下，不落库 TOOL_CANCELLED
    await expect(
      writeDef.execute('call_write_next', { path: 'b.txt' }, undefined, undefined, undefined),
    ).rejects.toSatisfy((error: unknown) => isRunShutdownSuspendedError(error))
    expect(harness.invocations.has('call_write_next')).toBe(false)

    // 执行器自然退出后 waitForSafePointDrain 返回 true
    harness.resolveExecution()
    await expect(drainPromise).resolves.toBe(true)
  })

  it('returns false from waitForSafePointDrain when a long side-effecting tool exceeds the grace window', async () => {
    vi.useFakeTimers()
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })

    const harness = createRuntimeHarness({
      invokeTool: async () => {
        markStarted()
        return new Promise<ToolDispatch>(() => {
          // 模拟长耗时命令在软排空宽限期内无法退出。
        })
      },
    })

    const defs = await harness.internals.createTools(harness.context, harness.execution.toolNames, harness.execution)
    const bashDef = defs.find((item) => item.name === 'bash')!
    void bashDef.execute('call_bash_long', { command: 'sleep 999' }, undefined, undefined, undefined).catch(() => undefined)
    await started

    const drainPromise = harness.runtime.waitForSafePointDrain(100)
    await vi.advanceTimersByTimeAsync(100)
    await expect(drainPromise).resolves.toBe(false)
    expect(harness.execution.controller.signal.aborted).toBe(false)
    harness.resolveExecution()
  })

  it('does not persist TOOL_CANCELLED when a read-only tool is aborted by shutdown', async () => {
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })

    const harness = createRuntimeHarness({
      invokeTool: async (call, ctx) => {
        markStarted()
        return new Promise<ToolDispatch>((resolve) => {
          ctx.signal.addEventListener('abort', () => {
            resolve({
              type: 'result',
              result: {
                toolCallId: call.toolCallId,
                status: 'failed',
                output: 'Tool execution cancelled',
                errorCode: 'TOOL_CANCELLED',
                isTruncated: false,
                durationMs: 10,
              },
            })
          }, { once: true })
        })
      },
    })

    const defs = await harness.internals.createTools(harness.context, harness.execution.toolNames, harness.execution)
    const readDef = defs.find((item) => item.name === 'read')!
    const readPromise = readDef.execute('call_read_1', { path: 'README.md' }, undefined, undefined, undefined)
    await started

    // 只读工具不计入有副作用工具；进入软排空时直接中止等待
    expect(harness.runtime.getActiveWorkSummary().sideEffectingTools).toBe(0)
    harness.runtime.enterSafePointDrain()
    await expect(readPromise).rejects.toSatisfy((error: unknown) => isRunShutdownSuspendedError(error))
    expect(harness.getSavedToolResultCalls()).toBe(0)
    expect(harness.invocations.get('call_read_1')?.result).toBeUndefined()
  })

  it('preserves waiting_approval and waiting_input on shutdown without writing TOOL_CANCELLED or interrupted', async () => {
    const approval: Approval = {
      id: 'appr_1',
      runId: 'run_1',
      toolCallId: 'call_write_appr',
      toolName: 'write',
      argumentsSummary: 'path=a.txt',
      status: 'pending',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      resolvedAt: null,
    }
    let enteredApprovalWait!: () => void
    const approvalWaiting = new Promise<void>((resolve) => {
      enteredApprovalWait = resolve
    })

    const approvalHarness = createRuntimeHarness({
      runOverrides: { status: 'running' },
      approvals: new Map([[approval.id, approval]]),
      invokeTool: async () => {
        enteredApprovalWait()
        return { type: 'approval_required', approvalId: approval.id, approval }
      },
    })

    const defs = await approvalHarness.internals.createTools(
      approvalHarness.context,
      approvalHarness.execution.toolNames,
      approvalHarness.execution,
    )
    const writeDef = defs.find((item) => item.name === 'write')!
    const approvalPromise = writeDef.execute('call_write_appr', { path: 'a.txt' }, undefined, undefined, undefined)
    await approvalWaiting
    await Promise.resolve()

    // 审批等待期不视为在途副作用，进入排空时立即释放内存等待器
    await vi.waitFor(() => expect(approvalHarness.execution.waitingHumanCount).toBe(1))
    expect(approvalHarness.runtime.getActiveWorkSummary().sideEffectingTools).toBe(0)
    approvalHarness.runtime.enterSafePointDrain()
    await expect(approvalPromise).rejects.toSatisfy((error: unknown) => isRunShutdownSuspendedError(error))
    expect(approvalHarness.getSavedToolResultCalls()).toBe(0)

    await approvalHarness.internals.handleExecutionAbort(approvalHarness.run, approvalHarness.execution)
    expect(approvalHarness.run.status).toBe('waiting_approval')
    // 只有进入等待态时的 running -> waiting_approval 转换，停机时未降级为 interrupted
    expect(approvalHarness.transitions.map((item) => item.toStatus)).toEqual(['waiting_approval'])

    // 同样校验 waiting_input 提问等待态在停机时保持 waiting_input 且不落库取消
    const question: RunQuestion = {
      id: 'q_1',
      runId: 'run_1',
      toolCallId: 'call_q_1',
      questions: [{ id: 'q1', header: '选择', prompt: '继续吗？', kind: 'single', options: [{ id: 'yes', label: '是' }] }],
      status: 'pending',
      answers: null,
      createdAt: '2026-12-22T00:00:00.000Z',
      resolvedAt: null,
    }
    let enteredQuestionWait!: () => void
    const questionWaiting = new Promise<void>((resolve) => {
      enteredQuestionWait = resolve
    })
    const questionHarness = createRuntimeHarness({
      runOverrides: { status: 'waiting_input' },
      questions: new Map([[question.id, question]]),
      invokeTool: async () => {
        enteredQuestionWait()
        return { type: 'input_required', question }
      },
    })
    const qDefs = await questionHarness.internals.createTools(
      questionHarness.context,
      questionHarness.execution.toolNames,
      questionHarness.execution,
    )
    const qDef = qDefs.find((item) => item.name === QUESTION_TOOL_NAME)!
    const qPromise = qDef.execute('call_q_1', {}, undefined, undefined, undefined)
    await questionWaiting
    await vi.waitFor(() => expect(questionHarness.execution.waitingHumanCount).toBe(1))

    questionHarness.runtime.enterSafePointDrain()
    await expect(qPromise).rejects.toSatisfy((error: unknown) => isRunShutdownSuspendedError(error))
    expect(questionHarness.getSavedToolResultCalls()).toBe(0)
    await questionHarness.internals.handleExecutionAbort(questionHarness.run, questionHarness.execution)
    expect(questionHarness.run.status).toBe('waiting_input')
    expect(questionHarness.transitions).toHaveLength(0)
  })

  it('strips temporary Pi toolResult placeholders that have no committed SQLite result or contain shutdown sentinel', async () => {
    const harness = createRuntimeHarness({
      invokeTool: async () => ({
        type: 'result',
        result: { toolCallId: 'unused', status: 'succeeded', output: 'ok', isTruncated: false, durationMs: 1 },
      }),
    })
    // call_committed 已落库正式结果；call_uncommitted 无正式结果
    await harness.store.recordToolInvocation({
      runId: harness.run.id,
      toolCallId: 'call_committed',
      name: 'write',
      arguments: '{}',
      status: 'succeeded',
    })
    await harness.store.saveToolResultAtomic({
      runId: harness.run.id,
      toolCallId: 'call_committed',
      result: { toolCallId: 'call_committed', status: 'succeeded', output: 'done', isTruncated: false, durationMs: 5 },
    })
    await harness.store.recordToolInvocation({
      runId: harness.run.id,
      toolCallId: 'call_uncommitted',
      name: 'read',
      arguments: '{}',
      status: 'running',
    })

    const edited: string[] = []
    const fakeManager = {
      getBranch: () => [
        { id: 'entry_marker', type: 'custom', customType: 'keiko.run', data: { runId: harness.run.id } },
        { id: 'entry_committed', type: 'message' },
        { id: 'entry_uncommitted', type: 'message' },
        { id: 'entry_sentinel', type: 'message' },
      ],
      buildSessionProjection: () => ({
        entries: [
          {
            sourceEntry: { id: 'entry_committed' },
            messages: [{ role: 'toolResult', toolCallId: 'call_committed', isError: false, content: [{ type: 'text', text: 'done' }] }],
          },
          {
            sourceEntry: { id: 'entry_uncommitted' },
            messages: [{ role: 'toolResult', toolCallId: 'call_uncommitted', isError: true, content: [{ type: 'text', text: 'aborted' }] }],
          },
          {
            sourceEntry: { id: 'entry_sentinel' },
            messages: [{ role: 'toolResult', toolCallId: 'call_unrecorded', isError: true, content: [{ type: 'text', text: RUN_SHUTDOWN_SUSPENDED_CODE }] }],
          },
        ],
      }),
      appendContextEdit: (entryId: string) => {
        edited.push(entryId)
      },
    }

    await harness.internals.reconcileUncommittedToolResults(fakeManager, harness.run)
    expect(edited).toEqual(['entry_uncommitted', 'entry_sentinel'])
  })
})

describe('使用 Pi 1.10 落盘 Entry 恢复同一 Run', () => {
  it.each(['approved', 'unknown', 'truncated', 'codemode-only', 'file-ref'] as const)('从 %s 检查点恢复', async (checkpoint) => {
    const toolCallId = 'call_pending'
    const mcpName = 'mcp/sales/query'
    const fileRef = createSessionFileRef('fil_01234567-89ab-4cde-8f01-23456789abcd', 200_000)
    const fileDelivery = JSON.stringify({ fileRef, text: '独立说明' })
    const args = JSON.stringify({ path: 'out.md', content: 'fixture' })
    const approval: Approval = {
      id: 'appr_legacy', runId: 'run_1', toolCallId, toolName: 'write', argumentsSummary: args,
      status: 'approved', createdAt: '2026-12-22T00:00:00.000Z', expiresAt: '2026-12-22T00:05:00.000Z',
      resolvedAt: '2026-12-22T00:01:00.000Z',
    }
    const invokeTool = vi.fn(async (call: ToolCall): Promise<ToolDispatch> => ({
      type: 'result', result: { toolCallId: call.toolCallId, output: 'written', status: 'succeeded', isTruncated: false, durationMs: 1 },
    }))
    if (checkpoint === 'approved') invokeTool.mockResolvedValueOnce({ type: 'approval_required', approvalId: approval.id, approval })
    const harness = createRuntimeHarness({ invokeTool, approvals: new Map([[approval.id, approval]]) })
    const { run, store, internals, context, execution } = harness
    if (checkpoint === 'codemode-only') execution.codemodeOnlyTools.add('write')
    const rows = structuredClone(legacyPiSession.entries).map((entry, index) => ({
      entry, sourceRef: String(index + 1), runId: run.id,
    }))
    if (checkpoint === 'truncated' || checkpoint === 'file-ref') {
      const assistant = rows.find(({ entry }) => entry.message?.role === 'assistant')!.entry.message!
      if (checkpoint === 'truncated') assistant.stopReason = 'length'
      else {
        execution.toolNames = createToolNameMap(['read', mcpName])
        assistant.content.find((block) => block.type === 'toolCall' && block.id === toolCallId)!.name = execution.toolNames.toProvider(mcpName)
      }
    }
    const conversation = new PiConversationStore({
      session: () => ({ id: run.sessionId, createdAt: run.createdAt }),
      readContextWatermark: () => ({
        latestRowId: rows.at(-1)?.sourceRef ?? null,
        leafRowId: rows.at(-1)?.sourceRef ?? null,
        leafEntryId: rows.at(-1)?.entry.id ?? null,
      }),
      readContextWindow: () => ({
        latestRowId: rows.at(-1)?.sourceRef ?? null,
        leafRowId: rows.at(-1)?.sourceRef ?? null,
        leafEntryId: rows.at(-1)?.entry.id ?? null,
        boundaryRowId: rows[0]?.sourceRef ?? null,
        truncated: false,
        prefixEntries: [],
        entries: rows,
      }),
      readEntriesAfter: () => [],
      saveContextAnchor: () => undefined,
      readBranchRange: () => [],
    } as unknown as ConversationEntryStoragePort)
    const manager = await conversation.open({ id: run.sessionId, agentId: run.agentId }, context.config.workingDirectory.path!, run.id)
    await store.recordToolInvocation({
      runId: run.id, toolCallId: 'call_saved', name: 'read', arguments: '{"path":"notes.md"}', status: 'succeeded',
    })
    await store.saveToolResultAtomic({ runId: run.id, toolCallId: 'call_saved', result: {
      toolCallId: 'call_saved', output: 'committed content', status: 'succeeded', isTruncated: false, durationMs: 1,
    } })
    if (checkpoint === 'approved' || checkpoint === 'unknown') {
      await store.recordToolInvocation({
        runId: run.id, toolCallId, name: 'write', arguments: args,
        status: checkpoint === 'approved' ? 'waiting_approval' : 'running', effect: 'write',
      })
    } else if (checkpoint === 'file-ref') {
      await store.recordToolInvocation({ runId: run.id, toolCallId, name: mcpName, arguments: args, status: 'succeeded', effect: 'execute' })
      await store.saveToolResultAtomic({ runId: run.id, toolCallId, result: { toolCallId, output: fileDelivery, fileRef,
        status: 'succeeded', isTruncated: false, durationMs: 1 } })
      // 保留 Pi 的停机占位；只能由已提交引用取代，不能重调 MCP。
    } else {
      // 没有进入宿主执行的调用没有正式工具结果。
      manager.appendContextEdit('cc72ff0a', null)
    }

    await internals.reconcileUncommittedToolResults(manager, run)
    const resume = () => internals.resumePendingToolCalls(manager, context, execution.toolNames)
    if (checkpoint === 'unknown') {
      await expect(resume()).rejects.toMatchObject({ code: 'TOOL_OUTCOME_UNKNOWN' })
    } else {
      await resume()
    }

    expect(manager.sessionId).toBe(run.sessionId)
    const history = manager.buildSessionContext().messages
    expect(history.filter((message) => message.role === 'user')).toHaveLength(1)
    const results = history.filter((message) => message.role === 'toolResult')
    expect(results.filter((message) => message.toolCallId === 'call_saved')).toMatchObject([
      { content: [{ type: 'text', text: 'committed content' }], isError: false },
    ])
    expect(results.some((message) => JSON.stringify(message.content).includes('shutdown placeholder'))).toBe(false)
    if (checkpoint === 'approved') {
      expect(invokeTool).toHaveBeenCalledTimes(2)
      expect(invokeTool.mock.calls.map(([{ toolCallId, name, arguments: parameters }]) => ({ toolCallId, name, arguments: parameters })))
        .toEqual(Array.from({ length: 2 }, () => ({ toolCallId, name: 'write', arguments: args })))
      expect(store.transitionRunStatus).toHaveBeenCalledWith(expect.objectContaining({
        runId: run.id, toStatus: 'waiting_approval', event: expect.objectContaining({ data: expect.objectContaining({ approvalId: approval.id }) }),
      }))
      expect(results.filter((message) => message.toolCallId === toolCallId)).toMatchObject([
        { content: [{ type: 'text', text: 'written' }], isError: false },
      ])
    } else {
      expect(invokeTool).not.toHaveBeenCalled()
    }
    if (checkpoint === 'file-ref') {
      expect(results.filter((message) => message.toolCallId === toolCallId)).toMatchObject([
        { content: [{ type: 'text', text: fileDelivery }], details: { fileRef }, isError: false },
      ])
    }
    if (checkpoint === 'truncated') expect(harness.invocations.get(toolCallId)?.result?.errorCode).toBe('TOOL_ARGUMENT_INVALID')
    if (checkpoint === 'codemode-only') expect(harness.invocations.get(toolCallId)?.result?.errorCode).toBe('TOOL_DENIED')
  })
})

describe('PiRecoveryService two-phase startup recovery', () => {
  function createRecoveryFixture(input: {
    runs: Run[]
    sessions?: Map<string, Session>
    approvals?: Map<string, Approval[]>
    pendingQuestions?: Map<string, RunQuestion | null>
    questionByToolCall?: Map<string, RunQuestion | null>
    invocations?: Map<string, ToolInvocationRecord[]>
    throwingRunIds?: Set<string>
    now?: () => number
  }) {
    const runMap = new Map(input.runs.map((item) => [item.id, { ...item }]))
    const sessions = input.sessions ?? new Map(input.runs.map((item) => [
      item.sessionId,
      makeSession({ id: item.sessionId, sessionKey: item.execution.baseSessionKey }),
    ]))
    const approvalsByRun = input.approvals ?? new Map<string, Approval[]>()
    const approvalById = new Map<string, Approval>()
    for (const list of approvalsByRun.values()) {
      for (const approval of list) approvalById.set(approval.id, { ...approval })
    }
    const resumedOrder: string[] = []
    const diagnostics: RunFailureDiagnostic[] = []
    const transitionedStatuses: Array<{ runId: string; toStatus: Run['status']; errorReason?: string | null }> = []

    const store = {
      listActiveRuns: vi.fn(async () => [...runMap.values()]),
      assertSessionUsable: vi.fn(async (sessionId: string) => {
        const match = [...runMap.values()].find((item) => item.sessionId === sessionId)
        if (match && input.throwingRunIds?.has(match.id)) {
          throw Object.assign(new Error('Simulated corrupt DB row'), { code: 'CORRUPT_ROW' })
        }
      }),
      getRun: vi.fn(async (runId: string) => {
        const item = runMap.get(runId)
        return item ? { ...item } : null
      }),
      getSession: vi.fn(async (sessionId: string) => sessions.get(sessionId) ?? null),
      getRunReopen: vi.fn(async () => null),
      getRunCancelRequest: vi.fn(async () => null),
      listToolInvocationsByRun: vi.fn(async (runId: string) => input.invocations?.get(runId) ?? []),
      listApprovalsByRun: vi.fn(async (runId: string) =>
        (approvalsByRun.get(runId) ?? []).map((item) => approvalById.get(item.id) ?? item)),
      getApproval: vi.fn(async (approvalId: string) => approvalById.get(approvalId) ?? null),
      expireApprovalAtomic: vi.fn(async (approvalId: string, resolvedAt: string) => {
        const existing = approvalById.get(approvalId)
        if (!existing || existing.status !== 'pending') return existing ?? null
        existing.status = 'expired'
        existing.resolvedAt = resolvedAt
        return { ...existing }
      }),
      cancelPendingApprovalsAtomic: vi.fn(async () => 0),
      getPendingQuestionByRun: vi.fn(async (runId: string) => input.pendingQuestions?.get(runId) ?? null),
      getQuestionByToolCall: vi.fn(async (_runId: string, toolCallId: string) =>
        input.questionByToolCall?.get(toolCallId) ?? null),
      getMessagesByRun: vi.fn(async () => []),
      saveToolResultAtomic: vi.fn(async (arg: { result: ToolResult }) => arg.result),
      transitionRunStatus: vi.fn(async (params: {
        runId: string
        fromStatuses: readonly string[]
        toStatus: Run['status']
        patch?: { errorReason?: string | null }
      }) => {
        const target = runMap.get(params.runId)
        if (!target || !params.fromStatuses.includes(target.status)) return false
        target.status = params.toStatus
        if (params.patch && 'errorReason' in params.patch) target.errorReason = params.patch.errorReason ?? null
        transitionedStatuses.push({ runId: params.runId, toStatus: params.toStatus, errorReason: target.errorReason })
        return true
      }),
    } as unknown as SessionStore

    const runtime = {
      resume: vi.fn(async (runId: string) => {
        resumedOrder.push(runId)
        return { id: runId, sessionId: runMap.get(runId)?.sessionId ?? '', status: 'running' }
      }),
    } as unknown as TaskRuntime

    const agents = {
      get: vi.fn(() => ({
        id: 'main',
        name: 'Main',
        accessPolicy: { version: 1, mode: 'auto', rulesVersion: '1' },
      })),
    } as unknown as AgentCatalog

    const tools = { get: () => undefined } as unknown as PiToolRuntime
    const recovery = new PiRecoveryService(
      store,
      runtime,
      agents,
      tools,
      undefined,
      (diagnostic) => diagnostics.push(diagnostic),
      input.now,
    )

    return { recovery, store, runtime, runMap, approvalById, resumedOrder, diagnostics, transitionedStatuses }
  }

  it('preserves waiting_input zero-overhead and queues answered questions for resume', async () => {
    const waitingRun = makeRun({ id: 'run_q_wait', sessionId: 'sess_q_wait', status: 'waiting_input' })
    const answeredRun = makeRun({ id: 'run_q_ans', sessionId: 'sess_q_ans', status: 'waiting_input' })
    const pendingQuestion: RunQuestion = {
      id: 'q_wait',
      runId: waitingRun.id,
      toolCallId: 'call_q_wait',
      questions: [{ id: 'q1', header: '确认', prompt: '继续？', kind: 'single', options: [{ id: 'a', label: 'A' }] }],
      status: 'pending',
      answers: null,
      createdAt: '2026-12-22T00:00:00.000Z',
      resolvedAt: null,
    }
    const answeredQuestion: RunQuestion = {
      ...pendingQuestion,
      id: 'q_ans',
      runId: answeredRun.id,
      toolCallId: 'call_q_ans',
      status: 'answered',
      answers: [{ questionId: 'q1', selectedOptionIds: ['a'], text: 'A' }],
      resolvedAt: '2026-12-22T00:01:00.000Z',
    }
    const fixture = createRecoveryFixture({
      runs: [waitingRun, answeredRun],
      pendingQuestions: new Map([
        [waitingRun.id, pendingQuestion],
        [answeredRun.id, null],
      ]),
      questionByToolCall: new Map([['call_q_ans', answeredQuestion]]),
      invocations: new Map([
        [answeredRun.id, [{
          id: 'inv_q_ans',
          eventId: 'evt_q_ans',
          parentInvocationId: null,
          runId: answeredRun.id,
          toolCallId: 'call_q_ans',
          parentToolCallId: null,
          name: QUESTION_TOOL_NAME,
          arguments: '{}',
          status: 'running',
          effect: 'read',
          toolVersion: 'builtin',
          createdAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z',
          finishedAt: null,
        }]],
      ]),
    })

    const prepared = await fixture.recovery.prepareStartupRecovery()
    expect(prepared.report.preservedWaitingInputRuns).toEqual(['run_q_wait'])
    expect(prepared.resumeQueue).toEqual(['run_q_ans'])
    expect(fixture.runtime.resume).not.toHaveBeenCalled()

    await fixture.recovery.dispatchStartupResumes(prepared.resumeQueue)
    expect(fixture.resumedOrder).toEqual(['run_q_ans'])
  })

  it('preserves waiting_approval, auto-expires via ApprovalExpiryScheduler, and supports cancellation', async () => {
    vi.useFakeTimers()
    let now = Date.parse('2026-12-22T00:00:00.000Z')
    const runExpire = makeRun({ id: 'run_appr_expire', sessionId: 'sess_1', status: 'waiting_approval' })
    const runCancelTimer = makeRun({ id: 'run_appr_decide', sessionId: 'sess_2', status: 'waiting_approval' })
    const apprExpire: Approval = {
      id: 'appr_expire',
      runId: runExpire.id,
      toolCallId: 'call_1',
      toolName: 'write',
      argumentsSummary: 'a.txt',
      status: 'pending',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 10_000).toISOString(),
      resolvedAt: null,
    }
    const apprDecide: Approval = {
      ...apprExpire,
      id: 'appr_decide',
      runId: runCancelTimer.id,
      toolCallId: 'call_2',
      expiresAt: new Date(now + 15_000).toISOString(),
    }
    const makeInv = (runId: string, toolCallId: string): ToolInvocationRecord => ({
      id: `inv_${toolCallId}`,
      eventId: `evt_${toolCallId}`,
      parentInvocationId: null,
      runId,
      toolCallId,
      parentToolCallId: null,
      name: 'write',
      arguments: '{}',
      status: 'pending',
      effect: 'write',
      toolVersion: 'builtin',
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      finishedAt: null,
    })

    const fixture = createRecoveryFixture({
      runs: [runExpire, runCancelTimer],
      approvals: new Map([
        [runExpire.id, [apprExpire]],
        [runCancelTimer.id, [apprDecide]],
      ]),
      invocations: new Map([
        [runExpire.id, [makeInv(runExpire.id, 'call_1')]],
        [runCancelTimer.id, [makeInv(runCancelTimer.id, 'call_2')]],
      ]),
      now: () => now,
    })

    const prepared = await fixture.recovery.prepareStartupRecovery()
    expect(prepared.report.preservedWaitingApprovalRuns).toEqual(['run_appr_decide', 'run_appr_expire'])
    expect(prepared.resumeQueue).toEqual([])
    expect(fixture.recovery.scheduledApprovalExpiryCount).toBe(2)

    // 操作者提前审批第二个任务，取消其定时器
    fixture.recovery.cancelScheduledApprovalExpiry('appr_decide')
    expect(fixture.recovery.scheduledApprovalExpiryCount).toBe(1)

    // 推进至首个审批到期，自动收口为 APPROVAL_TIMEOUT
    now += 10_000
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fixture.approvalById.get('appr_expire')?.status).toBe('expired')
    expect(fixture.runMap.get('run_appr_expire')?.status).toBe('failed')
    expect(fixture.runMap.get('run_appr_expire')?.errorReason).toBe('APPROVAL_TIMEOUT')

    // 第二个审批因已取消定时器，不会被误过期
    now += 10_000
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fixture.approvalById.get('appr_decide')?.status).toBe('pending')
    expect(fixture.runMap.get('run_appr_decide')?.status).toBe('waiting_approval')
    await fixture.recovery.stop()
  })

  it('只恢复已确认的扩展工具结果；未进入执行的审批不跨实例，未确认的写入不重放', async () => {
    const waiting = makeRun({ id: 'run_ext_wait', sessionId: 'sess_ext_wait', status: 'waiting_approval' })
    const inFlight = makeRun({ id: 'run_ext_write', sessionId: 'sess_ext_write' })
    const confirmed = makeRun({ id: 'run_ext_confirmed', sessionId: 'sess_ext_confirmed' })
    const invocation = (run: Run, status: ToolInvocationRecord['status']): ToolInvocationRecord => ({
      id: `call_${run.id}`, eventId: '1', runId: run.id, parentInvocationId: null, toolCallId: 'tool_ext',
      name: 'ext/%40example%2Fsample/change', toolVersion: '1.0.0', effect: 'write', arguments: '{}', status,
      extensionProvider: { kind: 'extension', extensionId: '@example/sample', toolId: 'change', effect: 'write' },
      createdAt: run.createdAt, updatedAt: run.createdAt,
    })
    const approval: Approval = {
      id: 'appr_ext', runId: waiting.id, toolCallId: 'tool_ext', toolName: invocation(waiting, 'waiting_approval').name,
      toolVersion: '1.0.0', status: 'pending', createdAt: waiting.createdAt, expiresAt: '2026-12-22T00:10:00.000Z',
      authorizationRequest: { mode: 'auto', action: 'write' }, argumentsSummary: '{}', decision: null,
    }
    const fixture = createRecoveryFixture({ runs: [waiting, inFlight, confirmed],
      approvals: new Map([[waiting.id, [approval]]]), now: () => Date.parse(waiting.createdAt),
      invocations: new Map([
        [waiting.id, [invocation(waiting, 'waiting_approval')]],
        [inFlight.id, [invocation(inFlight, 'running')]],
        [confirmed.id, [{ ...invocation(confirmed, 'succeeded'), finishedAt: confirmed.createdAt,
          result: { toolCallId: 'tool_ext', status: 'succeeded', output: 'confirmed', isTruncated: false, durationMs: 1 } }]],
      ]),
    })
    const prepared = await fixture.recovery.prepareStartupRecovery()
    expect(prepared.resumeQueue).toEqual([confirmed.id])
    expect(fixture.runMap.get(waiting.id)).toMatchObject({ status: 'failed', errorReason: 'RUN_DEPENDENCY_CHANGED' })
    expect(fixture.runMap.get(inFlight.id)).toMatchObject({ status: 'failed', errorReason: 'TOOL_OUTCOME_UNKNOWN' })
    expect(fixture.store.cancelPendingApprovalsAtomic).toHaveBeenCalledWith(waiting.id, expect.any(String))
    expect(fixture.store.saveToolResultAtomic).toHaveBeenCalledWith(expect.objectContaining({
      runId: inFlight.id, result: expect.objectContaining({ errorCode: 'TOOL_OUTCOME_UNKNOWN' }),
    }))
    expect(fixture.store.saveToolResultAtomic).not.toHaveBeenCalledWith(expect.objectContaining({ runId: confirmed.id }))
  })

  it('orders resume priority, normalizes resumable runs to pending, and isolates per-run errors', async () => {
    const pendingRun = makeRun({ id: 'run_pending', sessionId: 'sess_p', status: 'pending', createdAt: '2026-12-22T00:00:01.000Z' })
    const interruptedRun = makeRun({ id: 'run_interrupted', sessionId: 'sess_i', status: 'interrupted', createdAt: '2026-12-22T00:00:02.000Z' })
    const corruptRun = makeRun({ id: 'run_corrupt', sessionId: 'sess_c', status: 'running', createdAt: '2026-12-22T00:00:00.000Z' })
    const runningRun = makeRun({ id: 'run_running', sessionId: 'sess_r', status: 'running', createdAt: '2026-12-22T00:00:03.000Z' })

    const fixture = createRecoveryFixture({
      runs: [pendingRun, interruptedRun, corruptRun, runningRun],
      throwingRunIds: new Set(['run_corrupt']),
    })

    const prepared = await fixture.recovery.prepareStartupRecovery()
    // 坏记录被隔离，不阻断后续正常 Run 恢复
    expect(prepared.report.failedRecoveryRuns).toEqual([{ runId: 'run_corrupt', errorCode: 'CORRUPT_ROW' }])
    expect(fixture.diagnostics.some((item) => item.runId === 'run_corrupt' && item.errorReason === 'CORRUPT_ROW')).toBe(true)

    // 优先级排序：running -> interrupted -> pending
    expect(prepared.resumeQueue).toEqual(['run_running', 'run_interrupted', 'run_pending'])

    // 归一化状态为 pending，避免并发槽排队期展示误导性的 interrupted
    expect(fixture.runMap.get('run_running')?.status).toBe('pending')
    expect(fixture.runMap.get('run_interrupted')?.status).toBe('pending')
    expect(fixture.runMap.get('run_pending')?.status).toBe('pending')

    await fixture.recovery.dispatchStartupResumes(prepared.resumeQueue)
    expect(fixture.resumedOrder).toEqual(['run_running', 'run_interrupted', 'run_pending'])
  })

  it('restores dangling pending question/approval from interrupted runs and settles already-expired waiting_approval runs', async () => {
    const now = Date.parse('2026-12-22T00:00:00.000Z')
    const danglingQRun = makeRun({ id: 'run_dangling_q', sessionId: 'sess_dq', status: 'interrupted' })
    const danglingARun = makeRun({ id: 'run_dangling_a', sessionId: 'sess_da', status: 'interrupted' })
    const expiredRun = makeRun({ id: 'run_expired_a', sessionId: 'sess_ea', status: 'waiting_approval' })

    const pendingQuestion: RunQuestion = {
      id: 'q_dangling',
      runId: danglingQRun.id,
      toolCallId: 'call_dq',
      questions: [{ id: 'q1', header: '确认', prompt: '继续？', kind: 'single', options: [{ id: 'a', label: 'A' }] }],
      status: 'pending',
      answers: null,
      createdAt: new Date(now).toISOString(),
      resolvedAt: null,
    }
    const pendingApproval: Approval = {
      id: 'appr_dangling',
      runId: danglingARun.id,
      toolCallId: 'call_da',
      toolName: 'write',
      argumentsSummary: 'b.txt',
      status: 'pending',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
      resolvedAt: null,
    }
    const expiredApproval: Approval = {
      ...pendingApproval,
      id: 'appr_already_expired',
      runId: expiredRun.id,
      toolCallId: 'call_ea',
      status: 'expired',
      resolvedAt: new Date(now - 1_000).toISOString(),
    }
    const makeInv = (runId: string, toolCallId: string, name: string): ToolInvocationRecord => ({
      id: `inv_${toolCallId}`,
      eventId: `evt_${toolCallId}`,
      parentInvocationId: null,
      runId,
      toolCallId,
      parentToolCallId: null,
      name,
      arguments: '{}',
      status: 'pending',
      effect: name === QUESTION_TOOL_NAME ? 'read' : 'write',
      toolVersion: 'builtin',
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      finishedAt: null,
    })

    const fixture = createRecoveryFixture({
      runs: [danglingQRun, danglingARun, expiredRun],
      pendingQuestions: new Map([[danglingQRun.id, pendingQuestion]]),
      approvals: new Map([
        [danglingARun.id, [pendingApproval]],
        [expiredRun.id, [expiredApproval]],
      ]),
      invocations: new Map([
        [danglingQRun.id, [makeInv(danglingQRun.id, 'call_dq', QUESTION_TOOL_NAME)]],
        [danglingARun.id, [makeInv(danglingARun.id, 'call_da', 'write')]],
        [expiredRun.id, [makeInv(expiredRun.id, 'call_ea', 'write')]],
      ]),
      now: () => now,
    })

    const prepared = await fixture.recovery.prepareStartupRecovery()
    expect(prepared.report.preservedWaitingInputRuns).toEqual(['run_dangling_q'])
    expect(prepared.report.preservedWaitingApprovalRuns).toEqual(['run_dangling_a'])
    expect(prepared.report.expiredApprovals).toEqual(['run_expired_a'])
    expect(prepared.resumeQueue).toEqual([])
    expect(fixture.runMap.get('run_dangling_q')?.status).toBe('waiting_input')
    expect(fixture.runMap.get('run_dangling_a')?.status).toBe('waiting_approval')
    expect(fixture.runMap.get('run_expired_a')?.status).toBe('failed')
    expect(fixture.runMap.get('run_expired_a')?.errorReason).toBe('APPROVAL_TIMEOUT')
    expect(fixture.recovery.scheduledApprovalExpiryCount).toBe(1)
    await fixture.recovery.stop()
  })
})
