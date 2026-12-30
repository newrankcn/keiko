import { describe, expect, it, vi } from 'vitest'
import { AUTOMATION_APPROVAL_REQUIRED, buildAutomationSessionKey, buildKeikoSessionKey, DEFAULT_AGENT_LIMITS, type AccessMode, type Approval, type RunContext,
  type SessionStore, type ToolCall, type ToolEffect, type ToolInvocationRecord } from '@keiko/protocol'
import { describeExtensionTool, type ExtensionToolPort, type ExtensionToolSnapshot } from '@keiko/protocol/extension/host'
import { SessionAccessState } from '../src/access-policy.js'
import { createToolNameMap } from '../src/tool-name-map.js'
import { PiToolRuntime } from '../src/tool-runtime.js'

function fixture(effect: ToolEffect) {
  const snapshot: ExtensionToolSnapshot = {
    ...describeExtensionTool({ name: '@example/sample', version: '1.0.0' }, {
      id: 'lookup', description: 'A fixture tool', effect,
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
    }), digest: 'a'.repeat(64), activationId: 'act_1', generation: 1,
  }
  const approvals = new Map<string, Approval>()
  const calls = new Map<string, ToolInvocationRecord>()
  const record = vi.fn(async (input: Parameters<SessionStore['recordToolInvocation']>[0]) => {
    const now = new Date().toISOString()
    calls.set(input.toolCallId, { ...input, id: 'stored_call', eventId: '1', parentInvocationId: null,
      toolVersion: input.toolVersion ?? null, createdAt: now, updatedAt: now })
  })
  const store = {
    assertSessionUsable: vi.fn(async () => undefined),
    getApprovalByToolCall: async (_runId: string, toolCallId: string) => approvals.get(toolCallId) ?? null,
    createApprovalAtomic: vi.fn(async (approval: Approval) => { approvals.set(approval.toolCallId, approval) }),
    expireApprovalAtomic: async (id: string) => {
      const approval = [...approvals.values()].find((item) => item.id === id)
      if (approval?.status === 'pending') approval.status = 'expired'
      return approval ?? null
    },
    recordToolInvocation: record,
    getToolInvocation: async (_runId: string, toolCallId: string) => calls.get(toolCallId) ?? null,
  }
  const port = {
    prepareTools: vi.fn<ExtensionToolPort['prepareTools']>().mockResolvedValue([snapshot]),
    holdTools: vi.fn<ExtensionToolPort['holdTools']>().mockReturnValue(() => undefined),
    retainTool: vi.fn<ExtensionToolPort['retainTool']>(),
    activateTool: vi.fn<ExtensionToolPort['activateTool']>().mockResolvedValue(undefined),
    invokeTool: vi.fn<ExtensionToolPort['invokeTool']>().mockImplementation(async (_tool, input, call) => {
      if (calls.get(call.toolCallId)?.status !== 'running') throw new Error('Dispatched before intent was persisted')
      return { received: input.query! }
    }),
  } satisfies ExtensionToolPort
  const runtime = new PiToolRuntime(store as unknown as SessionStore, [], undefined, undefined, undefined, port)
  const call: ToolCall = { toolCallId: 'tool_1', name: snapshot.name, arguments: '{"query":"sample"}' }
  const context = (mode: AccessMode, agentId = 'main'): RunContext => {
    const sessionKey = buildKeikoSessionKey(agentId, 'route')
    return { runId: `run_${agentId}`, sessionId: `sess_${agentId}`, signal: new AbortController().signal,
      config: { agentId, modelId: 'test/model', modelConfigFingerprint: 'fp', systemPrompt: '',
        workingDirectory: { path: null, workDirectory: null }, limits: DEFAULT_AGENT_LIMITS,
        accessPolicy: { version: 1, mode, rulesVersion: 'test' }, toolVersions: { [snapshot.name]: snapshot.version },
        resourceAccess: { version: 2, allowedRoots: [], autoAllowedRoots: [], excludedRoots: [], excludedRootExceptions: [],
          enabledTools: [snapshot.name], toolPolicy: { [snapshot.name]: mode === 'auto' ? 'allow' : 'deny' } },
        execution: { version: 1, runtimeKey: sessionKey, baseSessionKey: sessionKey, origin: { kind: 'local' } }, extensionTools: [snapshot],
      } }
  }
  return { snapshot, approvals, calls, record, store, port, runtime, call, context }
}

describe('PiToolRuntime 的扩展工具可见性与准入', () => {
  it('发现和装配不依赖 Agent，不激活 Host，模型名称仍从本轮映射取得', async () => {
    const f = fixture('read')
    for (const agentId of ['main', 'helper']) {
      const context = f.context('auto', agentId)
      const snapshot = await f.runtime.snapshotExtensions(context.signal)
      expect(snapshot).toEqual([f.snapshot])
      expect(await f.runtime.list(context)).toEqual([expect.objectContaining({ definition: expect.objectContaining({ name: f.snapshot.name }) })])
      expect(f.runtime.getVersions([f.snapshot.name], snapshot)).toEqual({ [f.snapshot.name]: '1.0.0' })
      const names = createToolNameMap(await f.runtime.getNamesForRun(context))
      expect(names.toInternal(names.toProvider(f.snapshot.name))).toBe(f.snapshot.name)
      expect(names.toInternal(f.snapshot.name)).toBeUndefined()
      f.runtime.retainExtensions(context.config, context.runId, context.sessionId)?.()
      expect(f.port.holdTools).toHaveBeenLastCalledWith(snapshot, { agentId, runId: context.runId, sessionId: context.sessionId })
    }
    expect(f.port.retainTool).not.toHaveBeenCalled()
    expect(f.port.activateTool).not.toHaveBeenCalled()
  })

  it.each(['read', 'write', 'execute'] as const)('Auto 的 %s 逐次审批，批准前不激活也不分发', async (effect) => {
    const f = fixture(effect)
    const context = f.context('auto')
    expect(await f.runtime.invoke(f.call, context)).toMatchObject({ type: 'approval_required' })
    expect(f.port.retainTool).toHaveBeenCalledWith(f.snapshot, context.runId)
    expect(f.port.activateTool).not.toHaveBeenCalled()
    expect(f.port.invokeTool).not.toHaveBeenCalled()
    const approval = f.approvals.get(f.call.toolCallId)!
    expect(approval.authorizationRequest.action).toBe(effect)
    approval.status = 'approved'
    await expect(f.runtime.invoke(f.call, context)).resolves.toMatchObject({ type: 'result', result: { status: 'succeeded' } })
    expect(f.port.activateTool).toHaveBeenCalledTimes(1)
    expect(f.port.invokeTool).toHaveBeenCalledTimes(1)
    expect(f.calls.get(f.call.toolCallId)).toMatchObject({ status: 'running', authorization: { source: 'human_approval', approvalId: approval.id },
      extensionProvider: { kind: 'extension', extensionId: '@example/sample', toolId: 'lookup', effect } })
    const another = { ...f.call, toolCallId: 'tool_2' }
    expect(await f.runtime.invoke(another, context)).toMatchObject({ type: 'approval_required' })
    expect(f.port.invokeTool).toHaveBeenCalledTimes(1)
  })

  it('无人值守扩展调用需要审批时直接拒绝，不激活或分发 Host', async () => {
    const f = fixture('write')
    const context = f.context('auto')
    const key = buildAutomationSessionKey('main', 'alog_ext')
    context.config.execution = { version: 1, baseSessionKey: key, runtimeKey: key,
      origin: { kind: 'automation', source: 'schedule', triggerId: 'alog_ext', automationId: 'auto_ext' } }
    await expect(f.runtime.invoke(f.call, { ...context, parentToolCallId: 'codemode' }))
      .resolves.toMatchObject({ type: 'result', result: { errorCode: AUTOMATION_APPROVAL_REQUIRED } })
    expect(f.store.createApprovalAtomic).not.toHaveBeenCalled()
    expect(f.port.activateTool).not.toHaveBeenCalled()
    expect(f.port.invokeTool).not.toHaveBeenCalled()
  })

  it('Full 的 Code Mode 子调用免审批，仍确认 running 意图并保留原父调用身份', async () => {
    const f = fixture('write')
    const context = { ...f.context('full'), parentToolCallId: 'parent-codemode' }
    expect(await f.runtime.invoke(f.call, context)).toMatchObject({ type: 'result', result: { status: 'succeeded', output: '{"received":"sample"}' } })
    expect(f.store.createApprovalAtomic).not.toHaveBeenCalled()
    expect(f.port.invokeTool).toHaveBeenCalledTimes(1)
    expect(f.calls.get(f.call.toolCallId)).toMatchObject({ parentToolCallId: context.parentToolCallId, authorization: { source: 'full_mode' } })
  })

  it.each([
    ['rejected', 'TOOL_DENIED'], ['expired', 'APPROVAL_TIMEOUT'], ['cancelled', 'TOOL_CANCELLED'],
  ] as const)('切到 Full 不覆盖 %s 决定', async (status, code) => {
    const f = fixture('execute')
    await f.runtime.invoke(f.call, f.context('auto'))
    f.approvals.get(f.call.toolCallId)!.status = status
    expect(await f.runtime.invoke(f.call, f.context('full'))).toMatchObject({ type: 'result', result: { errorCode: code } })
    expect(f.port.activateTool).not.toHaveBeenCalled()
    expect(f.port.invokeTool).not.toHaveBeenCalled()
  })

  it('Full 激活期间切回 Auto，running 准入重新读取模式而非沿用旧授权', async () => {
    const f = fixture('read')
    const context = f.context('full')
    const access = new SessionAccessState()
    access.initialize(context.config.accessPolicy)
    let notify!: () => void, finish!: () => void
    const started = new Promise<void>((resolve) => { notify = resolve })
    const release = new Promise<void>((resolve) => { finish = resolve })
    f.port.activateTool.mockImplementationOnce(async () => { notify(); await release })
    const pending = f.runtime.invoke(f.call, { ...context, accessControl: access })
    await started
    try { await access.exclusive(async () => { access.publish({ ...context.config.accessPolicy, mode: 'auto' }) }) }
    finally { finish() }
    await expect(pending).resolves.toMatchObject({ type: 'approval_required' })
    expect(f.calls.get(f.call.toolCallId)?.status).toBe('pending')
    expect(f.port.invokeTool).not.toHaveBeenCalled()
  })

  it('原审批在按需激活期间过期时，Full 也不能分发该调用', async () => {
    const f = fixture('write')
    await f.runtime.invoke(f.call, f.context('auto'))
    const approval = f.approvals.get(f.call.toolCallId)!
    f.port.activateTool.mockImplementationOnce(async () => { approval.expiresAt = new Date(0).toISOString() })
    expect(await f.runtime.invoke(f.call, f.context('full'))).toMatchObject({ type: 'result', result: { errorCode: 'APPROVAL_TIMEOUT' } })
    expect(approval.status).toBe('expired')
    expect(f.port.invokeTool).not.toHaveBeenCalled()
  })

  it('非法参数、残缺参数、秘密绑定和意图写入失败时不分发', async () => {
    const f = fixture('write')
    const context = f.context('full')
    for (const args of ['{"query":1}', '{"query":', '{"query":"x","secretBindings":[]}']) {
      expect(await f.runtime.invoke({ ...f.call, arguments: args }, context)).toMatchObject({ type: 'result', result: { status: 'failed' } })
    }
    expect(f.port.retainTool).not.toHaveBeenCalled()
    expect(f.port.activateTool).not.toHaveBeenCalled()
    f.record.mockRejectedValueOnce(new Error('store unavailable'))
    await expect(f.runtime.invoke(f.call, context)).rejects.toThrow('store unavailable')
    f.record.mockResolvedValueOnce(undefined)
    await expect(f.runtime.invoke(f.call, context)).resolves.toMatchObject({ type: 'result', result: { errorCode: 'TOOL_CANCELLED' } })
    expect(f.port.invokeTool).not.toHaveBeenCalled()
  })
})
