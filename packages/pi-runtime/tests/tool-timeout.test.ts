import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentCatalog,
  Message,
  Run,
  RunContext,
  RunExecutionConfig,
  RunExecutionSnapshot,
  RunFailureDiagnostic,
  SessionStore,
  TaskRuntime,
  Tool,
  ToolCall,
  ToolDispatch,
  ToolInvocationRecord,
  ToolResult,
  WorkspaceResolver,
} from '@keiko/protocol'
import { AUTOMATION_RUN_TIMEOUT, buildAutomationSessionKey, DEFAULT_AGENT_LIMITS } from '@keiko/protocol'
import { PiRecoveryService } from '../src/recovery.js'
import { PiTaskRuntime } from '../src/task-runtime.js'
import { createToolNameMap } from '../src/tool-name-map.js'
import type { PiToolRuntime } from '../src/tool-runtime.js'
import {
  formatShellTimeoutOutput,
  resolveToolTimeoutMs,
  SHELL_TIMEOUT_TERMINATION_GRACE_MS,
} from '../src/tool-timeout.js'

afterEach(() => {
  vi.useRealTimers()
})

const LOCAL_EXECUTION: RunExecutionSnapshot = {
  version: 1,
  runtimeKey: 'agent:main:main',
  baseSessionKey: 'agent:main:main',
  origin: { kind: 'local' },
}

const AUTOMATION_KEY = buildAutomationSessionKey('main', 'alog_test')
const AUTOMATION_EXECUTION: RunExecutionSnapshot = { version: 1, baseSessionKey: AUTOMATION_KEY, runtimeKey: AUTOMATION_KEY,
  origin: { kind: 'automation', source: 'schedule', automationId: 'auto_test', triggerId: 'alog_test' } }

function makeRun(overrides: Partial<Run> = {}): Run {
  const now = '2026-12-08T00:00:00.000Z'
  return {
    id: 'run_test_1',
    sessionId: 'sess_test_1',
    agentId: 'main',
    input: 'run tests',
    status: 'running',
    execution: LOCAL_EXECUTION,
    effectiveAccessPolicy: { version: 1, mode: 'full', rulesVersion: '1' },
    modelTurns: 1,
    createdAt: now,
    updatedAt: now,
    result: null,
    errorReason: null,
    ...overrides,
  }
}

function makeConfig(toolTimeoutMs = 1_000): RunExecutionConfig {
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
      enabledTools: ['bash', 'write'],
      toolPolicy: {},
    },
    accessPolicy: { version: 1, mode: 'full', rulesVersion: '1' },
    execution: LOCAL_EXECUTION,
    limits: { ...DEFAULT_AGENT_LIMITS, toolTimeoutMs },
    toolVersions: { bash: 'builtin', write: 'builtin' },
  }
}

function makeTool(name: 'bash' | 'write', effect: 'execute' | 'write'): Tool {
  return {
    version: 'builtin',
    definition: {
      name,
      description: `${name} tool`,
      parameters: name === 'bash'
        ? {
            type: 'object',
            properties: {
              command: { type: 'string' },
              timeout: { type: 'number' },
            },
            required: ['command'],
          }
        : {
            type: 'object',
            properties: {
              path: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['path', 'content'],
          },
      effect,
    },
    execute: async () => ({
      toolCallId: 'unused',
      status: 'succeeded',
      output: '',
      isTruncated: false,
      durationMs: 0,
    }),
  }
}

function createHarness(options: {
  toolTimeoutMs?: number
  invokeTool: (call: ToolCall, context: RunContext) => Promise<ToolDispatch>
  eventProjection?: Promise<void>
  flushDelta?: () => Promise<void>
}) {
  const run = makeRun()
  const config = makeConfig(options.toolTimeoutMs ?? 1_000)
  const invocations = new Map<string, ToolInvocationRecord>()
  const messages: Message[] = []
  const transitions: Array<{ toStatus: string; errorReason?: string | null; eventData?: Record<string, unknown> }> = []
  const diagnostics: RunFailureDiagnostic[] = []
  let cancelRequestedAt: string | null = null

  const store = {
    getRun: vi.fn(async (id: string) => (id === run.id ? { ...run } : null)),
    getRunReopen: vi.fn(async () => null),
    getMessagesByRun: vi.fn(async () => messages),
    saveMessageAtomic: vi.fn(async (message: Message) => { messages.push(message) }),
    appendEvent: vi.fn(async () => undefined),
    listApprovalsByRun: vi.fn(async () => []),
    getRunCancelRequest: vi.fn(async () => (cancelRequestedAt ? { timestamp: cancelRequestedAt } : null)),
    getToolInvocation: vi.fn(async (_runId: string, toolCallId: string) => invocations.get(toolCallId) ?? null),
    listToolInvocationsByRun: vi.fn(async () => [...invocations.values()]),
    recordToolInvocation: vi.fn(async (record: {
      runId: string
      toolCallId: string
      parentToolCallId?: string
      name: string
      arguments: string
      status: ToolInvocationRecord['status']
      effect?: ToolInvocationRecord['effect']
      toolVersion?: string | null
    }) => {
      const now = '2026-12-08T00:00:00.000Z'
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
        toolVersion: record.toolVersion ?? previous?.toolVersion ?? 'builtin',
        ...(previous?.result ? { result: previous.result } : {}),
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
        finishedAt: previous?.finishedAt ?? null,
      })
    }),
    saveToolResultAtomic: vi.fn(async (input: { toolCallId: string; result: ToolResult }) => {
      const existing = invocations.get(input.toolCallId)
      if (existing) {
        existing.result = input.result
        existing.status = input.result.errorCode === 'TOOL_OUTCOME_UNKNOWN' ? 'unknown' : input.result.status
        existing.finishedAt = '2026-12-08T00:00:01.000Z'
      }
      return input.result
    }),
    cancelPendingApprovalsAtomic: vi.fn(async () => 0),
    transitionRunStatus: vi.fn(async (params: {
      fromStatuses: readonly string[]
      toStatus: Run['status']
      patch?: { errorReason?: string | null }
      event?: { type: string; timestamp: string; data?: Record<string, unknown> }
    }) => {
      if (!params.fromStatuses.includes(run.status)) return false
      run.status = params.toStatus
      if (params.patch && 'errorReason' in params.patch) {
        run.errorReason = params.patch.errorReason ?? null
      }
      if (params.toStatus === 'cancelling' && !cancelRequestedAt) {
        cancelRequestedAt = params.event?.timestamp ?? '2026-12-08T00:00:01.000Z'
      }
      transitions.push({
        toStatus: params.toStatus,
        errorReason: run.errorReason,
        eventData: params.event?.data,
      })
      return true
    }),
  } as unknown as SessionStore

  const bashTool = makeTool('bash', 'execute')
  const writeTool = makeTool('write', 'write')
  const toolMap = new Map<string, Tool>([
    ['bash', bashTool],
    ['write', writeTool],
  ])

  const tools = {
    get: vi.fn((name: string) => toolMap.get(name)),
    list: vi.fn(async () => [bashTool, writeTool]),
    getNames: vi.fn(() => ['bash', 'write']),
    invoke: vi.fn(async (call: ToolCall, context: RunContext) => {
      await store.recordToolInvocation({
        runId: context.runId,
        toolCallId: call.toolCallId,
        name: call.name,
        arguments: call.arguments,
        status: 'running',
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
    undefined,
    { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) },
  )

  const controller = new AbortController()
  const execution = {
    access: undefined,
    token: Symbol(run.id),
    handoff: Promise.resolve(),
    confirmHandoff: () => undefined,
    sessionId: run.sessionId,
    controller,
    promise: Promise.resolve(),
    eventProjection: options.eventProjection ?? Promise.resolve(),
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
    toolNames: createToolNameMap(['bash', 'write']),
    codemodeOnlyTools: new Set<string>(),
    argumentDefinitions: new Map(),
    turn: 1,
    deltaBuffer: options.flushDelta ? { flush: options.flushDelta } : undefined,
    session: { abort: vi.fn(async () => undefined) },
  }

  const runtimeInternals = runtime as unknown as {
    active: Map<string, unknown>
    executionConfigurations: Map<string, { config: RunExecutionConfig }>
    invokeToolWithTimeout(call: ToolCall, context: RunContext): Promise<ToolDispatch>
    armAutomationDeadline(execution: unknown, deadline: number): void
    projectEvent(run: Run, event: unknown, execution: unknown, turn: number, attempt: undefined, compaction: undefined, observedAt: string): Promise<void>
    handleExecutionAbort(run: Run, execution: unknown): Promise<void>
    settleActiveToolInvocations(run: Run): Promise<void>
    settleUnknownSideEffectInvocations(run: Run): Promise<void>
    createTools: (
      context: RunContext,
      toolNames: ReturnType<typeof createToolNameMap>,
      activeExecution: unknown,
    ) => Promise<Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>>
  }
  runtimeInternals.active.set(run.id, execution)
  runtimeInternals.executionConfigurations.set(run.id, { config })

  const context: RunContext = {
    runId: run.id,
    sessionId: run.sessionId,
    config,
    accessPolicy: config.accessPolicy,
    signal: controller.signal,
  }

  return {
    run,
    config,
    store,
    tools,
    runtime,
    runtimeInternals,
    execution,
    context,
    invocations,
    transitions,
    diagnostics,
  }
}

describe('@keiko/pi-runtime tool timeout formatting', () => {
  it('resolves shell timeout as the minimum of configured limit, hard cap and requested seconds', () => {
    const call: ToolCall = { toolCallId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'pnpm test', timeout: 45 }) }
    expect(resolveToolTimeoutMs(1_800_000, call)).toBe(45_000)
    expect(resolveToolTimeoutMs(30_000, call)).toBe(30_000)
    expect(resolveToolTimeoutMs(1_800_000, { toolCallId: 'c2', name: 'write', arguments: JSON.stringify({ timeout: 5 }) })).toBe(1_800_000)
  })

  it('strips Pi abort boilerplate while preserving partial output and UTF-8 safe tail truncation', () => {
    const withPartial = formatShellTimeoutOutput(
      'Tool execution failed: test 1 passed\ntest 2 hanging...\n\nCommand aborted',
      45_000,
      65_536,
    )
    expect(withPartial.isTruncated).toBe(false)
    expect(withPartial.output).toContain('test 1 passed\ntest 2 hanging...')
    expect(withPartial.output).not.toContain('Tool execution failed:')
    expect(withPartial.output).not.toContain('Command aborted')
    expect(withPartial.output).toContain('Command timed out after 45000ms and was terminated.')

    const noOutput = formatShellTimeoutOutput('Tool execution failed: Command aborted', 1_000, 65_536)
    expect(noOutput.isTruncated).toBe(false)
    expect(noOutput.output).toMatch(/^Command timed out after 1000ms and was terminated\./)

    const preExecCancelled = formatShellTimeoutOutput('Tool execution cancelled', 1_000, 65_536)
    expect(preExecCancelled.output).not.toContain('Tool execution cancelled')

    const largePartial = `${'前缀日志\n'.repeat(20)}最后一行关键测试输出`
    const maxBytes = 248
    const truncated = formatShellTimeoutOutput(
      `Tool execution failed: ${largePartial}\n\nCommand aborted`,
      45_000,
      maxBytes,
    )
    expect(truncated.isTruncated).toBe(true)
    expect(Buffer.byteLength(truncated.output, 'utf8')).toBeLessThanOrEqual(maxBytes)
    expect(truncated.output).toContain('最后一行关键测试输出')
    expect(truncated.output).toContain('Command timed out after 45000ms and was terminated.')
    expect(truncated.output).not.toContain('\uFFFD')
  })
})

describe('@keiko/pi-runtime automation cutoff', () => {
  it.each([
    { offset: -1, uncertain: false, expected: 'completed' },
    { offset: 0, uncertain: false, expected: AUTOMATION_RUN_TIMEOUT },
    { offset: -1, uncertain: true, expected: 'TOOL_OUTCOME_UNKNOWN' },
  ])('honors the observed result ($offset ms) without overwriting an unknown tool outcome ($uncertain)', async ({ offset, uncertain, expected }) => {
    vi.useFakeTimers()
    const h = createHarness({ invokeTool: vi.fn() })
    h.run.execution = AUTOMATION_EXECUTION
    const deadline = Date.now() + 1_000
    h.runtimeInternals.armAutomationDeadline(h.execution, deadline)
    if (uncertain) {
      await h.store.recordToolInvocation({ runId: h.run.id, toolCallId: 'prior-write', name: 'write', arguments: '{}', status: 'running' })
      const result: ToolResult = { toolCallId: 'prior-write', status: 'failed', errorCode: 'TOOL_OUTCOME_UNKNOWN',
        output: 'no receipt', isTruncated: false, durationMs: 5 }
      await h.store.saveToolResultAtomic({ runId: h.run.id, toolCallId: result.toolCallId, result,
        event: { runId: h.run.id, seq: 0, type: 'tool.finished', timestamp: new Date().toISOString(),
          data: { toolCallId: result.toolCallId, status: result.status, errorCode: result.errorCode } } })
    }
    await vi.advanceTimersByTimeAsync(1_000)
    await h.runtimeInternals.projectEvent(h.run, { type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
      content: [{ type: 'text', text: '本轮结果' }] } }, h.execution, 1, undefined, undefined, new Date(deadline + offset).toISOString())
    if (offset < 0) {
      expect(h.store.saveMessageAtomic).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: '本轮结果' }),
        expect.objectContaining({ type: 'message.committed' }), { requireNative: true })
    } else {
      expect(h.store.saveMessageAtomic).not.toHaveBeenCalled()
      expect(h.store.appendEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'model.output_discarded',
        data: { reason: AUTOMATION_RUN_TIMEOUT, partialText: '本轮结果' } }))
    }
    await h.runtimeInternals.handleExecutionAbort(h.run, h.execution)
    expect(h.transitions).toEqual([expected === 'completed'
      ? { toStatus: 'completed', errorReason: null, eventData: { result: '本轮结果' } }
      : expect.objectContaining({ toStatus: 'failed', errorReason: expected })])
  })

  it.each([
    { dispatched: false, expected: 'TOOL_CANCELLED' },
    { dispatched: true, expected: 'TOOL_OUTCOME_UNKNOWN' },
  ])('distinguishes physical dispatch ($dispatched) and tracks the call until exit', async ({ dispatched, expected }) => {
    vi.useFakeTimers()
    let finish!: (result: ToolDispatch) => void
    const harness = createHarness({
      toolTimeoutMs: 10_000,
      invokeTool: (_call, context) => {
        if (dispatched) context.onToolDispatched?.()
        return new Promise((resolve) => { finish = resolve })
      },
    })
    const automationDeadline = Date.now() + 1_000
    harness.runtimeInternals.armAutomationDeadline(harness.execution, automationDeadline)
    const call: ToolCall = { toolCallId: 'cutoff', name: 'write', arguments: '{}' }
    const result = harness.runtimeInternals.invokeToolWithTimeout(call, { ...harness.context, automationDeadline })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(harness.execution.controller.signal.reason).toBe('automation-timeout')
    await expect(result).resolves.toMatchObject({ type: 'result', result: { errorCode: expected } })
    expect(harness.execution.pendingTools.size).toBe(1)
    finish({ type: 'result', result: { toolCallId: call.toolCallId, status: 'succeeded', output: 'late', isTruncated: false, durationMs: 1_001 } })
    await Promise.all(harness.execution.pendingTools)
    expect(harness.execution.pendingTools.size).toBe(0)
  })
})

describe('@keiko/pi-runtime shell timeout graceful settlement & cancel race', () => {
  it('returns TOOL_TIMEOUT with partial output and keeps the Run alive when local bash exits within grace', async () => {
    vi.useFakeTimers()
    const harness = createHarness({
      toolTimeoutMs: 1_000,
      invokeTool: async (call, ctx) => new Promise<ToolDispatch>((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          setTimeout(() => {
            resolve({
              type: 'result',
              result: {
                toolCallId: call.toolCallId,
                status: 'failed',
                output: 'Tool execution failed: PASS suite A\nRUN suite B\n\nCommand aborted',
                errorCode: 'TOOL_EXECUTION_FAILED',
                isTruncated: false,
                durationMs: 1_050,
              },
            })
          }, 50)
        }, { once: true })
      }),
    })

    const defs = await harness.runtimeInternals.createTools(
      harness.context,
      harness.execution.toolNames,
      harness.execution,
    )
    const bashDef = defs.find((item) => item.name === 'bash')!
    const executionPromise = bashDef.execute('call_bash_1', { command: 'pnpm test', timeout: 0.2 }, undefined, undefined, undefined)
      .then(() => null, (error: unknown) => error as Error & { code?: string })

    await vi.advanceTimersByTimeAsync(200)
    await vi.advanceTimersByTimeAsync(50)

    const caught = await executionPromise
    expect(caught).toBeInstanceOf(Error)
    expect(caught?.code).toBe('TOOL_TIMEOUT')
    expect(caught?.message).toContain('PASS suite A\nRUN suite B')
    expect(caught?.message).toContain('Command timed out after 200ms and was terminated.')

    const saved = harness.invocations.get('call_bash_1')
    expect(saved?.status).toBe('failed')
    expect(saved?.result?.errorCode).toBe('TOOL_TIMEOUT')
    expect(harness.run.status).toBe('running')
    expect(harness.transitions).toHaveLength(0)
    expect(harness.execution.controller.signal.aborted).toBe(false)
  })

  it('falls back to TOOL_OUTCOME_UNKNOWN with errorDetails when local bash refuses to exit within grace', async () => {
    vi.useFakeTimers()
    const harness = createHarness({
      toolTimeoutMs: 500,
      invokeTool: async () => new Promise<ToolDispatch>(() => {
        // 模拟僵死进程在收到中止信号后未在宽限期内退出。
      }),
    })

    const defs = await harness.runtimeInternals.createTools(
      harness.context,
      harness.execution.toolNames,
      harness.execution,
    )
    const bashDef = defs.find((item) => item.name === 'bash')!
    const executionPromise = bashDef.execute('call_bash_hang', { command: 'sleep 999' }, undefined, undefined, undefined)
      .then(() => null, (error: unknown) => error as Error & { code?: string })

    await vi.advanceTimersByTimeAsync(500)
    await vi.advanceTimersByTimeAsync(SHELL_TIMEOUT_TERMINATION_GRACE_MS)

    const caught = await executionPromise
    expect(caught?.code).toBe('TOOL_OUTCOME_UNKNOWN')
    expect(harness.invocations.get('call_bash_hang')?.status).toBe('unknown')
    expect(harness.run.status).toBe('failed')
    expect(harness.run.errorReason).toBe('TOOL_OUTCOME_UNKNOWN')
    expect(harness.execution.pendingTools.size).toBe(1)

    const failedTransition = harness.transitions.find((item) => item.toStatus === 'failed')
    expect(failedTransition?.eventData?.errorDetails).toContain('工具 bash：')
    expect(failedTransition?.eventData?.errorDetails).toContain(`${SHELL_TIMEOUT_TERMINATION_GRACE_MS}ms`)
    expect(harness.diagnostics[0]?.errorDetails).toContain('工具 bash：')
  })

  it('keeps non-shell side-effecting tool timeouts as TOOL_OUTCOME_UNKNOWN with errorDetails', async () => {
    vi.useFakeTimers()
    const harness = createHarness({
      toolTimeoutMs: 300,
      invokeTool: async () => new Promise<ToolDispatch>(() => {
        // 模拟写文件调用超时未返回。
      }),
    })

    const defs = await harness.runtimeInternals.createTools(
      harness.context,
      harness.execution.toolNames,
      harness.execution,
    )
    const writeDef = defs.find((item) => item.name === 'write')!
    const executionPromise = writeDef.execute('call_write_1', { path: 'a.txt', content: 'hi' }, undefined, undefined, undefined)
      .then(() => null, (error: unknown) => error as Error & { code?: string })

    await vi.advanceTimersByTimeAsync(300)

    const caught = await executionPromise
    expect(caught?.code).toBe('TOOL_OUTCOME_UNKNOWN')
    expect(harness.run.status).toBe('failed')
    expect(harness.run.errorReason).toBe('TOOL_OUTCOME_UNKNOWN')
    const failedTransition = harness.transitions.find((item) => item.toStatus === 'failed')
    expect(failedTransition?.eventData?.errorDetails).toContain('工具 write：')
  })

  it('finishes as cancelled rather than failed TOOL_OUTCOME_UNKNOWN when user cancels while bash is running', async () => {
    let releaseProjection!: () => void
    const delayedProjection = new Promise<void>((resolve) => {
      releaseProjection = resolve
    })
    let markToolRunning!: () => void
    const toolRunning = new Promise<void>((resolve) => {
      markToolRunning = resolve
    })

    const harness = createHarness({
      toolTimeoutMs: 60_000,
      eventProjection: Promise.resolve(),
      invokeTool: async () => {
        markToolRunning()
        return new Promise<ToolDispatch>(() => {
          // 保持工具处于物理执行中，等待用户主动取消。
        })
      },
    })

    const defs = await harness.runtimeInternals.createTools(
      harness.context,
      harness.execution.toolNames,
      harness.execution,
    )
    const bashDef = defs.find((item) => item.name === 'bash')!
    const toolPromise = bashDef.execute('call_bash_cancel', { command: 'pnpm test' }, undefined, undefined, undefined)
      .then(() => null, (error: unknown) => error as Error & { code?: string })

    await toolRunning
    // 模拟事件投影尚未排空，制造 cancel() 滞后于 createTools 的竞态窗口。
    harness.execution.eventProjection = delayedProjection

    const cancelPromise = harness.runtime.cancel(harness.run.id, 'USER_CANCELLED')
    const caught = await toolPromise
    expect(caught?.code).toBe('TOOL_OUTCOME_UNKNOWN')

    // createTools 已完成工具落库，但绝不能抢在 cancel() 前把 Run 写成 failed。
    expect(harness.run.status).toBe('running')
    expect(harness.transitions.some((item) => item.toStatus === 'failed')).toBe(false)

    releaseProjection()
    const handle = await cancelPromise
    expect(handle.status).toBe('cancelled')
    expect(harness.run.status).toBe('cancelled')
    expect(harness.run.errorReason).toBe('USER_CANCELLED')
    expect(harness.invocations.get('call_bash_cancel')?.status).toBe('unknown')
  })
})

describe('MCP 本地交付中止', () => {
  it.each([
    { reason: 'tool-timeout', code: 'MCP_RESULT_DELIVERY_FAILED' },
    { reason: 'shutdown', code: 'MCP_RESULT_DELIVERY_FAILED' },
    { reason: 'cancelled', code: 'TOOL_CANCELLED' },
  ])('收到远端结果后，$reason 不会变成远端结果未知', async ({ reason, code }) => {
    vi.useFakeTimers()
    let notifyDelivery!: () => void
    const started = new Promise<void>((resolve) => { notifyDelivery = resolve })
    const harness = createHarness({ toolTimeoutMs: 300, invokeTool: async (_call, ctx) => {
      ctx.onMcpFileDelivery!()
      notifyDelivery()
      // 模拟远端已返回、暂存尚未收口。
      return new Promise<ToolDispatch>(() => {})
    } })
    const pending = harness.runtimeInternals.invokeToolWithTimeout(
      { toolCallId: 'mcp_delivery', name: 'mcp/sales/query', arguments: '{}' }, harness.context,
    )
    await started
    if (reason === 'tool-timeout') await vi.advanceTimersByTimeAsync(300)
    else harness.execution.controller.abort(reason)
    const expected = { status: 'failed', errorCode: code, output: 'MCP 调用已返回，本地未保存结果文件。' }
    if (reason === 'cancelled') await harness.runtimeInternals.settleActiveToolInvocations(harness.run)
    if (reason === 'shutdown') await harness.runtimeInternals.settleUnknownSideEffectInvocations(harness.run)
    if (reason !== 'tool-timeout') expect(harness.invocations.get('mcp_delivery')?.result).toMatchObject(expected)
    await expect(pending).resolves.toMatchObject({ type: 'result', result: expected })
  })
})

describe('@keiko/pi-runtime startup recovery unknown-outcome diagnostics', () => {
  it('records the dangling tool name in errorDetails when startup recovery fails a run', async () => {
    const run = makeRun({ status: 'running' })
    const invocation: ToolInvocationRecord = {
      id: 'inv_dangling_bash',
      eventId: 'evt_dangling_bash',
      parentInvocationId: null,
      runId: run.id,
      toolCallId: 'call_dangling_bash',
      parentToolCallId: null,
      name: 'bash',
      arguments: JSON.stringify({ command: 'pnpm test' }),
      status: 'running',
      effect: 'execute',
      toolVersion: 'builtin',
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
      finishedAt: null,
    }
    const failedEvents: Array<Record<string, unknown>> = []
    const diagnostics: RunFailureDiagnostic[] = []

    const store = {
      listActiveRuns: vi.fn(async () => [run]),
      assertSessionUsable: vi.fn(async () => undefined),
      getRunReopen: vi.fn(async () => null),
      listToolInvocationsByRun: vi.fn(async () => [invocation]),
      listApprovalsByRun: vi.fn(async () => []),
      cancelPendingApprovalsAtomic: vi.fn(async () => 0),
      saveToolResultAtomic: vi.fn(async (input: { result: ToolResult }) => {
        invocation.result = input.result
        invocation.status = 'unknown'
        return input.result
      }),
      transitionRunStatus: vi.fn(async (params: { event?: { data?: Record<string, unknown> } }) => {
        if (params.event?.data) failedEvents.push(params.event.data)
        return true
      }),
    } as unknown as SessionStore

    const recovery = new PiRecoveryService(
      store,
      {} as TaskRuntime,
      {} as AgentCatalog,
      { get: () => undefined } as unknown as PiToolRuntime,
      undefined,
      (diagnostic) => diagnostics.push(diagnostic),
    )

    const report = await recovery.performStartupRecovery()
    expect(report.failedUnknownRuns).toEqual([run.id])
    expect(failedEvents[0]?.errorReason).toBe('TOOL_OUTCOME_UNKNOWN')
    expect(failedEvents[0]?.errorDetails).toContain('bash')
    expect(diagnostics[0]?.errorDetails).toContain('bash')
  })
})
